import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  parseGithubTarget,
  parseOrigin,
  extractLastReviewedMeta,
  hasHeadBeenReviewed,
  resolveGithubAuth,
  fetchPRContext,
  fetchLinkedSpecs,
  resolveIncrementalBase,
  postGithubReview,
} from '../skills/code-review/scripts/lib/github.mjs';

test('parseGithubTarget and parseOrigin handle GitHub HTTPS, SSH, GHE, and bare PR numbers', () => {
  assert.deepEqual(parseOrigin('git@github.com:amElnagdy/review-skills.git'), {
    host: 'github',
    origin: 'github.com',
    owner: 'amElnagdy',
    repo: 'review-skills',
  });
  assert.deepEqual(parseGithubTarget('https://github.com/org/repo/pull/42#discussion_r1'), {
    host: 'github',
    origin: 'github.com',
    owner: 'org',
    repo: 'repo',
    number: 42,
  });
  assert.deepEqual(parseGithubTarget('#99', 'https://ghe.corp.com/team/app.git'), {
    host: 'github',
    origin: 'ghe.corp.com',
    owner: 'team',
    repo: 'app',
    number: 99,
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
