import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import {
  parseGithubTarget,
  parseOrigin,
  extractLastReviewedMeta,
  hasHeadBeenReviewed,
  resolveGithubAuth,
  githubApiPaginated,
  fetchPRContext,
  fetchLinkedSpecs,
  resolveIncrementalBase,
  prepareNonPrGithubTarget,
  postGithubReview,
} from '../skills/code-review/scripts/lib/github.mjs';

test('parseGithubTarget and parseOrigin handle PR, commit, compare, tree, and blob URLs', () => {
  assert.deepEqual(parseOrigin('git@github.com:amElnagdy/review-skills.git'), {
    host: 'github',
    origin: 'github.com',
    owner: 'amElnagdy',
    repo: 'review-skills',
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/pull/42#discussion_r1'), {
    kind: 'pr',
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    number: 42,
  });
  assert.deepEqual(parseGithubTarget('#99', 'https://ghe.corp.com/team/app.git'), {
    kind: 'pr',
    host: 'github',
    origin: 'ghe.corp.com',
    owner: 'team',
    repo: 'app',
    number: 99,
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/commit/abc1234def'), {
    kind: 'commit',
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    sha: 'abc1234def',
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/compare/main...feat/auth'), {
    kind: 'compare',
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    baseRef: 'main',
    diffOp: '...',
    headRef: 'feat/auth',
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/tree/main/src/auth'), {
    kind: 'tree',
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    ref: 'main',
    subpath: 'src/auth',
    rawPath: 'main/src/auth',
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/blob/main/src/auth/login.mjs'), {
    kind: 'blob',
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    ref: 'main',
    subpath: 'src/auth/login.mjs',
    rawPath: 'main/src/auth/login.mjs',
  });
});

test('extractLastReviewedMeta parses latest valid code-review:meta marker and ignores malformed markers', () => {
  const items = [
    { submitted_at: '2026-01-01T00:00:00Z', body: '<!-- code-review:meta {bad json} -->' },
    { submitted_at: '2026-01-02T00:00:00Z', body: 'ok\n<!-- code-review:meta {"last_sha":"1111111","schema":"v2"} -->\n' },
    { created_at: '2026-01-03T00:00:00Z', body: '<!-- code-review:meta {"last_sha":"2222222","schema":"v2"} -->' },
  ];
  const meta = extractLastReviewedMeta(items);
  assert.equal(meta.last_sha, '2222222');
  assert.equal(meta.schema, 'v2');
  assert.equal(hasHeadBeenReviewed(items, '2222222'), true);
  assert.equal(hasHeadBeenReviewed(items, '3333333'), false);
});

test('resolveGithubAuth falls back from gh to GITHUB_TOKEN to public mode', () => {
  assert.equal(resolveGithubAuth('github.com', { env: { PATH: '', GITHUB_TOKEN: 'tok_123' }, checkGh: false }).mode, 'token');
  assert.equal(resolveGithubAuth('github.com', { env: { PATH: '' }, checkGh: false }).mode, 'public');
});

test('fetchPRContext and fetchLinkedSpecs work via mocked fetch without gh CLI', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    const makeResp = (obj, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(obj),
    });
    if (url.endsWith('/pulls/10')) {
      return makeResp({
        title: 'Fix auth (#7)',
        body: 'Closes #7',
        html_url: 'https://github.com/o/r/pull/10',
        head: { sha: 'aaaa111', ref: 'feat' },
        base: { sha: '0000111', ref: 'main' },
      });
    }
    if (url.includes('/pulls/10/reviews')) {
      return makeResp([{ submitted_at: '2026-01-01T00:00:00Z', body: '<!-- code-review:meta {"last_sha":"9999000","schema":"v2"} -->' }]);
    }
    if (url.includes('/pulls/10/comments')) {
      return makeResp([{ id: 50, path: 'a.mjs', line: 3, user: { login: 'bot' }, body: 'existing' }]);
    }
    if (url.includes('/issues/10/comments')) return makeResp([]);
    if (url.endsWith('/issues/7')) {
      return makeResp({ title: 'Auth bug', html_url: 'https://github.com/o/r/issues/7', body: 'Must reject null user.' });
    }
    return makeResp({}, 404);
  };

  const target = { host: 'github', origin: 'github.com', owner: 'o', repo: 'r', number: 10 };
  const auth = { mode: 'public', ghBin: null, token: null };
  const ctx = await fetchPRContext(target, { auth, fetchImpl: fakeFetch });

  assert.equal(ctx.pr.head, 'aaaa111');
  assert.equal(ctx.lastMeta.last_sha, '9999000');
  assert.equal(ctx.alreadyReviewed, false);
  assert.equal(ctx.existingComments.length, 1);

  const spec = await fetchLinkedSpecs(target, ctx.pr, '', { auth, fetchImpl: fakeFetch });
  assert.match(spec, /Issue #7: Auth bug/);
  assert.ok(calls.some(u => u.endsWith('/issues/7')));
});

