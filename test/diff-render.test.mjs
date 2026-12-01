import test from 'node:test';
import assert from 'node:assert/strict';

import { diffLineMap, anchor } from '../skills/code-review/scripts/lib/diff.mjs';
import { renderInline, renderGithubBody, renderLocalReport } from '../skills/code-review/scripts/lib/render.mjs';
import { validateDebate, validateFinal } from '../skills/code-review/scripts/lib/validate.mjs';

test('diffLineMap handles CRLF diffs and anchor validates exact, snapped, gap, and unanchorable lines', () => {
  const crlfDiff = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -10,4 +10,5 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' const d = 5;',
  ].join('\r\n');

  const map = diffLineMap(crlfDiff);
  assert.ok(map.has('src/app.mjs'));

  const exact = anchor(map, {
    file: 'src/app.mjs',
    line_start: 11,
    line_end: 12,
    suggested_patch: 'const b = 4;\nconst c = 5;',
  });
  assert.deepEqual(exact, {
    path: 'src/app.mjs',
    line: 12,
    start_line: 11,
    snapped: false,
    canSuggest: true,
  });

  // Slightly outside hunk -> snaps and disables suggestion block
  const snapped = anchor(map, {
    file: 'src/app.mjs',
    line_start: 16,
    line_end: 16,
    suggested_patch: 'const x = 1;',
  });
  assert.equal(snapped.snapped, true);
  assert.equal(snapped.line, 13);
  assert.equal(snapped.canSuggest, false);

  // Far outside or unedited file -> returns null (demotes to summary)
  assert.equal(anchor(map, { file: 'src/app.mjs', line_start: 200, line_end: 200 }), null);
  assert.equal(anchor(map, { file: 'src/other.mjs', line_start: 1, line_end: 1 }), null);
});

test('renderInline, renderGithubBody, and renderLocalReport emit alerts, suggestions, meta marker, and file URLs', () => {
  const f1 = {
    id: 'M1',
    status: 'agreed',
    severity: 'blocking',
    axis: 'security',
    file: 'src/auth.mjs',
    line_start: 10,
    line_end: 10,
    claim: 'Missing token check',
    evidence: 'auth.mjs:10 allows unauthenticated POST.',
    recommendation: 'Require session token.',
    verification: 'traced-in-code',
    suggested_patch: 'if (!req.session) return res.status(401).end();',
    debate_note: 'Confirmed by second pass.',
  };
  const f2 = {
    id: 'M2',
    status: 'agreed',
    severity: 'non-blocking',
    axis: 'correctness',
    file: 'src/outside.mjs',
    line_start: 99,
    line_end: 99,
    claim: 'Caller passes stale arg',
    evidence: 'outside.mjs:99 calls old signature.',
    recommendation: 'Update caller.',
    verification: 'traced-in-code',
  };

  const inline = renderInline(f1, { path: 'src/auth.mjs', line: 10, snapped: false, canSuggest: true });
  assert.match(inline, /^<!-- code-review:M1 status=agreed severity=blocking level=P0 -->/);
  assert.match(inline, /> \[!CAUTION\]/);
  assert.match(inline, /```suggestion\nif \(!req\.session\)/);

  const summary = renderGithubBody({
    mode: 'deep',
    head: 'deadbeef123456',
    base: 'main',
    finalDoc: { summary: 'One P0 blocker.' },
    posted: [f1],
    demoted: [f2],
  });
  assert.match(summary, /<!-- code-review:meta \{"last_sha":"deadbeef123456","schema":"v2"\} -->/);
  assert.match(summary, /### Findings outside diff \/ unanchorable inline/);
  assert.match(summary, /`src\/outside\.mjs:99`/);

  const localMd = renderLocalReport({
    context: {
      mode: 'deep',
      targetDesc: 'Local working tree',
      head: 'deadbeef123456',
      repoRoot: 'd:\\my repo\\proj',
      triage: { stats: { codeFileCount: 2, totalChangedLines: 15 }, riskTriggers: ['sensitive-path:src/auth.mjs'], omittedNoise: [] },
    },
    finalDoc: { summary: 'One P0 blocker.' },
    activeFindings: [f1],
  });
  assert.match(localMd, /\[src\/auth\.mjs:10\]\(file:\/\/\/d:\/my%20repo\/proj\/src\/auth\.mjs#L10\)/);
});

test('validateDebate downgrades bare refutations and validateFinal forbids contested D* findings', () => {
  const merged = {
    findings: [{ id: 'M1', file: 'a.mjs', line_start: 1, line_end: 1, severity: 'blocking', axis: 'correctness', claim: 'c', evidence: 'e' }],
  };
  const debate = validateDebate({
    schema: 'code-review.debate.v2',
    head: 'abc',
    verdicts: [{ id: 'M1', verdict: 'refute', reason: 'seems fine', evidence: '' }],
    new_findings: [],
  }, merged);
  assert.equal(debate.verdicts[0].verdict, 'downgrade');

  assert.throws(() => validateFinal({
    schema: 'code-review.final.v2',
    head: 'abc',
    summary: 'x',
    findings: [{
      id: 'D1',
      status: 'contested',
      severity: 'blocking',
      axis: 'correctness',
      file: 'a.mjs',
      line_start: 2,
      line_end: 2,
      claim: 'c',
      evidence: 'e',
    }],
  }), /cannot be contested/);
});
