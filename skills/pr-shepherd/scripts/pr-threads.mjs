#!/usr/bin/env node
// pr-shepherd · pr-threads.mjs
// Cross-platform pure Node.js (zero bash/jq) GitHub PR thread harvester, replier, and resolver.
// Reuses code-review's Auth Hierarchy (gh -> GITHUB_TOKEN/GH_TOKEN -> public REST fallback).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { text, run } from '../../code-review/scripts/lib/shell.mjs';
import {
  parseGithubTarget,
  projectPath,
  resolveGithubAuth,
  githubApi,
  githubApiPaginated,
  extractLastReviewedMeta,
} from '../../code-review/scripts/lib/github.mjs';

const HELP = `pr-shepherd · pr-threads.mjs

Usage:
  node pr-threads.mjs harvest <pr-url | number> [--all]
  node pr-threads.mjs reply <pr-url | number> --thread-id <id> (--body <text> | --body-file <path>)
  node pr-threads.mjs resolve <pr-url | number> --thread-id <id>
  node pr-threads.mjs --help

Options:
  --all                 Include already-resolved threads in harvest output
  --thread-id <id>      GraphQL review thread node ID (PRRT_...) or numeric REST comment ID (reply only)
  --body <text>         Reply markdown body (use '-' for stdin)
  --body-file <path>    Read reply markdown body from a file
`;

const INLINE_MARKER_RE = /<!--\s*(code-review|debate-review):([A-Za-z0-9_-]+)\s+status=([a-z-]+)\s+severity=([a-z-]+)(?:\s+level=(P\d))?[^>]*-->/i;
const REVIEW_MARKER_RE = /<!--\s*(code-review|debate-review)\s+head=([0-9a-f]{7,40})\b([^>]*)-->/i;

function fail(code, msg) {
  process.stderr.write(`pr-threads: ${msg}\n`);
  process.exit(code);
}

function resolvePrTarget(rawTarget) {
  const origin = text('git', ['remote', 'get-url', 'origin'], { allowFail: true });
  const t = parseGithubTarget(rawTarget, origin || null);
  if (t.kind !== 'pr') {
    throw new Error(`pr-threads requires a GitHub pull request URL or number (got ${t.kind})`);
  }
  return t;
}

export function parseCommentMarker(body) {
  const m = String(body || '').match(INLINE_MARKER_RE);
  if (!m) return null;
  return {
    tool: m[1],
    id: m[2],
    status: m[3],
    severity: m[4],
    level: m[5] || null,
  };
}

export function parseReviewHeadMarker(body) {
  const m = String(body || '').match(REVIEW_MARKER_RE);
  if (!m) return null;
  return { tool: m[1], head: m[2] };
}

function graphqlEndpoint(origin) {
  return origin === 'github.com' ? 'https://api.github.com/graphql' : `https://${origin}/api/graphql`;
}

