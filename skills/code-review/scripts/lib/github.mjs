// GitHub PR integration (Phase 1): target parsing, Auth Hierarchy (gh -> token -> public REST/git),
// PR metadata/threads/spec fetching, stateless --since-last meta marker parsing, and resilient 422-safe posting.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, text, log, resolveBinary } from './shell.mjs';
import { sanitizeAgentConfig } from './agent-config.mjs';
import { renderGithubBody } from './render.mjs';

const META_MARKER_RE = /<!--\s*code-review:meta\s+(\{[^\n]*?\})\s*-->/g;
const LEGACY_HEAD_RE = /<!--\s*(?:code-review|debate-review)\s+head=([0-9a-f]{7,40})\b/i;

// ---------- target & origin parsing ----------

export function parseOrigin(url) {
  const clean = String(url || '').trim();
  const m = clean.match(/^(?:https?:\/\/|ssh:\/\/)(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/)
    || clean.match(/^(?:[^@/]+@)?([^/:]+)[/:](.+?)(?:\.git)?\/?$/);
  if (!m) return null;
  const origin = m[1].toLowerCase();
  const segments = m[2].split('/').filter(Boolean);
  if (segments.length < 2) return null;
  return {
    host: 'github',
    origin,
    owner: segments.slice(0, -1).join('/'),
    repo: segments.at(-1),
  };
}

export function parseGithubTarget(target, originUrl) {
  const raw = String(target || '').trim();
  const prUrl = raw.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/pull\/(\d+)(?:[/?#].*)?$/i);
  if (prUrl) {
    return {
      host: 'github',
      origin: prUrl[1].toLowerCase(),
      owner: prUrl[2],
      repo: prUrl[3],
      number: Number(prUrl[4]),
    };
  }

  const numMatch = raw.match(/^#?(\d+)$/);
  if (numMatch) {
    if (!originUrl) throw new Error('a bare PR number needs a git origin remote in the current repo');
    const origin = parseOrigin(originUrl);
    if (!origin) throw new Error(`cannot parse git origin remote: ${originUrl}`);
    return { ...origin, number: Number(numMatch[1]) };
  }

  throw new Error(`unsupported GitHub target in Phase 1 (expected GitHub /pull/<n> URL or PR number): ${raw}`);
}

export function projectPath(t) {
  return `${t.owner}/${t.repo}`;
}

export function cloneUrl(t) {
  return `https://${t.origin}/${projectPath(t)}.git`;
}

// ---------- auth hierarchy (gh -> token -> unauthenticated) ----------

function apiBase(origin) {
  return origin === 'github.com' ? 'https://api.github.com' : `https://${origin}/api/v3`;
}

export function resolveGithubAuth(origin = 'github.com', { env = process.env, checkGh = true } = {}) {
  if (checkGh) {
    const ghBin = resolveBinary('gh', env);
    if (ghBin) {
      const status = run(ghBin, ['auth', 'status', '--hostname', origin], { allowFail: true, env });
      if (status.status === 0) {
        return { mode: 'gh', ghBin, token: null };
      }
    }
  }
  const token = env.GITHUB_TOKEN || env.GH_TOKEN || null;
  if (token) {
    return { mode: 'token', ghBin: null, token };
  }
  return { mode: 'public', ghBin: null, token: null };
}

export async function githubApi(t, apiPath, { method = 'GET', body, auth, fetchImpl = globalThis.fetch } = {}) {
  const resolvedAuth = auth || resolveGithubAuth(t.origin);
  const cleanPath = apiPath.replace(/^\/+/, '');

  if (resolvedAuth.mode === 'gh') {
    const ghEnv = { ...process.env, GH_HOST: t.origin };
    const args = ['api', '--method', method, cleanPath];
    if (body !== undefined) args.push('--input', '-');
    const res = run(resolvedAuth.ghBin, args, {
      env: ghEnv,
      input: body !== undefined ? JSON.stringify(body) : undefined,
      allowFail: true,
    });
    if (res.status !== 0) {
      const err = new Error(`gh api ${method} ${cleanPath} failed: ${(res.stderr || res.stdout || '').trim()}`);
      err.status = /422/.test(err.message) ? 422 : 500;
      throw err;
    }
    return res.stdout.trim() ? JSON.parse(res.stdout) : {};
  }

  if (method !== 'GET' && !resolvedAuth.token) {
    throw new Error('posting to GitHub requires either `gh auth login` or GITHUB_TOKEN / GH_TOKEN');
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'antigravity-code-review/2.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (resolvedAuth.token) headers.Authorization = `Bearer ${resolvedAuth.token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const url = `${apiBase(t.origin)}/${cleanPath}`;
  const resp = await fetchImpl(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const respText = await resp.text();
  if (!resp.ok) {
    const err = new Error(`GitHub API ${method} ${cleanPath} failed (${resp.status}): ${respText.slice(0, 500)}`);
    err.status = resp.status;
    err.body = respText;
    throw err;
  }
  return respText ? JSON.parse(respText) : {};
}

// ---------- stateless metadata marker parsing (--since-last) ----------

/**
 * Scan markdown bodies (reviews/comments) for `<!-- code-review:meta {"last_sha":"...","schema":"v2"} -->`.
 * Returns the latest valid metadata object `{ last_sha, schema, created_at }` or `null`.
 */
export function extractLastReviewedMeta(items) {
  const candidates = [];
  for (const item of items || []) {
    const body = String(item?.body || '');
    for (const match of body.matchAll(META_MARKER_RE)) {
      try {
        const parsed = JSON.parse(match[1]);
        if (parsed && parsed.schema === 'v2' && typeof parsed.last_sha === 'string' && /^[0-9a-f]{7,40}$/i.test(parsed.last_sha)) {
          candidates.push({
            last_sha: parsed.last_sha,
            schema: parsed.schema,
            timestamp: item.submitted_at || item.created_at || '',
          });
        }
      } catch {
        // ignore malformed marker JSON
      }
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)));
  return candidates.at(-1);
}

export function hasHeadBeenReviewed(reviews, headSha) {
  const v2Meta = extractLastReviewedMeta(reviews);
  if (v2Meta && v2Meta.last_sha.toLowerCase() === String(headSha).toLowerCase()) return true;
  for (const r of reviews || []) {
    const m = String(r?.body || '').match(LEGACY_HEAD_RE);
    if (m && m[1].toLowerCase() === String(headSha).toLowerCase()) return true;
  }
  return false;
}

// ---------- PR context fetching ----------

export async function fetchPRContext(t, opts = {}) {
  const repo = projectPath(t);
  const auth = opts.auth || resolveGithubAuth(t.origin);
  const fetchImpl = opts.fetchImpl;

  const pr = await githubApi(t, `repos/${repo}/pulls/${t.number}`, { auth, fetchImpl });
  const reviews = await githubApi(t, `repos/${repo}/pulls/${t.number}/reviews?per_page=100`, { auth, fetchImpl });
  const reviewComments = await githubApi(t, `repos/${repo}/pulls/${t.number}/comments?per_page=100`, { auth, fetchImpl });

  let issueComments = [];
  try {
    issueComments = await githubApi(t, `repos/${repo}/issues/${t.number}/comments?per_page=100`, { auth, fetchImpl });
  } catch {
    issueComments = [];
  }

  const head = pr.head?.sha;
  const baseSha = pr.base?.sha;
  if (!head || !baseSha) {
    throw new Error(`PR #${t.number} metadata missing head or base SHA`);
  }

  const lastMeta = extractLastReviewedMeta([...(reviews || []), ...(issueComments || [])]);
  const alreadyReviewed = hasHeadBeenReviewed(reviews, head);

  return {
    pr: {
      title: pr.title || `PR #${t.number}`,
      body: pr.body || '',
      url: pr.html_url || `https://${t.origin}/${repo}/pull/${t.number}`,
      head,
      headRef: pr.head?.ref || '',
      baseRef: pr.base?.ref || '',
      baseSha,
      fetchRef: `pull/${t.number}/head`,
    },
    reviews: reviews || [],
    existingComments: (reviewComments || []).map(c => ({
      id: c.id,
      path: c.path,
      line: c.line || c.original_line || null,
      author: c.user?.login || 'unknown',
      body: String(c.body || '').slice(0, 300),
    })),
    lastMeta,
    alreadyReviewed,
    auth,
  };
}

export async function fetchLinkedSpecs(t, pr, commitsText, { auth, fetchImpl } = {}) {
  const haystack = `${pr.title}\n${pr.body}\n${commitsText}`;
  const numbers = [...new Set([...haystack.matchAll(/(?:^|[^\w/])#(\d+)\b/g)].map(m => m[1]))].slice(0, 2);
  const parts = [];
  for (const n of numbers) {
    if (Number(n) === t.number) continue;
    try {
      const issue = await githubApi(t, `repos/${projectPath(t)}/issues/${n}`, { auth, fetchImpl });
      if (issue && !issue.pull_request) {
        parts.push(`Issue #${n}: ${issue.title}\n${issue.html_url || ''}\n${issue.body || ''}`);
      }
    } catch {
      // ignore invalid/inaccessible issue ref
    }
  }
  return parts.length > 0 ? parts.join('\n\n---\n\n').slice(0, 8000) : 'none found, skip the Spec axis';
}

// ---------- clone & worktree ----------

function cloneMatches(dir, target) {
  const r = run('git', ['-C', dir, 'remote', 'get-url', 'origin'], { allowFail: true });
  if (r.status !== 0) return false;
  const origin = parseOrigin(r.stdout.trim());
  return origin
    && origin.origin === target.origin
    && origin.owner.toLowerCase() === target.owner.toLowerCase()
    && origin.repo.toLowerCase() === target.repo.toLowerCase();
}

export function findOrCloneRepo(target, { repoDir } = {}) {
  if (repoDir) {
    if (!cloneMatches(repoDir, target)) {
      throw new Error(`--repo-dir origin does not match ${projectPath(target)}`);
    }
    return path.resolve(repoDir);
  }
  const top = run('git', ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (top.status === 0 && cloneMatches(top.stdout.trim(), target)) {
    return top.stdout.trim();
  }
  const cacheName = `${target.origin}__${target.owner.replace(/\//g, '__')}__${target.repo}`;
  const cacheDir = path.join(os.homedir(), '.cache', 'code-review', 'clones', cacheName);
  if (!fs.existsSync(cacheDir)) {
    log(`cloning ${projectPath(target)} into ${cacheDir}`);
    fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
    run('git', ['clone', '--filter=blob:none', cloneUrl(target), cacheDir]);
  }
  return cacheDir;
}

export function makePrWorktree(cloneDir, pr) {
  run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', pr.fetchRef]);
  run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', pr.baseRef]);

  const headCheck = run('git', ['-C', cloneDir, 'cat-file', '-e', `${pr.head}^{commit}`], { allowFail: true });
  if (headCheck.status !== 0) {
    throw new Error(`fetched ${pr.fetchRef}, but PR head ${pr.head} is missing (head may have moved)`);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'code-review-pr-'));
  fs.rmSync(dir, { recursive: true, force: true });
  const noHooks = fs.mkdtempSync(path.join(os.tmpdir(), 'code-review-nohooks-'));
  try {
    run('git', [
      '-C', cloneDir,
      '-c', `core.hooksPath=${noHooks}`,
      '-c', 'core.fsmonitor=false',
      'worktree', 'add', '--detach', '--quiet', dir, pr.head,
    ]);
  } finally {
    fs.rmSync(noHooks, { recursive: true, force: true });
  }

  const cleanup = () => {
    run('git', ['-C', cloneDir, 'worktree', 'remove', '--force', dir], { allowFail: true });
  };
  return { dir, cleanup, sanitize: () => sanitizeAgentConfig(dir, { protect: cloneDir }) };
}

/**
 * Resolve effective base SHA when `--since-last` is active.
 */
export function resolveIncrementalBase(cloneDir, pr, lastMeta) {
  if (!lastMeta?.last_sha) {
    log('--since-last: no prior code-review:meta marker found; reviewing full PR diff');
    return { baseSha: pr.baseSha, incremental: false };
  }
  const hasCommit = run('git', ['-C', cloneDir, 'cat-file', '-e', `${lastMeta.last_sha}^{commit}`], { allowFail: true });
  if (hasCommit.status !== 0) {
    run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', lastMeta.last_sha], { allowFail: true });
  }
  const isAncestor = run('git', ['-C', cloneDir, 'merge-base', '--is-ancestor', lastMeta.last_sha, pr.head], { allowFail: true });
  if (isAncestor.status === 0) {
    log(`--since-last: scoping diff to ${lastMeta.last_sha.slice(0, 7)}..${pr.head.slice(0, 7)}`);
    return { baseSha: lastMeta.last_sha, incremental: true };
  }
  log(`--since-last: prior SHA ${lastMeta.last_sha.slice(0, 7)} is not an ancestor of ${pr.head.slice(0, 7)} (rebased/force-pushed); falling back to PR base`);
  return { baseSha: pr.baseSha, incremental: false };
}

// ---------- resilient review posting ----------

/**
 * Post one PR review. If GitHub rejects any inline comment with HTTP 422,
 * gracefully demote inline comments into the summary body and retry so posting succeeds.
 */
export async function postGithubReview(target, {
  head,
  base,
  mode,
  finalDoc,
  postedFindings,
  demotedFindings,
  comments,
  auth,
  fetchImpl,
}) {
  const endpoint = `repos/${projectPath(target)}/pulls/${target.number}/reviews`;
  const buildBody = (posted, demoted) => renderGithubBody({
    mode,
    head,
    base,
    finalDoc,
    posted,
    demoted,
  });

  const payload = {
    commit_id: head,
    event: 'COMMENT',
    body: buildBody(postedFindings, demotedFindings),
    comments: comments.map(c => ({
      path: c.path,
      line: c.line,
      side: 'RIGHT',
      body: c.body,
      ...(c.start_line ? { start_line: c.start_line, start_side: 'RIGHT' } : {}),
    })),
  };

  try {
    const review = await githubApi(target, endpoint, { method: 'POST', body: payload, auth, fetchImpl });
    return { reviewId: review.id, url: review.html_url, inlineCount: payload.comments.length, demotedCount: demotedFindings.length };
  } catch (error) {
    if (error.status === 422 && payload.comments.length > 0) {
      log(`GitHub rejected inline anchor(s) with 422; demoting ${postedFindings.length} inline comment(s) into summary body and retrying`);
      const allDemoted = [...demotedFindings, ...postedFindings];
      const fallbackPayload = {
        commit_id: head,
        event: 'COMMENT',
        body: buildBody([], allDemoted),
        comments: [],
      };
      const review = await githubApi(target, endpoint, { method: 'POST', body: fallbackPayload, auth, fetchImpl });
      return { reviewId: review.id, url: review.html_url, inlineCount: 0, demotedCount: allDemoted.length, fallback422: true };
    }
    throw error;
  }
}
