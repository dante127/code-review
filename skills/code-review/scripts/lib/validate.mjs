// Strict JSON extraction and schema validation for findings.v2, debate.v2, and final.v2.

const AXES = new Set(['correctness', 'security', 'spec', 'standards', 'tests', 'docs']);
const SEVERITIES = new Set(['blocking', 'non-blocking']);
const VERIFICATIONS = new Set(['verified-by-test', 'traced-in-code', 'inferred']);
const VERDICTS = new Set(['confirm', 'refute', 'downgrade']);
const FINAL_STATUSES = new Set(['agreed', 'contested', 'withdrawn']);

/** Extract the last fenced ```json block (or fallback object slice) from model text. */
export function extractJson(raw) {
  const message = String(raw || '').trim();
  if (!message) throw new Error('empty reviewer output');

  // If the file is already raw JSON, parse it directly.
  if (message.startsWith('{')) {
    try { return JSON.parse(message); } catch { /* fall through */ }
  }

  const blocks = [...message.matchAll(/```json\s*([\s\S]*?)```/gi)].map(m => m[1]);
  const candidates = blocks.length > 0
    ? blocks.reverse()
    : [message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1)];

  for (const candidate of candidates) {
    if (!candidate || !candidate.trim()) continue;
    try { return JSON.parse(candidate); } catch { /* try next */ }
  }
  throw new Error('reviewer output contained no parseable JSON block');
}

function assertFindingShape(f, label, { requireAxis = true } = {}) {
  if (!f || typeof f !== 'object') throw new Error(`${label}: finding must be an object`);
  if (!f.id || typeof f.id !== 'string') throw new Error(`${label}: missing finding id`);
  if (!f.file || typeof f.file !== 'string') throw new Error(`${label} (${f.id}): missing file`);
  if (!Number.isInteger(f.line_start) || f.line_start < 1) {
    throw new Error(`${label} (${f.id}): line_start must be a positive integer`);
  }
  if (!Number.isInteger(f.line_end) || f.line_end < f.line_start) {
    throw new Error(`${label} (${f.id}): line_end must be >= line_start`);
  }
  if (!SEVERITIES.has(f.severity)) {
    throw new Error(`${label} (${f.id}): invalid severity "${f.severity}"`);
  }
  if (requireAxis && !AXES.has(f.axis)) {
    throw new Error(`${label} (${f.id}): invalid axis "${f.axis}"`);
  }
  if (!f.claim || typeof f.claim !== 'string') throw new Error(`${label} (${f.id}): missing claim`);
  if (!f.evidence || typeof f.evidence !== 'string') throw new Error(`${label} (${f.id}): missing evidence`);
  if (f.verification && !VERIFICATIONS.has(f.verification)) {
    throw new Error(`${label} (${f.id}): invalid verification "${f.verification}"`);
  }
  if (f.confidence !== undefined && (typeof f.confidence !== 'number' || f.confidence < 0 || f.confidence > 1)) {
    throw new Error(`${label} (${f.id}): confidence must be 0..1`);
  }
}

function assertMatchingHead(docHead, expectedHead, label) {
  if (!expectedHead || !docHead) return;
  const actual = String(docHead).trim().toLowerCase();
  const expected = String(expectedHead).trim().toLowerCase();
  if (!actual || !expected) return;
  if (actual === expected) return;

  const isSha = (s) => /^[0-9a-f]{7,40}$/.test(s);
  if (isSha(actual) && isSha(expected) && (actual.startsWith(expected) || expected.startsWith(actual))) {
    return;
  }
  throw new Error(`${label}: head SHA mismatch (expected ${expectedHead}, got ${docHead})`);
}