export async function githubGraphql(t, query, variables = {}, { auth, fetchImpl = globalThis.fetch } = {}) {
  const resolvedAuth = auth || resolveGithubAuth(t.origin);

  if (resolvedAuth.mode === 'gh') {
    const ghEnv = { ...process.env, GH_HOST: t.origin };
    const res = run(resolvedAuth.ghBin, ['api', 'graphql', '--input', '-'], {
      env: ghEnv,
      input: JSON.stringify({ query, variables }),
      allowFail: true,
    });
    if (res.status !== 0) {
      throw new Error(`gh api graphql failed: ${(res.stderr || res.stdout || '').trim()}`);
    }
    const parsed = JSON.parse(res.stdout);
    if (parsed.errors?.length) {
      throw new Error(`GitHub GraphQL error: ${parsed.errors.map(e => e.message).join('; ')}`);
    }
    return parsed.data;
  }

  if (!resolvedAuth.token) {
    const err = new Error('GitHub GraphQL requires `gh auth login` or GITHUB_TOKEN / GH_TOKEN');
    err.code = 'AUTH_REQUIRED';
    throw err;
  }

  const resp = await fetchImpl(graphqlEndpoint(t.origin), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resolvedAuth.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'antigravity-pr-shepherd/2.0',
    },
    body: JSON.stringify({ query, variables }),
  });

  const respText = await resp.text();
  if (!resp.ok) {
    throw new Error(`GitHub GraphQL HTTP ${resp.status}: ${respText.slice(0, 500)}`);
  }
  const parsed = JSON.parse(respText);
  if (parsed.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${parsed.errors.map(e => e.message).join('; ')}`);
  }
  return parsed.data;
}

const HARVEST_QUERY = `
query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      url
      title
      state
      mergeable
      headRefOid
      headRefName
      baseRefName
      author { login }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              state
              contexts(first: 100) {
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    detailsUrl
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          isCollapsed
          path
          line
          originalLine
          diffSide
          comments(first: 50) {
            nodes {
              id
              databaseId
              body
              createdAt
              url
              author {
                login
                __typename
              }
            }
          }
        }
      }
    }
  }
}
`;

function normalizeCiChecks(rollup) {
  if (!rollup) {
    return { state: 'UNKNOWN', summary: { total: 0, passing: 0, failing: 0, pending: 0 }, checks: [] };
  }
  const checks = [];
  let passing = 0;
  let failing = 0;
  let pending = 0;

  for (const node of rollup.contexts?.nodes || []) {
    if (node.__typename === 'StatusContext') {
      const st = String(node.state || '').toUpperCase();
      const bucket = st === 'SUCCESS' ? 'passing' : (st === 'PENDING' || st === 'EXPECTED' ? 'pending' : 'failing');
      if (bucket === 'passing') passing += 1;
      else if (bucket === 'pending') pending += 1;
      else failing += 1;
      checks.push({
        name: node.context,
        kind: 'status',
        status: st,
        conclusion: st,
        bucket,
        detailsUrl: node.targetUrl || null,
      });
    } else {
      const status = String(node.status || '').toUpperCase();
      const conclusion = node.conclusion ? String(node.conclusion).toUpperCase() : null;
      let bucket = 'pending';
      if (status === 'COMPLETED') {
        bucket = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion) ? 'passing' : 'failing';
      }
      if (bucket === 'passing') passing += 1;
      else if (bucket === 'pending') pending += 1;
      else failing += 1;
      checks.push({
        name: node.name,
        kind: 'check_run',
        status,
        conclusion,
        bucket,
        detailsUrl: node.detailsUrl || null,
      });
    }
  }

  return {
    state: rollup.state || 'UNKNOWN',
    summary: { total: checks.length, passing, failing, pending },
    checks,
  };
}

function normalizeRestChecks(checkRunsResp) {
  const runs = checkRunsResp?.check_runs || [];
  let passing = 0;
  let failing = 0;
  let pending = 0;
  const checks = runs.map(r => {
    const status = String(r.status || '').toUpperCase();
    const conclusion = r.conclusion ? String(r.conclusion).toUpperCase() : null;
    let bucket = 'pending';
    if (status === 'COMPLETED') {
      bucket = ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(conclusion) ? 'passing' : 'failing';
    }
    if (bucket === 'passing') passing += 1;
    else if (bucket === 'pending') pending += 1;
    else failing += 1;
    return {
      name: r.name,
      kind: 'check_run',
      status,
      conclusion,
      bucket,
      detailsUrl: r.html_url || r.details_url || null,
    };
  });
  const state = failing > 0 ? 'FAILURE' : pending > 0 ? 'PENDING' : checks.length > 0 ? 'SUCCESS' : 'UNKNOWN';
  return { state, summary: { total: checks.length, passing, failing, pending }, checks };
}

export async function harvestPullRequest(t, { includeResolved = false, auth, fetchImpl = globalThis.fetch, maxPages = 10 } = {}) {
  const resolvedAuth = auth || resolveGithubAuth(t.origin);
  const repo = projectPath(t);

  const [reviews, issueComments] = await Promise.all([
    githubApiPaginated(t, `repos/${repo}/pulls/${t.number}/reviews?per_page=100`, { auth: resolvedAuth, fetchImpl, maxPages }),
    githubApiPaginated(t, `repos/${repo}/issues/${t.number}/comments?per_page=100`, { auth: resolvedAuth, fetchImpl, maxPages }).catch(() => []),
  ]);

  let prMeta = null;
  let ci = null;
  let allThreads = [];
  let graphqlSupported = true;

  if (resolvedAuth.mode === 'public') {
    graphqlSupported = false;
  } else {
    let cursor = null;
    for (let page = 0; page < maxPages; page++) {
      const data = await githubGraphql(t, HARVEST_QUERY, {
        owner: t.owner,
        repo: t.repo,
        number: t.number,
        cursor,
      }, { auth: resolvedAuth, fetchImpl });

      const pr = data?.repository?.pullRequest;
      if (!pr) throw new Error(`pull request #${t.number} not found in ${repo}`);
      if (!prMeta) {
        prMeta = {
          owner: t.owner,
          repo: t.repo,
          number: t.number,
          url: pr.url,
          title: pr.title,
          state: pr.state,
          mergeable: pr.mergeable,
          author: pr.author?.login || null,
          head: pr.headRefOid,
          headRef: pr.headRefName,
          baseRef: pr.baseRefName,
        };
        const rollup = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup || null;
        ci = normalizeCiChecks(rollup);
      }

      const nodes = pr.reviewThreads?.nodes || [];
      for (const th of nodes) {
        const comments = (th.comments?.nodes || []).map(c => ({
          id: c.id,
          databaseId: c.databaseId,
          author: c.author?.login || 'unknown',
          authorBot: c.author?.__typename === 'Bot',
          body: c.body || '',
          createdAt: c.createdAt,
          url: c.url,
          marker: parseCommentMarker(c.body),
        }));
        const first = comments[0] || {};
        allThreads.push({
          threadId: th.id,
          replyTo: first.databaseId || null,
          isResolved: Boolean(th.isResolved),
          isOutdated: Boolean(th.isOutdated),
          isCollapsed: Boolean(th.isCollapsed),
          path: th.path,
          line: th.line ?? th.originalLine ?? null,
          originalLine: th.originalLine ?? null,
          diffSide: th.diffSide || 'RIGHT',
          marker: first.marker || null,
          commentCount: comments.length,
          comments,
        });
      }

      const pageInfo = pr.reviewThreads?.pageInfo;
      if (!pageInfo?.hasNextPage || !pageInfo?.endCursor) break;
      cursor = pageInfo.endCursor;
    }
  }

  // Fallback for public unauthenticated mode (REST only)
  if (!graphqlSupported) {
    const pr = await githubApi(t, `repos/${repo}/pulls/${t.number}`, { auth: resolvedAuth, fetchImpl });
    const restComments = await githubApiPaginated(t, `repos/${repo}/pulls/${t.number}/comments?per_page=100`, { auth: resolvedAuth, fetchImpl, maxPages });
    let checkRuns = { check_runs: [] };
    try {
      checkRuns = await githubApi(t, `repos/${repo}/commits/${pr.head?.sha}/check-runs?per_page=100`, { auth: resolvedAuth, fetchImpl });
    } catch {
      // ignore if check-runs inaccessible
    }
    prMeta = {
      owner: t.owner,
      repo: t.repo,
      number: t.number,
      url: pr.html_url,
      title: pr.title,
      state: String(pr.state || '').toUpperCase(),
      mergeable: pr.mergeable_state || null,
      author: pr.user?.login || null,
      head: pr.head?.sha,
      headRef: pr.head?.ref,
      baseRef: pr.base?.ref,
    };
    ci = normalizeRestChecks(checkRuns);

    const byRoot = new Map();
    for (const c of restComments) {
      const rootId = c.in_reply_to_id || c.id;
      if (!byRoot.has(rootId)) byRoot.set(rootId, []);
      byRoot.get(rootId).push({
        id: c.node_id || String(c.id),
        databaseId: c.id,
        author: c.user?.login || 'unknown',
        authorBot: c.user?.type === 'Bot',
        body: c.body || '',
        createdAt: c.created_at,
        url: c.html_url,
        marker: parseCommentMarker(c.body),
        path: c.path,
        line: c.line ?? c.original_line ?? null,
        originalLine: c.original_line ?? null,
        diffSide: c.side || 'RIGHT',
      });
    }
    for (const [rootId, comments] of byRoot.entries()) {
      const first = comments[0];
      allThreads.push({
        threadId: null,
        replyTo: rootId,
        isResolved: null,
        isOutdated: first.line == null && first.originalLine != null,
        isCollapsed: false,
        path: first.path,
        line: first.line,
        originalLine: first.originalLine,
        diffSide: first.diffSide,
        marker: first.marker,
        commentCount: comments.length,
        comments,
      });
    }
  }

  const resolvedCount = allThreads.filter(th => th.isResolved === true).length;
  const unresolvedCount = allThreads.filter(th => th.isResolved !== true).length;
  const threads = includeResolved ? allThreads : allThreads.filter(th => th.isResolved !== true);

  const normalizedReviews = (reviews || [])
    .filter(r => String(r.body || '').trim().length > 0)
    .map(r => ({
      id: r.id,
      author: r.user?.login || 'unknown',
      authorBot: r.user?.type === 'Bot',
      state: r.state,
      commitId: r.commit_id || null,
      submittedAt: r.submitted_at || null,
      body: r.body,
      headMarker: parseReviewHeadMarker(r.body),
    }));

  const latestMeta = extractLastReviewedMeta([...(reviews || []), ...(issueComments || [])]);

  return {
    schema: 'pr-shepherd.harvest.v1',
    pr: prMeta,
    latestMeta,
    ci,
    counts: {
      totalThreads: allThreads.length,
      unresolvedThreads: unresolvedCount,
      resolvedThreads: resolvedCount,
      reviews: normalizedReviews.length,
    },
    threads,
    reviews: normalizedReviews,
    capabilities: {
      graphql: graphqlSupported,
      canResolve: graphqlSupported,
      canReply: resolvedAuth.mode !== 'public',
    },
  };
}

