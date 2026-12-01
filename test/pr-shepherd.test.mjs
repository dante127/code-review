import test from 'node:test';
import assert from 'node:assert/strict';

import {
  harvestPullRequest,
  replyToThread,
  resolveThread,
  parseCommentMarker,
} from '../skills/pr-shepherd/scripts/pr-threads.mjs';

const TARGET = { kind: 'pr', host: 'github', origin: 'github.com', owner: 'org', repo: 'app', number: 42 };
const TOKEN_AUTH = { mode: 'token', ghBin: null, token: 'tok_test' };

test('parseCommentMarker parses code-review and debate-review inline HTML markers', () => {
  const m1 = parseCommentMarker('<!-- code-review:M1 status=agreed severity=blocking level=P0 -->\n> [!CAUTION]');
  assert.deepEqual(m1, { tool: 'code-review', id: 'M1', status: 'agreed', severity: 'blocking', level: 'P0' });

  const m2 = parseCommentMarker('<!-- debate-review:F2 status=contested severity=non-blocking -->');
  assert.deepEqual(m2, { tool: 'debate-review', id: 'F2', status: 'contested', severity: 'non-blocking', level: null });
});

test('harvestPullRequest paginates GraphQL reviewThreads, parses CI rollup and markers, and filters resolved', async () => {
  let gqlCalls = 0;
  const fakeFetch = async (url, init) => {
    if (url.includes('/graphql')) {
      gqlCalls += 1;
      const payload = JSON.parse(init.body);
      if (!payload.variables.cursor) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  url: 'https://github.com/org/app/pull/42',
                  title: 'Add auth guard',
                  state: 'OPEN',
                  mergeable: 'MERGEABLE',
                  headRefOid: 'abc1234567890',
                  headRefName: 'feat/auth',
                  baseRefName: 'main',
                  author: { login: 'dante127' },
                  commits: {
                    nodes: [{
                      commit: {
                        statusCheckRollup: {
                          state: 'FAILURE',
                          contexts: {
                            nodes: [
                              { __typename: 'CheckRun', name: 'unit-tests', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci/1' },
                              { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci/2' },
                              { __typename: 'StatusContext', context: 'deploy/preview', state: 'PENDING', targetUrl: 'https://ci/3' },
                            ],
                          },
                        },
                      },
                    }],
                  },
                  reviewThreads: {
                    pageInfo: { hasNextPage: true, endCursor: 'CURSOR_2' },
                    nodes: [
                      {
                        id: 'PRRT_1',
                        isResolved: false,
                        isOutdated: false,
                        isCollapsed: false,
                        path: 'src/auth.mjs',
                        line: 12,
                        originalLine: 12,
                        diffSide: 'RIGHT',
                        comments: {
                          nodes: [{
                            id: 'PRRC_1',
                            databaseId: 1001,
                            body: '<!-- code-review:M1 status=agreed severity=blocking level=P0 -->\nMissing check',
                            createdAt: '2026-01-01T00:00:00Z',
                            url: 'https://github.com/org/app/pull/42#discussion_r1001',
                            author: { login: 'dante127', __typename: 'User' },
                          }],
                        },
                      },
                      {
                        id: 'PRRT_2',
                        isResolved: true,
                        isOutdated: true,
                        isCollapsed: false,
                        path: 'src/old.mjs',
                        line: 5,
                        originalLine: 5,
                        diffSide: 'RIGHT',
                        comments: {
                          nodes: [{
                            id: 'PRRC_2',
                            databaseId: 1002,
                            body: 'Already fixed',
                            createdAt: '2026-01-01T00:01:00Z',
                            url: 'https://github.com/org/app/pull/42#discussion_r1002',
                            author: { login: 'copilot', __typename: 'Bot' },
                          }],
                        },
                      },
                    ],
                  },
                },
              },
            },
          }),
        };
      }
      assert.equal(payload.variables.cursor, 'CURSOR_2');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    id: 'PRRT_3',
                    isResolved: false,
                    isOutdated: false,
                    isCollapsed: false,
                    path: 'src/db.mjs',
                    line: 30,
                    originalLine: 30,
                    diffSide: 'RIGHT',
                    comments: {
                      nodes: [{
                        id: 'PRRC_3',
                        databaseId: 1003,
                        body: 'SQL parameterization needed',
                        createdAt: '2026-01-01T00:02:00Z',
                        url: 'https://github.com/org/app/pull/42#discussion_r1003',
                        author: { login: 'chatgpt-codex-connector', __typename: 'Bot' },
                      }],
                    },
                  }],
                },
              },
            },
          },
        }),
      };
    }

    if (url.includes('/pulls/42/reviews')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify([
          {
            id: 500,
            user: { login: 'dante127', type: 'User' },
            state: 'COMMENTED',
            commit_id: 'abc1234567890',
            submitted_at: '2026-01-01T00:05:00Z',
            body: '<!-- code-review head=abc1234567890 mode=deep -->\n<!-- code-review:meta {"last_sha":"abc1234567890","schema":"v2"} -->\nSummary',
          },
        ]),
      };
    }

    if (url.includes('/issues/42/comments')) {
      return { ok: true, status: 200, headers: new Map(), text: async () => '[]' };
    }

    throw new Error(`unexpected URL: ${url}`);
  };

  const unresolvedOnly = await harvestPullRequest(TARGET, { auth: TOKEN_AUTH, fetchImpl: fakeFetch });
  assert.equal(gqlCalls, 2);
  assert.equal(unresolvedOnly.counts.totalThreads, 3);
  assert.equal(unresolvedOnly.counts.unresolvedThreads, 2);
  assert.equal(unresolvedOnly.counts.resolvedThreads, 1);
  assert.equal(unresolvedOnly.threads.length, 2);
  assert.equal(unresolvedOnly.threads[0].threadId, 'PRRT_1');
  assert.equal(unresolvedOnly.threads[0].marker.id, 'M1');
  assert.equal(unresolvedOnly.threads[1].comments[0].authorBot, true);
  assert.equal(unresolvedOnly.ci.state, 'FAILURE');
  assert.deepEqual(unresolvedOnly.ci.summary, { total: 3, passing: 1, failing: 1, pending: 1 });
  assert.equal(unresolvedOnly.latestMeta.last_sha, 'abc1234567890');
  assert.equal(unresolvedOnly.capabilities.canResolve, true);

  const all = await harvestPullRequest(TARGET, { includeResolved: true, auth: TOKEN_AUTH, fetchImpl: fakeFetch });
  assert.equal(all.threads.length, 3);
});

