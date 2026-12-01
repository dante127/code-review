import test from 'node:test';
import assert from 'node:assert/strict';

import { triageTarget, isNoisePath, summarizeDiffFiles } from '../skills/code-review/scripts/lib/triage.mjs';
import { mergeLensDocuments } from '../skills/code-review/scripts/lib/merge.mjs';

test('triageTarget filters lockfiles, minified assets, and build artifacts and selects fast path for small safe diffs', () => {
  const diff = [
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,2 +1,200 @@',
    ...Array.from({ length: 150 }, (_, i) => `+  "line${i}": ${i},`),
    'diff --git a/dist/bundle.min.js b/dist/bundle.min.js',
    '--- a/dist/bundle.min.js',
    '+++ b/dist/bundle.min.js',
    '@@ -1 +1 @@',
    '+var x=1;',
    'diff --git a/src/math.mjs b/src/math.mjs',
    '--- a/src/math.mjs',
    '+++ b/src/math.mjs',
    '@@ -1,2 +1,3 @@',
    ' export function sum(a, b) {',
    '+  if (typeof a !== "number") throw new TypeError("bad");',
    '   return a + b;',
  ].join('\n');

  assert.equal(isNoisePath('package-lock.json'), 'lockfile');
  assert.equal(isNoisePath('dist/bundle.min.js'), 'generated-dir');

  const files = summarizeDiffFiles(diff);
  assert.equal(files.length, 3);

  const result = triageTarget({ diffText: diff });
  assert.equal(result.mode, 'fast');
  assert.equal(result.codeFiles.length, 1);
  assert.equal(result.codeFiles[0].path, 'src/math.mjs');
  assert.equal(result.omittedNoise.length, 2);
});

test('triageTarget escalates to deep path on security-sensitive paths or multi-file / large diffs', () => {
  const secResult = triageTarget({
    fileStats: [{ path: 'src/auth/verifyToken.mjs', added: 8, deleted: 2, binary: false }],
  });
  assert.equal(secResult.mode, 'deep');
  assert.ok(secResult.riskTriggers.some(t => t.startsWith('sensitive-path:')));

  const multiResult = triageTarget({
    fileStats: [
      { path: 'a.mjs', added: 5, deleted: 1 },
      { path: 'b.mjs', added: 5, deleted: 1 },
      { path: 'c.mjs', added: 5, deleted: 1 },
      { path: 'd.mjs', added: 5, deleted: 1 },
    ],
  });
  assert.equal(multiResult.mode, 'deep');
  assert.ok(multiResult.riskTriggers.some(t => t.startsWith('multi-file(')));

  const override = triageTarget({
    fileStats: [{ path: 'src/auth/verifyToken.mjs', added: 8, deleted: 2 }],
    modeOverride: 'fast',
  });
  assert.equal(override.mode, 'fast');
});

test('mergeLensDocuments deduplicates overlapping findings across lenses and drops low confidence', () => {
  const correctnessDoc = {
    schema: 'code-review.findings.v2',
    head: 'abc1234',
    lens: 'correctness',
    verdict: 'needs-attention',
    summary: 'found issue',
    findings: [
      {
        id: 'F1',
        file: 'src/auth/session.mjs',
        line_start: 42,
        line_end: 44,
        severity: 'non-blocking',
        axis: 'correctness',
        claim: 'Cookie options omit httpOnly flag allowing client script access',
        evidence: 'session.mjs:42 res.cookie("sid", token, { secure: true }) omits httpOnly.',
        recommendation: 'Add httpOnly: true',
        verification: 'traced-in-code',
        confidence: 0.75,
      },
      {
        id: 'F2',
        file: 'src/utils.mjs',
        line_start: 10,
        line_end: 10,
        severity: 'non-blocking',
        axis: 'correctness',
        claim: 'Low confidence speculative note',
        evidence: 'Might fail.',
        recommendation: 'Check.',
        verification: 'inferred',
        confidence: 0.3,
      },
    ],
  };

  const securityDoc = {
    schema: 'code-review.findings.v2',
    head: 'abc1234',
    lens: 'security',
    verdict: 'needs-attention',
    summary: 'found security issue',
    findings: [
      {
        id: 'F1',
        file: 'src\\auth\\session.mjs',
        line_start: 42,
        line_end: 45,
        severity: 'blocking',
        axis: 'security',
        claim: 'Session cookie omits httpOnly flag enabling XSS session hijacking',
        evidence: 'src/auth/session.mjs:42-45 sets res.cookie("sid", token, { secure: true }) without httpOnly: true, exposing token to document.cookie.',
        recommendation: 'Set httpOnly: true on res.cookie options',
        verification: 'verified-by-test',
        confidence: 0.95,
        suggested_patch: 'res.cookie("sid", token, { secure: true, httpOnly: true });',
      },
    ],
  };

  const merged = mergeLensDocuments([correctnessDoc, securityDoc], { minConfidence: 0.5 });
  assert.equal(merged.rawCount, 2);
  assert.equal(merged.mergedCount, 1);
  assert.equal(merged.deduplicatedCount, 1);

  const m1 = merged.findings[0];
  assert.equal(m1.id, 'M1');
  assert.equal(m1.severity, 'blocking');
  assert.equal(m1.axis, 'security');
  assert.equal(m1.confidence, 0.95);
  assert.equal(m1.verification, 'verified-by-test');
  assert.deepEqual(m1.raised_by, ['correctness', 'security']);
  assert.ok(m1.suggested_patch);
});