const REPLY_MUTATION = `
mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment {
      id
      databaseId
      url
      createdAt
    }
  }
}
`;

export async function replyToThread(t, { threadId, body, auth, fetchImpl = globalThis.fetch }) {
  if (!threadId) throw new Error('--thread-id is required');
  if (!String(body || '').trim()) throw new Error('reply body cannot be empty');

  if (/^\d+$/.test(String(threadId))) {
    const repo = projectPath(t);
    const resp = await githubApi(t, `repos/${repo}/pulls/${t.number}/comments/${threadId}/replies`, {
      method: 'POST',
      body: { body },
      auth,
      fetchImpl,
    });
    return { ok: true, mode: 'rest', id: resp.id, url: resp.html_url || null };
  }

  const data = await githubGraphql(t, REPLY_MUTATION, { threadId, body }, { auth, fetchImpl });
  const c = data?.addPullRequestReviewThreadReply?.comment;
  return { ok: true, mode: 'graphql', id: c?.id || null, databaseId: c?.databaseId || null, url: c?.url || null };
}

const RESOLVE_MUTATION = `
mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread {
      id
      isResolved
    }
  }
}
`;

export async function resolveThread(t, { threadId, auth, fetchImpl = globalThis.fetch }) {
  if (!threadId) throw new Error('--thread-id is required');
  const data = await githubGraphql(t, RESOLVE_MUTATION, { threadId }, { auth, fetchImpl });
  const thread = data?.resolveReviewThread?.thread;
  return { ok: Boolean(thread?.isResolved), threadId: thread?.id || threadId, isResolved: Boolean(thread?.isResolved) };
}

