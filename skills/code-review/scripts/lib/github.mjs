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
      kind: 'pr',
      host: 'github',
      origin: prUrl[1].toLowerCase(),
      owner: prUrl[2],
      repo: prUrl[3],
      number: Number(prUrl[4]),
    };
  }

  const commitUrl = raw.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/commit\/([0-9a-f]{7,40})(?:[/?#].*)?$/i);
  if (commitUrl) {
    return {
      kind: 'commit',
      host: 'github',
      origin: commitUrl[1].toLowerCase(),
      owner: commitUrl[2],
      repo: commitUrl[3],
      sha: commitUrl[4],
    };
  }

  const compareUrl = raw.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/compare\/(.+?)(\.\.\.|\.\.)(.+?)(?:[?#].*)?$/i);
  if (compareUrl) {
    const cleanRef = (r) => decodeURIComponent(r.replace(/\/+$/, ''));
    return {
      kind: 'compare',
      host: 'github',
      origin: compareUrl[1].toLowerCase(),
      owner: compareUrl[2],
      repo: compareUrl[3],
      baseRef: cleanRef(compareUrl[4]),
      diffOp: compareUrl[5],
      headRef: cleanRef(compareUrl[6]),
    };
  }

  const treeOrBlobUrl = raw.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/(tree|blob)\/(.+?)(?:[?#].*)?$/i);
  if (treeOrBlobUrl) {
    const kind = treeOrBlobUrl[4].toLowerCase();
    const rawPath = decodeURIComponent(treeOrBlobUrl[5].replace(/^\/+|\/+$/g, ''));
    const parts = rawPath.split('/').filter(Boolean);
    if (parts.length === 0 || (kind === 'blob' && parts.length < 2)) {
      throw new Error(`invalid GitHub /${kind}/ URL: ${raw}`);
    }
    return {
      kind,
      host: 'github',
      origin: treeOrBlobUrl[1].toLowerCase(),
      owner: treeOrBlobUrl[2],
      repo: treeOrBlobUrl[3],
      ref: parts[0],
      subpath: parts.slice(1).join('/'),
      rawPath,
    };
  }

  const numMatch = raw.match(/^#?(\d+)$/);
  if (numMatch) {
    if (!originUrl) throw new Error('a bare PR number needs a git origin remote in the current repo');
    const origin = parseOrigin(originUrl);
    if (!origin) throw new Error(`cannot parse git origin remote: ${originUrl}`);
    return { kind: 'pr', ...origin, number: Number(numMatch[1]) };
  }

  throw new Error(`unsupported GitHub target (expected /pull/<n>, /commit/<sha>, /compare/a...b, /tree/<ref>, /blob/<ref>/<path>, or PR number): ${raw}`);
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

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  for (const part of String(linkHeader).split(',')) {
    const m = part.match(/<([^>]+)>\s*;[^,]*\brel=["']?[^"']*\bnext\b/i);
    if (m) return m[1];
  }
  return null;
}

/**
 * Paginated GET helper for GitHub list endpoints (`/reviews`, `/comments`, etc.).
 * Uses `gh api --paginate --slurp` in `gh` mode and follows `Link: rel="next"` in `fetch` mode.
 */
export async function githubApiPaginated(t, apiPath, { auth, fetchImpl = globalThis.fetch, maxPages = 10, maxItems = 1000 } = {}) {
  const resolvedAuth = auth || resolveGithubAuth(t.origin);
  const cleanPath = apiPath.replace(/^\/+/, '');

  if (resolvedAuth.mode === 'gh') {
    const ghEnv = { ...process.env, GH_HOST: t.origin };
    const res = run(resolvedAuth.ghBin, ['api', '--method', 'GET', cleanPath, '--paginate', '--slurp'], {
      env: ghEnv,
      allowFail: true,
    });
    if (res.status !== 0) {
      const err = new Error(`gh api GET ${cleanPath} failed: ${(res.stderr || res.stdout || '').trim()}`);
      err.status = 500;
      throw err;
    }
    const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : [];
    const items = Array.isArray(parsed) ? parsed.flat() : [];
    return items.slice(0, maxItems);
  }

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'antigravity-code-review/2.0',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (resolvedAuth.token) headers.Authorization = `Bearer ${resolvedAuth.token}`;

  const items = [];
  let nextUrl = `${apiBase(t.origin)}/${cleanPath}`;
  for (let page = 0; page < maxPages && nextUrl && items.length < maxItems; page++) {
    const resp = await fetchImpl(nextUrl, { method: 'GET', headers });
    const respText = await resp.text();
    if (!resp.ok) {
      const err = new Error(`GitHub API GET ${cleanPath} failed (${resp.status}): ${respText.slice(0, 500)}`);
      err.status = resp.status;
      err.body = respText;
      throw err;
    }
    const pageData = respText ? JSON.parse(respText) : [];
    if (Array.isArray(pageData)) items.push(...pageData);
    else if (pageData) items.push(pageData);

    const linkHeader = typeof resp.headers?.get === 'function' ? resp.headers.get('link') : resp.headers?.link;
    nextUrl = parseNextLink(linkHeader);
  }

  return items.slice(0, maxItems);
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
  const reviews = await githubApiPaginated(t, `repos/${repo}/pulls/${t.number}/reviews?per_page=100`, { auth, fetchImpl });
  const reviewComments = await githubApiPaginated(t, `repos/${repo}/pulls/${t.number}/comments?per_page=100`, { auth, fetchImpl });

  let issueComments = [];
  try {
    issueComments = await githubApiPaginated(t, `repos/${repo}/issues/${t.number}/comments?per_page=100`, { auth, fetchImpl });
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

const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export function makeWorktreeAtRef(cloneDir, commitOrRef, prefix = 'code-review-gh-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.rmSync(dir, { recursive: true, force: true });
  const noHooks = fs.mkdtempSync(path.join(os.tmpdir(), 'code-review-nohooks-'));
  try {
    run('git', [
      '-C', cloneDir,
      '-c', `core.hooksPath=${noHooks}`,
      '-c', 'core.fsmonitor=false',
      'worktree', 'add', '--detach', '--quiet', dir, commitOrRef,
    ]);
  } finally {
    fs.rmSync(noHooks, { recursive: true, force: true });
  }

  const cleanup = () => {
    run('git', ['-C', cloneDir, 'worktree', 'remove', '--force', dir], { allowFail: true });
  };
  return { dir, cleanup, sanitize: () => sanitizeAgentConfig(dir, { protect: cloneDir }) };
}

export function makePrWorktree(cloneDir, pr) {
  run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', pr.fetchRef]);
  run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', pr.baseRef]);

  const headCheck = run('git', ['-C', cloneDir, 'cat-file', '-e', `${pr.head}^{commit}`], { allowFail: true });
  if (headCheck.status !== 0) {
    throw new Error(`fetched ${pr.fetchRef}, but PR head ${pr.head} is missing (head may have moved)`);
  }

  return makeWorktreeAtRef(cloneDir, pr.head, 'code-review-pr-');
}

function resolveRefCommit(cloneDir, ref) {
  const candidates = [`origin/${ref}`, ref];
  for (const c of candidates) {
    const r = run('git', ['-C', cloneDir, 'rev-parse', '--verify', `${c}^{commit}`], { allowFail: true });
    if (r.status === 0) return r.stdout.trim();
  }
  run('git', ['-C', cloneDir, 'fetch', '--quiet', 'origin', ref], { allowFail: true });
  for (const c of candidates) {
    const r = run('git', ['-C', cloneDir, 'rev-parse', '--verify', `${c}^{commit}`], { allowFail: true });
    if (r.status === 0) return r.stdout.trim();
  }
  const fetchHead = run('git', ['-C', cloneDir, 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'], { allowFail: true });
  if (fetchHead.status === 0) return fetchHead.stdout.trim();
  throw new Error(`cannot resolve Git ref or commit: ${ref}`);
}

/**
 * Resolve slash-containing branch/tag names in `/tree/<rawPath>` or `/blob/<rawPath>`.
 */
export function resolveTreeOrBlobRef(cloneDir, target) {
  const parts = String(target.rawPath || '').split('/').filter(Boolean);
  if (parts.length <= 1) {
    return { ref: target.ref, subpath: target.subpath || '' };
  }
  const lsRemote = run('git', ['-C', cloneDir, 'ls-remote', '--heads', '--tags', 'origin'], { allowFail: true });
  const remoteRefs = new Set();
  if (lsRemote.status === 0) {
    for (const line of String(lsRemote.stdout || '').split('\n')) {
      const m = line.match(/refs\/(?:heads|tags)\/(.+)$/);
      if (m) remoteRefs.add(m[1].trim().replace(/\^\{\}$/, ''));
    }
  }
  const maxRefParts = target.kind === 'blob' ? parts.length - 1 : parts.length;
  for (let k = maxRefParts; k >= 1; k--) {
    const cand = parts.slice(0, k).join('/');
    if (remoteRefs.has(cand)) {
      return { ref: cand, subpath: parts.slice(k).join('/') };
    }
  }
  return { ref: target.ref, subpath: target.subpath || '' };
}

function collectScopedFileStats(worktreeDir, subpath) {
  const resolvedRoot = fs.realpathSync(worktreeDir);
  const absTarget = subpath ? path.resolve(resolvedRoot, ...subpath.split('/')) : resolvedRoot;
  if (!fs.existsSync(absTarget)) {
    throw new Error(`target path not found at ref: ${subpath || '.'}`);
  }
  const realTarget = fs.realpathSync(absTarget);
  const relCheck = path.relative(resolvedRoot, realTarget);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`target path escapes repository root: ${subpath}`);
  }

  const fileStats = [];
  const addFile = (absFile) => {
    const rel = path.relative(resolvedRoot, absFile).replace(/\\/g, '/');
    let lineCount = 0;
    try {
      const content = fs.readFileSync(absFile, 'utf8');
      lineCount = content ? content.split('\n').length : 0;
    } catch {
      lineCount = 0;
    }
    fileStats.push({ path: rel, added: lineCount, deleted: 0, binary: false });
  };

  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) addFile(abs);
    }
  };

  const st = fs.statSync(realTarget);
  if (st.isFile()) addFile(realTarget);
  else if (st.isDirectory()) walk(realTarget);

  if (fileStats.length === 0) {
    throw new Error(`no readable files matched at ${subpath || '.'}`);
  }
  return fileStats;
}

/**
 * Prepare a sanitized disposable worktree for non-PR GitHub targets:
 * `commit`, `compare`, `tree`, and `blob`.
 */
export function prepareNonPrGithubTarget(cloneDir, target) {
  if (target.kind === 'commit') {
    const sha = resolveRefCommit(cloneDir, target.sha);
    const parent = run('git', ['-C', cloneDir, 'rev-parse', '--verify', `${sha}^`], { allowFail: true });
    const baseSha = parent.status === 0 ? parent.stdout.trim() : EMPTY_TREE_SHA;
    const wt = makeWorktreeAtRef(cloneDir, sha, 'code-review-commit-');
    try {
      const diffRange = `${baseSha}..${sha}`;
      const diff = text('git', ['-C', wt.dir, 'diff', diffRange]);
      const title = text('git', ['-C', wt.dir, 'log', '-1', '--format=%s', sha], { allowFail: true }) || sha.slice(0, 12);
      const body = text('git', ['-C', wt.dir, 'log', '-1', '--format=%b', sha], { allowFail: true }) || '';
      wt.sanitize();
      return {
        targetKind: 'diff',
        dir: wt.dir,
        repoRoot: cloneDir,
        baseRef: baseSha.slice(0, 12),
        baseSha,
        head: sha,
        headRef: sha.slice(0, 12),
        diffCmd: `git diff ${diffRange}`,
        diff,
        title,
        body,
        targetDesc: `GitHub commit ${projectPath(target)}@${sha.slice(0, 12)}`,
        cleanup: wt.cleanup,
      };
    } catch (err) {
      wt.cleanup();
      throw err;
    }
  }

  if (target.kind === 'compare') {
    const baseSha = resolveRefCommit(cloneDir, target.baseRef);
    const headSha = resolveRefCommit(cloneDir, target.headRef);
    const wt = makeWorktreeAtRef(cloneDir, headSha, 'code-review-compare-');
    try {
      const diffRange = `${baseSha}${target.diffOp}${headSha}`;
      const diff = text('git', ['-C', wt.dir, 'diff', diffRange]);
      wt.sanitize();
      return {
        targetKind: 'diff',
        dir: wt.dir,
        repoRoot: cloneDir,
        baseRef: target.baseRef,
        baseSha,
        head: headSha,
        headRef: target.headRef,
        diffCmd: `git diff ${diffRange}`,
        diff,
        title: `Compare ${target.baseRef}${target.diffOp}${target.headRef}`,
        body: '',
        targetDesc: `GitHub compare ${projectPath(target)} (${target.baseRef}${target.diffOp}${target.headRef})`,
        cleanup: wt.cleanup,
      };
    } catch (err) {
      wt.cleanup();
      throw err;
    }
  }

  if (target.kind === 'tree' || target.kind === 'blob') {
    const { ref, subpath } = resolveTreeOrBlobRef(cloneDir, target);
    const headSha = resolveRefCommit(cloneDir, ref);
    const wt = makeWorktreeAtRef(cloneDir, headSha, `code-review-${target.kind}-`);
    try {
      wt.sanitize();
      const fileStats = collectScopedFileStats(wt.dir, subpath);
      return {
        targetKind: 'files',
        dir: wt.dir,
        repoRoot: cloneDir,
        baseRef: ref,
        baseSha: headSha,
        head: headSha,
        headRef: ref,
        diffCmd: 'none (direct file audit — read the listed target files directly)',
        diff: '',
        fileStats,
        title: `${target.kind === 'blob' ? 'File' : 'Tree'} audit ${ref}${subpath ? `/${subpath}` : ''}`,
        body: '',
        targetDesc: `GitHub ${target.kind} ${projectPath(target)}@${ref}${subpath ? `/${subpath}` : ''}`,
        cleanup: wt.cleanup,
      };
    } catch (err) {
      wt.cleanup();
      throw err;
    }
  }

  throw new Error(`unsupported non-PR GitHub target kind: ${target.kind}`);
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
