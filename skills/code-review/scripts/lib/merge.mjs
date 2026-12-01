// Cross-lens finding clustering and deduplication.
// Collapses overlapping findings from parallel lenses (correctness, security, spec-tests)
// into canonical M1, M2, ... items before the adversarial debate pass.

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'does',
  'not', 'are', 'was', 'were', 'has', 'have', 'will', 'can', 'line', 'code',
]);

function normalizeFile(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function tokenize(text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter(t => t.length >= 3 && !STOP_WORDS.has(t)),
  );
}

function jaccard(aSet, bSet) {
  if (aSet.size === 0 || bSet.size === 0) return 0;
  let inter = 0;
  for (const item of aSet) {
    if (bSet.has(item)) inter += 1;
  }
  const union = aSet.size + bSet.size - inter;
  return union === 0 ? 0 : inter / union;
}

function linesCloseOrOverlap(a, b, tolerance = 5) {
  const aStart = Number(a.line_start) || 1;
  const aEnd = Number(a.line_end) || aStart;
  const bStart = Number(b.line_start) || 1;
  const bEnd = Number(b.line_end) || bStart;
  return aStart <= bEnd + tolerance && bStart <= aEnd + tolerance;
}

function shouldMerge(a, b) {
  if (normalizeFile(a.file) !== normalizeFile(b.file)) return false;
  if (!linesCloseOrOverlap(a, b)) return false;

  const exactLineMatch = a.line_start === b.line_start && a.line_end === b.line_end;
  const sim = jaccard(
    tokenize(`${a.claim} ${a.evidence}`),
    tokenize(`${b.claim} ${b.evidence}`),
  );

  if (exactLineMatch && a.axis === b.axis) return true;
  if (exactLineMatch && sim >= 0.2) return true;
  return sim >= 0.35;
}

const VERIFICATION_RANK = {
  'verified-by-test': 3,
  'traced-in-code': 2,
  inferred: 1,
};

function mergePair(canonical, incoming) {
  const raisedBy = new Set([...(canonical.raised_by || []), ...(incoming.raised_by || [])]);
  const severity = canonical.severity === 'blocking' || incoming.severity === 'blocking'
    ? 'blocking'
    : 'non-blocking';
  const confidence = Math.max(Number(canonical.confidence) || 0, Number(incoming.confidence) || 0);

  const cRank = VERIFICATION_RANK[canonical.verification] || 0;
  const iRank = VERIFICATION_RANK[incoming.verification] || 0;
  const verification = iRank > cRank ? incoming.verification : canonical.verification;

  // Prefer security axis when both security and another lens flagged the same defect
  const axis = canonical.axis === 'security' || incoming.axis === 'security'
    ? 'security'
    : canonical.axis;

  const evidence = incoming.evidence && incoming.evidence.length > (canonical.evidence || '').length
    ? incoming.evidence
    : canonical.evidence;

  return {
    ...canonical,
    axis,
    severity,
    confidence,
    verification,
    line_start: Math.min(canonical.line_start, incoming.line_start),
    line_end: Math.max(canonical.line_end, incoming.line_end),
    evidence,
    suggested_patch: canonical.suggested_patch || incoming.suggested_patch,
    raised_by: [...raisedBy],
    merged_from_count: (canonical.merged_from_count || 1) + 1,
  };
}

/**
 * Merge validated lens documents into one deduplicated candidate list (`M1`, `M2`, ...).
 */
export function mergeLensDocuments(lensDocs, { minConfidence = 0.5 } = {}) {
  const raw = [];
  let head = '';

  for (const doc of lensDocs) {
    if (!doc) continue;
    if (!head && doc.head) head = doc.head;
    const lensName = doc.lens || 'unknown';
    for (const f of doc.findings || []) {
      const conf = f.confidence ?? 1;
      if (conf < minConfidence) continue;
      raw.push({
        ...f,
        file: normalizeFile(f.file),
        raised_by: [lensName],
        merged_from_count: 1,
      });
    }
  }

  const clusters = [];
  for (const item of raw) {
    const matchIdx = clusters.findIndex(existing => shouldMerge(existing, item));
    if (matchIdx === -1) {
      clusters.push(item);
    } else {
      clusters[matchIdx] = mergePair(clusters[matchIdx], item);
    }
  }

  // Sort deterministically: blocking first, then file, then line_start.
  clusters.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'blocking' ? -1 : 1;
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    return a.line_start - b.line_start;
  });

  const findings = clusters.map((item, idx) => ({
    ...item,
    id: `M${idx + 1}`,
  }));

  return {
    schema: 'code-review.merged.v2',
    head,
    rawCount: raw.length,
    mergedCount: findings.length,
    deduplicatedCount: raw.length - findings.length,
    findings,
  };
}