export function validateFindings(doc, { minConfidence = 0.5, expectedHead } = {}) {
  if (!doc || doc.schema !== 'code-review.findings.v2') {
    throw new Error(`expected schema code-review.findings.v2, got ${doc?.schema}`);
  }
  assertMatchingHead(doc.head, expectedHead, 'findings.v2');
  if (!Array.isArray(doc.findings)) throw new Error('findings.v2: findings must be an array');

  const seen = new Set();
  const kept = [];
  for (const f of doc.findings) {
    assertFindingShape(f, 'findings.v2');
    if (seen.has(f.id)) throw new Error(`findings.v2: duplicate finding id ${f.id}`);
    seen.add(f.id);
    if ((f.confidence ?? 1) >= minConfidence) {
      kept.push({
        ...f,
        file: f.file.replace(/\\/g, '/').replace(/^\.\//, ''),
        verification: f.verification || 'traced-in-code',
        confidence: f.confidence ?? 0.8,
      });
    }
  }
  return { ...doc, findings: kept };
}

export function validateDebate(doc, mergedDoc, { minConfidence = 0.5, expectedHead } = {}) {
  if (!doc || doc.schema !== 'code-review.debate.v2') {
    throw new Error(`expected schema code-review.debate.v2, got ${doc?.schema}`);
  }
  assertMatchingHead(doc.head, expectedHead, 'debate.v2');
  if (!Array.isArray(doc.verdicts)) throw new Error('debate.v2: verdicts must be an array');

  const expectedIds = new Set((mergedDoc?.findings || []).map(f => f.id));
  const verdictById = new Map();

  for (const v of doc.verdicts) {
    if (!v || typeof v !== 'object' || !v.id) throw new Error('debate.v2: verdict missing id');
    if (!VERDICTS.has(v.verdict)) throw new Error(`debate.v2 (${v.id}): invalid verdict "${v.verdict}"`);
    if (expectedIds.size > 0 && !expectedIds.has(v.id)) {
      throw new Error(`debate.v2: verdict references unknown finding id ${v.id}`);
    }
    if (verdictById.has(v.id)) throw new Error(`debate.v2: duplicate verdict for ${v.id}`);

    // A bare refutation without evidence drops to downgrade so unsupported dismissals cannot kill real findings.
    let normalizedVerdict = v.verdict;
    let reason = String(v.reason || '').trim();
    if (normalizedVerdict === 'refute' && !String(v.evidence || '').trim()) {
      normalizedVerdict = 'downgrade';
      reason = reason ? `${reason} (no code evidence; treated as downgrade)` : 'refute lacked evidence; treated as downgrade';
    }
    verdictById.set(v.id, { ...v, verdict: normalizedVerdict, reason });
  }

  for (const id of expectedIds) {
    if (!verdictById.has(id)) {
      verdictById.set(id, { id, verdict: 'confirm', reason: 'no objection', evidence: '' });
    }
  }

  const newFindings = [];
  const seenNew = new Set();
  for (const f of doc.new_findings || []) {
    assertFindingShape(f, 'debate.v2 new_findings');
    if (!/^D\d+$/.test(f.id)) throw new Error(`debate.v2: new_finding id "${f.id}" must match D<n>`);
    if (seenNew.has(f.id)) throw new Error(`debate.v2: duplicate new_finding id ${f.id}`);
    seenNew.add(f.id);
    if ((f.confidence ?? 1) >= minConfidence) {
      newFindings.push({
        ...f,
        file: f.file.replace(/\\/g, '/').replace(/^\.\//, ''),
        verification: f.verification || 'traced-in-code',
        confidence: f.confidence ?? 0.8,
      });
    }
  }

  return {
    ...doc,
    verdicts: [...verdictById.values()],
    duplicate_groups: Array.isArray(doc.duplicate_groups) ? doc.duplicate_groups : [],
    new_findings: newFindings,
  };
}

export function validateFinal(doc, mergedDoc = null, debateDoc = null, { expectedHead } = {}) {
  if (!doc || doc.schema !== 'code-review.final.v2') {
    throw new Error(`expected schema code-review.final.v2, got ${doc?.schema}`);
  }
  assertMatchingHead(doc.head, expectedHead, 'final.v2');
  if (!Array.isArray(doc.findings)) throw new Error('final.v2: findings must be an array');

  const axisLookup = new Map();
  const verLookup = new Map();
  const patchLookup = new Map();
  for (const f of [...(mergedDoc?.findings || []), ...(debateDoc?.new_findings || [])]) {
    axisLookup.set(f.id, f.axis);
    verLookup.set(f.id, f.verification);
    if (f.suggested_patch) patchLookup.set(f.id, f.suggested_patch);
  }

  const seen = new Set();
  const findings = [];
  for (const f of doc.findings) {
    if (!FINAL_STATUSES.has(f.status)) {
      throw new Error(`final.v2 (${f.id}): invalid status "${f.status}"`);
    }
    if (/^D\d+$/.test(f.id) && f.status === 'contested') {
      throw new Error(`final.v2 (${f.id}): D* gap-sweep findings cannot be contested (use agreed or withdrawn)`);
    }
    const enriched = {
      ...f,
      axis: f.axis || axisLookup.get(f.id) || 'correctness',
      verification: f.verification || verLookup.get(f.id) || 'traced-in-code',
      suggested_patch: f.suggested_patch || patchLookup.get(f.id),
      file: String(f.file || '').replace(/\\/g, '/').replace(/^\.\//, ''),
    };
    assertFindingShape(enriched, 'final.v2');
    if (seen.has(enriched.id)) throw new Error(`final.v2: duplicate id ${enriched.id}`);
    seen.add(enriched.id);
    findings.push(enriched);
  }

  return { ...doc, findings };
}

/** Synthesize a validated final.v2 document directly from Fast Path findings.v2 output. */
export function finalizeFastPath(fastDoc, head) {
  const validated = validateFindings(fastDoc, { minConfidence: 0, expectedHead: head });
  return validateFinal({
    schema: 'code-review.final.v2',
    head: head || validated.head || '',
    mode: 'fast',
    summary: validated.summary || (validated.findings.length === 0 ? 'No material defects found on fast path.' : 'Fast-path review completed.'),
    findings: validated.findings.map(f => ({
      ...f,
      status: 'agreed',
      debate_note: 'Fast-path single-pass review.',
    })),
  }, null, null, { expectedHead: head });
}