test('resolveIncrementalBase scopes to ancestor last_sha and falls back on non-ancestor (force push)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-inc-'));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  try {
    git('init', '-b', 'main');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 't@e.com');
    fs.writeFileSync(path.join(dir, 'f.txt'), '1\n');
    git('add', '.');
    git('commit', '-m', 'base');
    const baseSha = git('rev-parse', 'HEAD');

    fs.writeFileSync(path.join(dir, 'f.txt'), '2\n');
    git('add', '.');
    git('commit', '-m', 'c1');
    const c1 = git('rev-parse', 'HEAD');

    fs.writeFileSync(path.join(dir, 'f.txt'), '3\n');
    git('add', '.');
    git('commit', '-m', 'c2');
    const c2 = git('rev-parse', 'HEAD');

    const inc = resolveIncrementalBase(dir, { head: c2, baseSha }, { last_sha: c1 });
    assert.equal(inc.incremental, true);
    assert.equal(inc.baseSha, c1);

    // Non-existent / rebased SHA falls back to pr.baseSha
    const fallback = resolveIncrementalBase(dir, { head: c2, baseSha }, { last_sha: 'deadbeefdeadbeef' });
    assert.equal(fallback.incremental, false);
    assert.equal(fallback.baseSha, baseSha);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('postGithubReview demotes inline comments and retries when GitHub returns 422', async () => {
  const requests = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    if (requests.length === 1) {
      return {
        ok: false,
        status: 422,
        text: async () => JSON.stringify({ message: 'Validation Failed', errors: ['line could not be resolved'] }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: 777, html_url: 'https://github.com/o/r/pull/10#pullrequestreview-777' }),
    };
  };

  const f1 = {
    id: 'M1',
    status: 'agreed',
    severity: 'blocking',
    axis: 'correctness',
    file: 'src/a.mjs',
    line_start: 5,
    line_end: 5,
    claim: 'Null deref',
    evidence: 'a.mjs:5',
    recommendation: 'Check null',
    verification: 'traced-in-code',
  };

  const res = await postGithubReview(
    { host: 'github', origin: 'github.com', owner: 'o', repo: 'r', number: 10 },
    {
      head: 'abc1234',
      base: 'main',
      mode: 'fast',
      finalDoc: { summary: 'Found 1 issue.' },
      postedFindings: [f1],
      demotedFindings: [],
      comments: [{ path: 'src/a.mjs', line: 5, body: 'inline' }],
      auth: { mode: 'token', token: 'tok' },
      fetchImpl: fakeFetch,
    },
  );

  assert.equal(requests.length, 2);
  assert.equal(requests[0].comments.length, 1);
  assert.equal(requests[1].comments.length, 0);
  assert.match(requests[1].body, /Findings outside diff \/ unanchorable inline/);
  assert.match(requests[1].body, /Null deref/);
  assert.equal(res.fallback422, true);
  assert.equal(res.demotedCount, 1);
});