test('harvestPullRequest falls back to public REST when unauthenticated', async () => {
  const fakeFetch = async (url) => {
    const resp = (obj) => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(obj) });
    if (url.endsWith('/pulls/42')) {
      return resp({
        html_url: 'https://github.com/org/app/pull/42',
        title: 'Public PR',
        state: 'open',
        user: { login: 'alice' },
        head: { sha: '11112222', ref: 'feat' },
        base: { ref: 'main' },
      });
    }
    if (url.includes('/pulls/42/comments')) {
      return resp([
        { id: 10, path: 'a.mjs', line: 3, user: { login: 'bot', type: 'Bot' }, body: 'note', created_at: '2026-01-01T00:00:00Z' },
        { id: 11, in_reply_to_id: 10, path: 'a.mjs', line: 3, user: { login: 'alice', type: 'User' }, body: 'reply', created_at: '2026-01-01T00:01:00Z' },
      ]);
    }
    if (url.includes('/check-runs')) {
      return resp({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: 'https://ci/1' }] });
    }
    return resp([]);
  };

  const out = await harvestPullRequest(TARGET, { auth: { mode: 'public', token: null }, fetchImpl: fakeFetch });
  assert.equal(out.capabilities.graphql, false);
  assert.equal(out.threads.length, 1);
  assert.equal(out.threads[0].replyTo, 10);
  assert.equal(out.threads[0].commentCount, 2);
  assert.equal(out.ci.summary.passing, 1);
});

test('replyToThread and resolveThread execute GraphQL mutations and REST reply fallback', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body });
    if (url.includes('/graphql')) {
      if (body.query.includes('addPullRequestReviewThreadReply')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            data: { addPullRequestReviewThreadReply: { comment: { id: 'PRRC_9', databaseId: 900, url: 'https://gh/900' } } },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          data: { resolveReviewThread: { thread: { id: 'PRRT_1', isResolved: true } } },
        }),
      };
    }
    return {
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ id: 901, html_url: 'https://gh/901' }),
    };
  };

  const gqlReply = await replyToThread(TARGET, { threadId: 'PRRT_1', body: 'Fixed in abc1234', auth: TOKEN_AUTH, fetchImpl: fakeFetch });
  assert.equal(gqlReply.mode, 'graphql');
  assert.equal(gqlReply.databaseId, 900);

  const restReply = await replyToThread(TARGET, { threadId: '1001', body: 'REST reply', auth: TOKEN_AUTH, fetchImpl: fakeFetch });
  assert.equal(restReply.mode, 'rest');
  assert.equal(restReply.id, 901);

  const resolved = await resolveThread(TARGET, { threadId: 'PRRT_1', auth: TOKEN_AUTH, fetchImpl: fakeFetch });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.isResolved, true);
});
