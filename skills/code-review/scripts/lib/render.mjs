// Render GitHub PR inline comments (with alerts + suggestion blocks), GitHub summary body
// (with stateless --since-last metadata marker + demoted unanchorables), and Local Markdown reports.
import path from 'node:path';

export function levelOf(finding) {
  if (finding.severity === 'blocking') return finding.axis === 'security' ? 'P0' : 'P1';
  return 'P2';
}

const ALERT_TYPE = { P0: 'CAUTION', P1: 'WARNING', P2: 'NOTE' };

function statusPhrase(f) {
  const ver = f.verification ? `, ${f.verification}` : '';
  if (f.status === 'contested') {
    return `contested${ver}. The second pass disagreed; held with counter-evidence below.`;
  }
  return `agreed${ver}.`;
}

/** Render a single inline GitHub comment. */
export function renderInline(finding, anchorResult) {
  const level = levelOf(finding);
  const quote = (txt) => String(txt || '').split('\n').map(l => `> ${l}`.trimEnd()).join('\n');

  let body = `<!-- code-review:${finding.id} status=${finding.status} severity=${finding.severity} level=${level} -->\n`;
  body += `> [!${ALERT_TYPE[level]}]\n`;
  body += `${quote(`**${level}, ${statusPhrase(finding)}** ${finding.claim}`)}\n\n`;
  if (finding.evidence) body += `${finding.evidence}\n\n`;
  if (finding.recommendation) body += `Suggested: ${finding.recommendation}\n\n`;
  if (anchorResult?.canSuggest && finding.suggested_patch) {
    body += `\`\`\`suggestion\n${finding.suggested_patch}\n\`\`\`\n\n`;
  }
  if (anchorResult?.snapped) {
    body += `_(anchored to nearest diff line; finding named ${finding.line_start}-${finding.line_end})_\n\n`;
  }
  if (finding.debate_note) body += `_${finding.debate_note}_\n`;
  return body.trimEnd() + '\n';
}

/**
 * Render the GitHub PR review summary body.
 * Always embeds `<!-- code-review:meta {"last_sha":"...","schema":"v2"} -->` for stateless --since-last.
 */
export function renderGithubBody({ mode, head, base, finalDoc, posted, demoted }) {
  const counts = { P0: 0, P1: 0, P2: 0 };
  let contested = 0;
  for (const f of [...posted, ...demoted]) {
    counts[levelOf(f)] += 1;
    if (f.status === 'contested') contested += 1;
  }
  const agreed = posted.length + demoted.length - contested;
  const metaJson = JSON.stringify({ last_sha: head, schema: 'v2' });

  let body = `<!-- code-review head=${head} mode=${mode} agreed=${agreed} contested=${contested} p0=${counts.P0} p1=${counts.P1} p2=${counts.P2} -->\n`;
  body += `<!-- code-review:meta ${metaJson} -->\n`;
  body += `| Level | Count |\n| --- | ---: |\n`;
  body += `| P0 | ${counts.P0} |\n| P1 | ${counts.P1} |\n| P2 | ${counts.P2} |\n| contested | ${contested} |\n\n`;
  body += `**code-review** (\`${mode}\` mode) on \`${String(head).slice(0, 7)}\``;
  if (base) body += ` (against \`${String(base).slice(0, 12)}\`)`;
  body += `.\n\n${finalDoc.summary || ''}\n`;

  if (demoted.length > 0) {
    body += `\n### Findings outside diff / unanchorable inline\n`;
    for (const f of demoted) {
      const range = f.line_end && f.line_end !== f.line_start ? `${f.line_start}-${f.line_end}` : `${f.line_start}`;
      body += `\n- **${levelOf(f)} (${f.status}, ${f.verification || 'traced-in-code'}).** \`${f.file}:${range}\` — ${f.claim}`;
      if (f.evidence) body += ` ${f.evidence}`;
      if (f.recommendation) body += ` *(Suggested: ${f.recommendation})*`;
      if (f.debate_note) body += ` _(${f.debate_note})_`;
    }
    body += '\n';
  }

  return body;
}

function toFileUrl(repoRoot, relFile, lineStart, lineEnd) {
  const abs = path.resolve(repoRoot, ...String(relFile).split('/'));
  const normalized = abs.replace(/\\/g, '/');
  const prefix = normalized.startsWith('/') ? 'file://' : 'file:///';
  const anchor = lineEnd && lineEnd !== lineStart ? `#L${lineStart}-L${lineEnd}` : `#L${lineStart}`;
  return `${prefix}${encodeURI(normalized)}${anchor}`;
}

/** Render a local Markdown report with clickable `file:///` links. */
export function renderLocalReport({ context, finalDoc, activeFindings }) {
  const counts = { P0: 0, P1: 0, P2: 0 };
  let contested = 0;
  for (const f of activeFindings) {
    counts[levelOf(f)] += 1;
    if (f.status === 'contested') contested += 1;
  }

  const triage = context.triage || {};
  const triggers = triage.riskTriggers?.length ? triage.riskTriggers.join(', ') : 'low-risk change';
  const repoRoot = context.repoRoot || process.cwd();

  let md = `# Local Code Review (\`${context.mode}\` mode)\n\n`;
  md += `- **Target:** ${context.targetDesc || context.targetKind}\n`;
  md += `- **Head / Snapshot:** \`${String(context.head || '').slice(0, 12)}\`\n`;
  md += `- **Triage:** \`${context.mode}\` (${triage.stats?.codeFileCount ?? 0} code files, ${triage.stats?.totalChangedLines ?? 0} changed lines; triggers: ${triggers})\n`;
  if (triage.omittedNoise?.length) {
    md += `- **Omitted noise files:** ${triage.omittedNoise.length} (${triage.omittedNoise.map(n => n.path).slice(0, 5).join(', ')}${triage.omittedNoise.length > 5 ? ', ...' : ''})\n`;
  }
  md += `- **Counts:** P0: ${counts.P0} | P1: ${counts.P1} | P2: ${counts.P2} (Contested: ${contested})\n\n`;
  md += `## Summary\n\n${finalDoc.summary || 'No summary provided.'}\n\n`;

  if (activeFindings.length === 0) {
    md += `## Findings\n\nNo material findings.\n`;
    return md;
  }

  const order = { P0: 0, P1: 1, P2: 2 };
  const sorted = [...activeFindings].sort((a, b) => order[levelOf(a)] - order[levelOf(b)]);

  md += `## Findings\n\n`;
  for (const f of sorted) {
    const level = levelOf(f);
    const range = f.line_end && f.line_end !== f.line_start ? `${f.line_start}-${f.line_end}` : `${f.line_start}`;
    const url = toFileUrl(repoRoot, f.file, f.line_start, f.line_end);
    md += `### [${level}] ${f.claim} (\`${f.status}\`, \`${f.verification || 'traced-in-code'}\`)\n`;
    md += `- **Location:** [${f.file}:${range}](${url})\n`;
    md += `- **Axis:** \`${f.axis}\`\n`;
    md += `- **Evidence:** ${f.evidence}\n`;
    if (f.recommendation) md += `- **Recommendation:** ${f.recommendation}\n`;
    if (f.suggested_patch) {
      md += `- **Suggested Patch:**\n\`\`\`\n${f.suggested_patch}\n\`\`\`\n`;
    }
    if (f.debate_note) md += `- **Review Note:** ${f.debate_note}\n`;
    md += `\n`;
  }

  return md;
}