test('githubApiPaginated follows Link rel="next" across multiple pages and finds latest meta marker', async () => {
  const visited = [];
  const fakeFetch = async (url) => {
    visited.push(url);
    if (url.endsWith('reviews?per_page=2') || url.includes('&page=1')) {
      return {
        ok: true,
        status: 200,
        headers: new Map([['link', '<https://api.github.com/repos/o/r/pulls/10/reviews?per_page=2&page=2>; rel="next"']]),
        text: async () => JSON.stringify([{ id: 1, submitted_at: '2026-01-01T00:00:00Z', body: '<!-- code-review:meta {"last_sha":"1111111","schema":"v2"} -->' }]),
      };
    }
    if (url.includes('&page=2')) {
      return {
        ok: true,
        status: 200,
        headers: new Map([['link', '<https://api.github.com/repos/o/r/pulls/10/reviews?per_page=2&page=1>; rel="prev", <https://api.github.com/repos/o/r/pulls/10/reviews?per_page=2&page=3>; rel="next"']]),
        text: async () => JSON.stringify([{ id: 2, submitted_at: '2026-01-02T00:00:00Z', body: 'plain review' }]),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify([{ id: 3, submitted_at: '2026-01-03T00:00:00Z', body: '<!-- code-review:meta {"last_sha":"3333333","schema":"v2"} -->' }]),
    };
  };

  const items = await githubApiPaginated(
    { host: 'github', origin: 'github.com', owner: 'o', repo: 'r', number: 10 },
    'repos/o/r/pulls/10/reviews?per_page=2',
    { auth: { mode: 'public', token: null }, fetchImpl: fakeFetch },
  );

  assert.equal(visited.length, 3);
  assert.equal(items.length, 3);
  assert.equal(extractLastReviewedMeta(items)?.last_sha, '3333333');
});

test('prepareNonPrGithubTarget handles commit, compare, tree (with slash branch), and blob, and post refuses non-PR targets', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-nonpr-'));
  const work = path.join(base, 'work');
  const bare = path.join(base, 'remote.git');
  const clone = path.join(base, 'clone');
  const outDir = path.join(base, 'out');
  const reviewMjs = path.resolve('skills/code-review/scripts/review.mjs');

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  const cleanups = [];

  try {
    fs.mkdirSync(work, { recursive: true });
    g(work, 'init', '-b', 'main');
    g(work, 'config', 'user.name', 'Test');
    g(work, 'config', 'user.email', 't@e.com');
    fs.mkdirSync(path.join(work, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(work, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(work, '.agents', 'hook.txt'), 'untrusted');
    fs.writeFileSync(path.join(work, 'src', 'auth', 'login.mjs'), 'export const v = 1;\n');
    g(work, 'add', '.');
    g(work, 'commit', '-m', 'base');
    const c1 = g(work, 'rev-parse', 'HEAD');

    g(work, 'checkout', '-b', 'feat/v2');
    fs.writeFileSync(path.join(work, 'src', 'auth', 'login.mjs'), 'export const v = 2;\n');
    fs.writeFileSync(path.join(work, 'src', 'extra.mjs'), 'export const e = 1;\n');
    g(work, 'add', '.');
    g(work, 'commit', '-m', 'feat v2 commit');
    const c2 = g(work, 'rev-parse', 'HEAD');

    execFileSync('git', ['clone', '--bare', work, bare]);
    execFileSync('git', ['clone', bare, clone]);

    const commitPrep = prepareNonPrGithubTarget(clone, parseGithubTarget(`https://github.com/o/r/commit/${c2}`));
    cleanups.push(commitPrep.cleanup);
    assert.equal(commitPrep.targetKind, 'diff');
    assert.equal(commitPrep.baseSha, c1);
    assert.match(commitPrep.diff, /export const v = 2;/);
    assert.equal(fs.existsSync(path.join(commitPrep.dir, '.agents')), false);

    const comparePrep = prepareNonPrGithubTarget(clone, parseGithubTarget('https://github.com/o/r/compare/main...feat/v2'));
    cleanups.push(comparePrep.cleanup);
    assert.equal(comparePrep.targetKind, 'diff');
    assert.match(comparePrep.diff, /extra\.mjs/);

    const treePrep = prepareNonPrGithubTarget(clone, parseGithubTarget('https://github.com/o/r/tree/feat/v2/src/auth'));
    cleanups.push(treePrep.cleanup);
    assert.equal(treePrep.targetKind, 'files');
    assert.deepEqual(treePrep.fileStats.map(f => f.path), ['src/auth/login.mjs']);
    assert.equal(fs.existsSync(path.join(treePrep.dir, '.agents')), false);

    const blobPrep = prepareNonPrGithubTarget(clone, parseGithubTarget('https://github.com/o/r/blob/feat/v2/src/extra.mjs'));
    cleanups.push(blobPrep.cleanup);
    assert.equal(blobPrep.targetKind, 'files');
    assert.deepEqual(blobPrep.fileStats.map(f => f.path), ['src/extra.mjs']);

    // Verify `post` refuses non-PR target cleanly with exit code 2
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'context.json'), JSON.stringify({
      schema: 'code-review.context.v2',
      isLocal: false,
      dryRun: false,
      target: { kind: 'commit', owner: 'o', repo: 'r', sha: c2 },
      head: c2,
    }));
    const postRes = spawnSync('node', [reviewMjs, 'post', '--out-dir', outDir], { encoding: 'utf8', windowsHide: true });
    assert.equal(postRes.status, 2);
    assert.match(postRes.stderr, /only supported for GitHub pull requests/);
  } finally {
    for (const fn of cleanups) {
      try { fn(); } catch { /* ignore */ }
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