function parseCli(argv) {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  const opts = { sub, positional: [], includeResolved: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => {
      if (i + 1 >= rest.length) fail(2, `missing value for ${a}`);
      return rest[++i];
    };
    if (a === '--all') opts.includeResolved = true;
    else if (a === '--thread-id') opts.threadId = next();
    else if (a === '--body') opts.body = next();
    else if (a === '--body-file') opts.bodyFile = next();
    else if (a === '--help' || a === '-h') { process.stdout.write(HELP); process.exit(0); }
    else if (a.startsWith('--')) fail(2, `unknown option ${a}`);
    else opts.positional.push(a);
  }
  return opts;
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.positional.length !== 1) fail(2, `${opts.sub} requires <pr-url | number>`);
  const target = resolvePrTarget(opts.positional[0]);

  if (opts.sub === 'harvest') {
    const out = await harvestPullRequest(target, { includeResolved: opts.includeResolved });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else if (opts.sub === 'reply') {
    let body = opts.body;
    if (opts.bodyFile) body = fs.readFileSync(opts.bodyFile, 'utf8');
    else if (body === '-') body = fs.readFileSync(0, 'utf8');
    const out = await replyToThread(target, { threadId: opts.threadId, body });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else if (opts.sub === 'resolve') {
    const out = await resolveThread(target, { threadId: opts.threadId });
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    fail(2, `unknown subcommand: ${opts.sub}`);
  }
}

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main().catch(err => {
    process.stderr.write(`pr-threads: ${err.message}\n`);
    process.exit(1);
  });
}
