// Unified diff parser, line anchoring, and GitHub suggestion range validation.
// Pre-validates every inline comment anchor so unanchorable findings gracefully demote to summary.

export function normalizeLineEndings(s) {
  return String(s || '').replace(/\r\n/g, '\n');
}

/**
 * Parse a unified diff into Map<repoRelPath, Map<newLine, oldLine|null>>.
 * Only lines present in diff hunks (added `+` and context ` `) are valid inline targets on GitHub.
 */
export function diffLineMap(diffText) {
  const map = new Map();
  let file = null;
  let newLine = 0;
  let oldLine = 0;
  let remainOld = 0;
  let remainNew = 0;

  const inHunk = () => remainOld > 0 || remainNew > 0;

  for (const line of normalizeLineEndings(diffText).split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = null;
      remainOld = 0;
      remainNew = 0;
      continue;
    }

    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      remainOld = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLine = Number(hunk[3]);
      remainNew = hunk[4] === undefined ? 1 : Number(hunk[4]);
      continue;
    }

    if (!inHunk()) {
      if (line.startsWith('--- ')) continue;
      if (line.startsWith('+++ ')) {
        const name = line.slice(4).replace(/^b\//, '').replace(/\\/g, '/');
        file = name === '/dev/null' ? null : name;
        if (file && !map.has(file)) map.set(file, new Map());
        continue;
      }
      continue;
    }

    if (line.startsWith('\\')) continue; // "\ No newline at end of file"

    if (line.startsWith('-')) {
      remainOld = Math.max(0, remainOld - 1);
      oldLine += 1;
      continue;
    }

    if (!file) {
      if (line.startsWith('+')) remainNew = Math.max(0, remainNew - 1);
      continue;
    }

    const lines = map.get(file);
    if (line.startsWith('+')) {
      lines.set(newLine, null);
      newLine += 1;
      remainNew = Math.max(0, remainNew - 1);
      continue;
    }

    if (line.startsWith(' ') || line === '') {
      // Only treat empty line as context if hunk still expects new/old lines
      if (remainOld === 0 && remainNew === 0) continue;
      lines.set(newLine, oldLine > 0 ? oldLine : null);
      newLine += 1;
      oldLine += 1;
      remainOld = Math.max(0, remainOld - 1);
      remainNew = Math.max(0, remainNew - 1);
    }
  }

  return map;
}

/**
 * Compute a safe inline anchor for a finding against `diffLineMap`.
 * Returns `{ path, line, start_line?, snapped, canSuggest }` or `null` if the file/lines cannot
 * be anchored inline (caller demotes to summary body to prevent GitHub 422).
 */
export function anchor(map, finding, { maxSnapDistance = 25 } = {}) {
  const normFile = String(finding.file || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const lines = map.get(normFile);
  if (!lines || lines.size === 0) return null;

  const numbers = [...lines.keys()];
  const wantedStart = Number(finding.line_start) || 1;
  const wantedEnd = Number(finding.line_end) || wantedStart;

  const nearest = (n) => numbers.reduce((best, x) => (Math.abs(x - n) < Math.abs(best - n) ? x : best));
  const end = lines.has(wantedEnd) ? wantedEnd : nearest(wantedEnd);
  const snapped = end !== wantedEnd;

  // If the nearest hunk is far away, demote to summary instead of anchoring misleadingly far away.
  if (snapped && Math.abs(end - wantedEnd) > maxSnapDistance) {
    return null;
  }

  let start = !snapped && lines.has(wantedStart) ? wantedStart : undefined;
  if (start !== undefined && start >= end) start = undefined;

  // Multi-line GitHub review comments require every intermediate line to be inside the same diff hunk.
  if (start !== undefined) {
    for (let ln = start; ln <= end; ln++) {
      if (!lines.has(ln)) {
        start = undefined;
        break;
      }
    }
  }

  const exactSpanMatched = !snapped && (wantedStart === wantedEnd || start === wantedStart);
  const patchLines = finding.suggested_patch
    ? normalizeLineEndings(finding.suggested_patch).split('\n').length
    : 0;
  const canSuggest = Boolean(
    finding.suggested_patch &&
    exactSpanMatched &&
    patchLines > 0 &&
    patchLines <= 15 &&
    (end - (start ?? end) + 1) <= 15,
  );

  return {
    path: normFile,
    line: end,
    ...(start !== undefined ? { start_line: start } : {}),
    snapped,
    canSuggest,
  };
}
