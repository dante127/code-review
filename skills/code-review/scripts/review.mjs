#!/usr/bin/env node
// code-review · review.mjs (Phase 2)
//
// Subcommands:
//   prepare          Create sanitized snapshot/worktree, triage Fast vs Deep, write prompts + context.json
//   run              End-to-end automated review via optional delegate-skills CLI relays
//   merge            Validate lens outputs, deduplicate cross-lens findings, render debate-verifier prompt
//   prepare-arbiter  Validate debate.json, render final-arbiter prompt
//   finalize         Synthesize final.json from Fast Path (--fast) or empty merged set (--empty)
//   validate         Validate final.json against merged + debate documents
//   render           Pre-validate diff anchors, demote unanchorables, render report.md / rendered.json
//   post             Post rendered GitHub PR review (with resilient 422 demotion fallback)
//   cleanup          Remove temporary snapshot/worktree directory

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { text, log } from './lib/shell.mjs';
import { presentAgentConfig } from './lib/agent-config.mjs';
import { prepareLocalTarget } from './lib/local.mjs';
import { triageTarget, findStandards, runChecks } from './lib/triage.mjs';
import { diffLineMap, anchor } from './lib/diff.mjs';
import { mergeLensDocuments } from './lib/merge.mjs';
import { resolveRelayRole, dispatchRelay } from './lib/dispatch.mjs';
import {
  parseGithubTarget,
  fetchPRContext,
  fetchLinkedSpecs,
  findOrCloneRepo,
  makePrWorktree,
  prepareNonPrGithubTarget,
  resolveIncrementalBase,
  postGithubReview,
} from './lib/github.mjs';
import {
  extractJson,
  validateFindings,
  validateDebate,
  validateFinal,
  finalizeFastPath,
} from './lib/validate.mjs';
import { renderInline, renderGithubBody, renderLocalReport } from './lib/render.mjs';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const HELP = `code-review · review.mjs

Usage:
  node review.mjs prepare --local [--working-tree|--staged|--base <ref>|--commit <sha>|--range <a..b>|--files <paths...>] [options]
  node review.mjs prepare <github-url | pr-number> [--dry-run] [--since-last] [options]
  node review.mjs run <target-and-flags> [--main <relay>] [--debate <relay>] [--post]
  node review.mjs merge --out-dir <dir> <lens1.json> [lens2.json ...]
  node review.mjs prepare-arbiter --out-dir <dir> --debate <debate.json>
  node review.mjs finalize --out-dir <dir> (--fast <fast.json> | --empty)
  node review.mjs validate --out-dir <dir> --final <final.json>
  node review.mjs render --out-dir <dir>
  node review.mjs post --out-dir <dir>
  node review.mjs cleanup --out-dir <dir>

Target & Prepare Options:
  --local                   Review local code (auto-detects dirty working tree vs base diff)
  --working-tree            Snapshot dirty working tree (staged + unstaged + untracked) vs HEAD
  --staged                  Snapshot staged index changes only vs HEAD
  --base <ref>              Base git ref for diff
  --commit <sha>            Review a single local commit
  --range <a..b>            Review a local commit range
  --files <paths...>        Direct file/directory audit (works without git diff/commits)
  --mode fast|deep          Override dynamic triage decision
  --since-last              GitHub PR incremental mode (reads code-review:meta marker)
  --spec <path|->           Spec text file or '-' for stdin
  --run-checks              Run local repo checks (blocked on remote GitHub targets unless --allow-untrusted-exec)
  --allow-untrusted-exec    Explicitly permit --run-checks on remote GitHub checkouts
  --min-confidence <0-1>    Drop findings below confidence threshold (default: 0.5)
  --contested post|drop     Handling for contested findings (default: post)
  --dry-run                 GitHub PR read-only preview (no post)
  --force                   Review PR head even if already reviewed
  --keep                    Keep temporary snapshot/worktree directory
  --repo-dir <dir>          Repository / target root directory (default: cwd)
  --out-dir <dir>           Output cache directory

Relay Run Options (optional delegate-skills mode):
  --use-relays              Run review end-to-end through delegate-skills CLI relays
  --main <implementer>      Main reviewer relay (e.g. opencode, claude, codex)
  --debate <implementer>    Adversarial verifier relay (default: review-debate lane or --main)
  --main-lane <name>        Fleet lane for main reviewer (default: review-main)
  --debate-lane <name>      Fleet lane for debate reviewer (default: review-debate)
  --timeout <dur>           Per-relay watchdog timeout (default: 30m)
  --post                    Post review to GitHub PR after rendering (PR targets only)

Exit codes: 0 ok · 1 failure · 2 usage/security error · 3 PR head already reviewed
`;

function fail(code, message) {
  process.stderr.write(`code-review: ${message}\n`);
  process.exit(code);
}

function readSpec(src) {
  let body;
  try {
    body = fs.readFileSync(src === '-' ? 0 : src, 'utf8').trim();
  } catch (err) {
    fail(2, `--spec ${src}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
  }
  if (!body) fail(2, `--spec ${src} is empty`);
  return body.slice(0, 8000);
}

function promptTemplate(name, vars) {
  let body = fs.readFileSync(path.join(SKILL_DIR, 'assets', 'prompts', name), 'utf8');
  for (const [k, v] of Object.entries(vars)) {
    body = body.split(`{{${k}}}`).join(String(v ?? ''));
  }
  return body;
}

function schemaSection(n) {
  const md = fs.readFileSync(path.join(SKILL_DIR, 'references', 'schema.md'), 'utf8');
  const sections = md.split(/^## /m);
  if (!sections[n]) throw new Error(`missing schema section ${n} in references/schema.md`);
  return '## ' + sections[n];
}

function parsePrepareArgs(argv) {
  const opts = {
    minConfidence: 0.5,
    contested: 'post',
    files: [],
    mainLane: 'review-main',
    debateLane: 'review-debate',
    timeout: '30m',
  };
  const positional = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(2, `missing value for ${arg}`);
      return argv[++i];
    };

    if (arg === '--help' || arg === '-h') { process.stdout.write(HELP); process.exit(0); }
    else if (arg === '--local') opts.local = true;
    else if (arg === '--working-tree') { opts.local = true; opts.workingTree = true; }
    else if (arg === '--staged') { opts.local = true; opts.staged = true; }
    else if (arg === '--base') opts.base = next();
    else if (arg === '--commit') { opts.local = true; opts.commit = next(); }
    else if (arg === '--range') { opts.local = true; opts.range = next(); }
    else if (arg === '--files') {
      opts.local = true;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        opts.files.push(argv[++i]);
      }
      if (opts.files.length === 0) fail(2, '--files requires at least one path');
    }
    else if (arg === '--mode') opts.mode = next();
    else if (arg === '--since-last') opts.sinceLast = true;
    else if (arg === '--spec') opts.spec = readSpec(next());
    else if (arg === '--run-checks') opts.runChecks = true;
    else if (arg === '--allow-untrusted-exec') opts.allowUntrustedExec = true;
    else if (arg === '--min-confidence') opts.minConfidence = Number(next());
    else if (arg === '--contested') opts.contested = next();
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--repo-dir') opts.repoDir = next();
    else if (arg === '--out-dir') opts.outDir = next();
    else if (arg === '--use-relays') opts.useRelays = true;
    else if (arg === '--main') { opts.main = next(); opts.useRelays = true; }
    else if (arg === '--debate') { opts.debate = next(); opts.useRelays = true; }
    else if (arg === '--main-lane') opts.mainLane = next();
    else if (arg === '--debate-lane') opts.debateLane = next();
    else if (arg === '--timeout') opts.timeout = next();
    else if (arg === '--post') opts.post = true;
    else if (arg.startsWith('--')) fail(2, `unknown option ${arg}`);
    else positional.push(arg);
  }

  if (opts.mode && !['fast', 'deep'].includes(opts.mode)) fail(2, '--mode must be fast or deep');
  if (!['post', 'drop'].includes(opts.contested)) fail(2, '--contested must be post or drop');
  if (!(opts.minConfidence >= 0 && opts.minConfidence <= 1)) fail(2, '--min-confidence must be 0..1');

  if (!opts.local) {
    if (positional.length !== 1) fail(2, 'expected --local or a GitHub URL / PR number');
    opts.target = positional[0];
    if (opts.runChecks && !opts.allowUntrustedExec) {
      fail(2, '--run-checks is blocked on GitHub PR targets for security unless --allow-untrusted-exec is explicitly set');
    }
    if (opts.post && opts.dryRun) {
      fail(2, '--post and --dry-run do not combine');
    }
  } else {
    if (opts.dryRun) fail(2, '--dry-run does not combine with --local');
    if (opts.post) fail(2, '--post does not combine with --local');
    if (opts.sinceLast) fail(2, '--since-last is only for GitHub PR targets');
    if (positional.length > 0) fail(2, `unexpected positional argument(s) with --local: ${positional.join(' ')}`);
  }

  return opts;
}

function formatFilesSummary(codeFiles) {
  if (!codeFiles.length) return '  (no non-noise code files in scope)';
  return codeFiles.slice(0, 60).map(f => `  - ${f.path} (+${f.added} / -${f.deleted})`).join('\n');
}

function formatCheckResults(results) {
  if (!results || results.length === 0) return 'not run';
  return results.map(r => {
    if (r.skipped) return `${r.name}: skipped (${r.output})`;
    return `${r.name}: ${r.ok ? 'PASS' : `FAIL (${r.status})`}\n${r.output}`;
  }).join('\n---\n');
}

async function prepareReview(opts) {
  const workDir = opts.repoDir ? path.resolve(opts.repoDir) : process.cwd();

  let target = null;
  let pr = null;
  let prep;
  let existingThreads = [];
  let specText = opts.spec;
  let outDir = opts.outDir;

  if (opts.local) {
    prep = prepareLocalTarget(workDir, opts);
    if (prep.targetKind === 'diff' && !prep.diff.trim()) {
      prep.cleanup();
      fail(1, 'empty diff, nothing to review');
    }
    const repoName = path.basename(prep.repoRoot);
    outDir ||= path.join(
      os.homedir(),
      '.cache',
      'code-review',
      'local',
      repoName,
      String(prep.head).slice(0, 12),
    );
  } else {
    const originRes = text('git', ['-C', workDir, 'remote', 'get-url', 'origin'], { allowFail: true });
    target = parseGithubTarget(opts.target, originRes || null);

    if (target.kind === 'pr') {
      const ctx = await fetchPRContext(target);
      pr = ctx.pr;
      existingThreads = ctx.existingComments;

      if (!opts.force && !opts.dryRun && ctx.alreadyReviewed) {
        log(`PR #${target.number} head ${pr.head.slice(0, 7)} already has a code-review; use --force or --since-last`);
        process.exit(3);
      }

      const cloneDir = findOrCloneRepo(target, { repoDir: opts.repoDir });
      const wt = makePrWorktree(cloneDir, pr);
      try {
        let baseSha = pr.baseSha;
        let incremental = false;
        if (opts.sinceLast) {
          const inc = resolveIncrementalBase(cloneDir, pr, ctx.lastMeta);
          baseSha = inc.baseSha;
          incremental = inc.incremental;
        }

        const diffOp = incremental ? '..' : '...';
        const diffRange = `${baseSha}${diffOp}HEAD`;
        const diff = text('git', ['-C', wt.dir, 'diff', diffRange]);
        if (!diff.trim()) {
          wt.cleanup();
          fail(1, 'empty diff, nothing to review');
        }
        const commits = text('git', ['-C', wt.dir, 'log', `${baseSha}..HEAD`, '--oneline'], { allowFail: true });
        wt.sanitize();

        if (!specText) {
          specText = await fetchLinkedSpecs(target, pr, commits, { auth: ctx.auth });
        }

        prep = {
          targetKind: 'diff',
          dir: wt.dir,
          repoRoot: cloneDir,
          baseRef: incremental ? baseSha.slice(0, 12) : pr.baseRef,
          baseSha,
          head: pr.head,
          headRef: pr.headRef,
          diffCmd: `git diff ${diffRange}`,
          diff,
          incremental,
          cleanup: wt.cleanup,
        };
      } catch (err) {
        wt.cleanup();
        throw err;
      }

      outDir ||= path.join(
        os.homedir(),
        '.cache',
        'code-review',
        'github',
        `${target.owner.replace(/\//g, '__')}__${target.repo}`,
        String(target.number),
        pr.head.slice(0, 12),
      );
    } else {
      if (opts.sinceLast) {
        fail(2, '--since-last is only supported on GitHub pull request targets');
      }
      const cloneDir = findOrCloneRepo(target, { repoDir: opts.repoDir });
      prep = prepareNonPrGithubTarget(cloneDir, target);
      if (prep.targetKind === 'diff' && !prep.diff.trim()) {
        prep.cleanup();
        fail(1, 'empty diff, nothing to review');
      }
      outDir ||= path.join(
        os.homedir(),
        '.cache',
        'code-review',
        'github',
        `${target.owner.replace(/\//g, '__')}__${target.repo}`,
        target.kind,
        String(prep.head).slice(0, 12),
      );
    }
  }

  try {
    fs.mkdirSync(path.join(outDir, 'prompts'), { recursive: true });
    if (prep.diff) fs.writeFileSync(path.join(outDir, 'diff.patch'), prep.diff);

    const triage = triageTarget({
      diffText: prep.diff,
      fileStats: prep.fileStats || null,
      targetKind: prep.targetKind,
      modeOverride: opts.mode || null,
    });

    const standards = findStandards(prep.dir);
    let checkResults = [];
    if (opts.runChecks) {
      const checkTarget = opts.local ? prep.repoRoot : prep.dir;
      checkResults = runChecks(checkTarget);
    }

    const remainingAgentCfg = presentAgentConfig(prep.dir);
    if (remainingAgentCfg.length > 0) {
      log(`warning: residual agent config paths in snapshot: ${remainingAgentCfg.join(', ')}`);
    }

    const targetDesc = opts.local
      ? `Local ${prep.targetKind === 'files' ? 'file audit' : `${prep.headRef} -> ${prep.baseRef}`}`
      : (prep.targetDesc || `GitHub PR ${target.owner}/${target.repo}#${target.number} (${pr.headRef} -> ${pr.baseRef})`);

    const commonVars = {
      WORKTREE: prep.dir,
      TARGET_DESC: targetDesc,
      BASE: prep.baseSha,
      HEAD: prep.head,
      DIFF_CMD: prep.diffCmd,
      FILES_SUMMARY: formatFilesSummary(triage.codeFiles),
      OMITTED_FILES: triage.omittedNoise.length
        ? triage.omittedNoise.map(n => `${n.path} (${n.reason})`).join(', ')
        : 'none',
      CHECK_RESULTS: formatCheckResults(checkResults),
      PR_TITLE: pr?.title || prep.title || prep.headRef,
      PR_BODY: (pr?.body || prep.body || '').slice(0, 5000) || '(empty)',
      EXISTING_THREADS: existingThreads.length
        ? JSON.stringify(existingThreads.slice(0, 30))
        : 'none',
      SPEC: specText || 'none found, skip the Spec axis',
      STANDARDS: standards.length ? standards.join(', ') : 'none found, skip the Standards axis',
      SCHEMA_FINDINGS: schemaSection(1),
    };

    const prompts = {};
    if (triage.mode === 'fast') {
      const p = path.join(outDir, 'prompts', 'fast-reviewer.md');
      fs.writeFileSync(p, promptTemplate('fast-reviewer.md', commonVars));
      prompts.fast = p;
    } else {
      for (const [key, tpl] of [
        ['correctness', 'lens-correctness.md'],
        ['security', 'lens-security.md'],
        ['specTests', 'lens-spec-tests.md'],
      ]) {
        const p = path.join(outDir, 'prompts', tpl);
        fs.writeFileSync(p, promptTemplate(tpl, commonVars));
        prompts[key] = p;
      }
    }

    const context = {
      schema: 'code-review.context.v2',
      createdAt: new Date().toISOString(),
      isLocal: Boolean(opts.local),
      dryRun: Boolean(opts.dryRun),
      target,
      pr,
      targetKind: prep.targetKind,
      targetDesc,
      repoRoot: prep.repoRoot,
      worktree: prep.dir,
      baseRef: prep.baseRef,
      baseSha: prep.baseSha,
      head: prep.head,
      headRef: prep.headRef,
      diffCmd: prep.diffCmd,
      mode: triage.mode,
      minConfidence: opts.minConfidence,
      contested: opts.contested,
      triage,
      standards,
      checkResults,
      prompts,
      keepSnapshot: Boolean(opts.keep),
    };

    fs.writeFileSync(path.join(outDir, 'context.json'), JSON.stringify(context, null, 2));
    const runLog = {
      schema: 'code-review.run.v2',
      startedAt: context.createdAt,
      outDir,
      context,
      stages: {},
    };
    fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(runLog, null, 2));

    return {
      outDir,
      context,
      summary: {
        outDir,
        mode: triage.mode,
        worktree: prep.dir,
        prompts,
        stats: triage.stats,
        riskTriggers: triage.riskTriggers,
      },
    };
  } catch (err) {
    prep.cleanup();
    throw err;
  }
}

async function cmdPrepare(argv) {
  const opts = parsePrepareArgs(argv);
  const { summary } = await prepareReview(opts);
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
}

function readOutDirContext(outDir) {
  const ctxPath = path.join(outDir, 'context.json');
  if (!fs.existsSync(ctxPath)) fail(2, `context.json not found in ${outDir}`);
  return JSON.parse(fs.readFileSync(ctxPath, 'utf8'));
}

function updateRunLog(outDir, updater) {
  const runPath = path.join(outDir, 'run.json');
  const current = fs.existsSync(runPath) ? JSON.parse(fs.readFileSync(runPath, 'utf8')) : { schema: 'code-review.run.v2', stages: {} };
  updater(current);
  fs.writeFileSync(runPath, JSON.stringify(current, null, 2));
}

function parseFlaggedOutDir(argv) {
  let outDir = null;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out-dir') {
      if (i + 1 >= argv.length) fail(2, 'missing value for --out-dir');
      outDir = path.resolve(argv[++i]);
    } else {
      rest.push(argv[i]);
    }
  }
  if (!outDir) fail(2, '--out-dir is required');
  return { outDir, rest };
}

function mergeStep(outDir, lensFiles) {
  const context = readOutDirContext(outDir);
  const lensDocs = lensFiles.map(file => {
    const raw = fs.readFileSync(file, 'utf8');
    return validateFindings(extractJson(raw), {
      minConfidence: context.minConfidence ?? 0.5,
      expectedHead: context.head,
    });
  });

  const merged = mergeLensDocuments(lensDocs, { minConfidence: context.minConfidence ?? 0.5 });
  if (!merged.head) merged.head = context.head;

  const mergedPath = path.join(outDir, 'merged.json');
  fs.writeFileSync(mergedPath, JSON.stringify(merged, null, 2));

  const verifierPromptPath = path.join(outDir, 'prompts', 'debate-verifier.md');
  fs.writeFileSync(verifierPromptPath, promptTemplate('debate-verifier.md', {
    WORKTREE: context.worktree,
    BASE: context.baseSha,
    HEAD: context.head,
    DIFF_CMD: context.diffCmd,
    CHECK_RESULTS: formatCheckResults(context.checkResults),
    FINDINGS_JSON: JSON.stringify(merged, null, 2),
    SCHEMA_DEBATE: schemaSection(2),
  }));

  updateRunLog(outDir, r => {
    r.stages.lenses = lensDocs;
    r.stages.merged = merged;
  });

  return {
    mergedPath,
    verifierPromptPath,
    rawCount: merged.rawCount,
    mergedCount: merged.mergedCount,
    deduplicatedCount: merged.deduplicatedCount,
  };
}

function cmdMerge(argv) {
  const { outDir, rest } = parseFlaggedOutDir(argv);
  if (rest.length === 0) fail(2, 'merge requires at least one lens JSON/output file');
  process.stdout.write(JSON.stringify(mergeStep(outDir, rest), null, 2) + '\n');
}

function prepareArbiterStep(outDir, debateFile) {
  const context = readOutDirContext(outDir);
  const merged = JSON.parse(fs.readFileSync(path.join(outDir, 'merged.json'), 'utf8'));
  const debate = validateDebate(extractJson(fs.readFileSync(debateFile, 'utf8')), merged, {
    minConfidence: context.minConfidence ?? 0.5,
    expectedHead: context.head,
  });

  const debatePath = path.join(outDir, 'debate.validated.json');
  fs.writeFileSync(debatePath, JSON.stringify(debate, null, 2));

  const arbiterPromptPath = path.join(outDir, 'prompts', 'final-arbiter.md');
  fs.writeFileSync(arbiterPromptPath, promptTemplate('final-arbiter.md', {
    WORKTREE: context.worktree,
    BASE: context.baseSha,
    HEAD: context.head,
    FINDINGS_JSON: JSON.stringify(merged, null, 2),
    DEBATE_JSON: JSON.stringify(debate, null, 2),
    SCHEMA_FINAL: schemaSection(3),
  }));

  updateRunLog(outDir, r => { r.stages.debate = debate; });
  return { debatePath, arbiterPromptPath };
}

function cmdPrepareArbiter(argv) {
  const { outDir, rest } = parseFlaggedOutDir(argv);
  let debateFile = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--debate' && i + 1 < rest.length) debateFile = rest[++i];
  }
  if (!debateFile) fail(2, '--debate <file> is required');
  process.stdout.write(JSON.stringify(prepareArbiterStep(outDir, debateFile), null, 2) + '\n');
}

function finalizeStep(outDir, { fastFile = null, empty = false }) {
  const context = readOutDirContext(outDir);
  let finalDoc;
  if (empty) {
    finalDoc = validateFinal({
      schema: 'code-review.final.v2',
      head: context.head,
      mode: context.mode,
      summary: 'No material defects found by any review lens.',
      findings: [],
    });
  } else {
    const rawFast = extractJson(fs.readFileSync(fastFile, 'utf8'));
    const filtered = validateFindings(rawFast, {
      minConfidence: context.minConfidence ?? 0.5,
      expectedHead: context.head,
    });
    finalDoc = finalizeFastPath(filtered, context.head);
  }

  const finalPath = path.join(outDir, 'final.json');
  fs.writeFileSync(finalPath, JSON.stringify(finalDoc, null, 2));
  updateRunLog(outDir, r => { r.stages.final = finalDoc; });
  return { finalPath, findingCount: finalDoc.findings.length };
}

function cmdFinalize(argv) {
  const { outDir, rest } = parseFlaggedOutDir(argv);
  let fastFile = null;
  let empty = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--fast' && i + 1 < rest.length) fastFile = rest[++i];
    else if (rest[i] === '--empty') empty = true;
  }
  if (!fastFile && !empty) fail(2, 'finalize requires --fast <file> or --empty');
  process.stdout.write(JSON.stringify(finalizeStep(outDir, { fastFile, empty }), null, 2) + '\n');
}

function validateStep(outDir, finalFile) {
  const context = readOutDirContext(outDir);
  const mergedPath = path.join(outDir, 'merged.json');
  const debatePath = path.join(outDir, 'debate.validated.json');
  const merged = fs.existsSync(mergedPath) ? JSON.parse(fs.readFileSync(mergedPath, 'utf8')) : null;
  const debate = fs.existsSync(debatePath) ? JSON.parse(fs.readFileSync(debatePath, 'utf8')) : null;

  const finalDoc = validateFinal(extractJson(fs.readFileSync(finalFile, 'utf8')), merged, debate, {
    expectedHead: context.head,
  });
  const outFinal = path.join(outDir, 'final.validated.json');
  fs.writeFileSync(outFinal, JSON.stringify(finalDoc, null, 2));
  updateRunLog(outDir, r => { r.stages.final = finalDoc; });
  return { finalPath: outFinal, findingCount: finalDoc.findings.length };
}

function cmdValidate(argv) {
  const { outDir, rest } = parseFlaggedOutDir(argv);
  let finalFile = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--final' && i + 1 < rest.length) finalFile = rest[++i];
  }
  if (!finalFile) fail(2, '--final <file> is required');
  process.stdout.write(JSON.stringify(validateStep(outDir, finalFile), null, 2) + '\n');
}

function loadBestFinal(outDir) {
  for (const name of ['final.validated.json', 'final.json']) {
    const p = path.join(outDir, name);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  }
  fail(2, `no validated final.json found in ${outDir}`);
}

function renderStep(outDir) {
  const context = readOutDirContext(outDir);
  const finalDoc = loadBestFinal(outDir);

  const active = (finalDoc.findings || []).filter(f =>
    f.status === 'agreed' || (f.status === 'contested' && context.contested !== 'drop'));

  const diffPatchPath = path.join(outDir, 'diff.patch');
  const diffText = fs.existsSync(diffPatchPath) ? fs.readFileSync(diffPatchPath, 'utf8') : '';
  const lineMap = diffLineMap(diffText);

  const comments = [];
  const postedFindings = [];
  const demotedFindings = [];

  for (const f of active) {
    const a = anchor(lineMap, f);
    if (!a) {
      demotedFindings.push(f);
      continue;
    }
    comments.push({
      ...a,
      body: renderInline(f, a),
      claim: f.claim,
    });
    postedFindings.push(f);
  }

  const githubBody = renderGithubBody({
    mode: context.mode,
    head: context.head,
    base: context.baseRef,
    finalDoc,
    posted: postedFindings,
    demoted: demotedFindings,
  });

  const localReport = renderLocalReport({
    context,
    finalDoc,
    activeFindings: active,
  });

  const reportPath = path.join(outDir, 'report.md');
  fs.writeFileSync(reportPath, localReport);

  const renderedPath = path.join(outDir, 'rendered.json');
  const rendered = {
    head: context.head,
    base: context.baseRef,
    mode: context.mode,
    body: githubBody,
    comments,
    postedFindings,
    demotedFindings,
  };
  fs.writeFileSync(renderedPath, JSON.stringify(rendered, null, 2));
  updateRunLog(outDir, r => { r.rendered = rendered; r.reportPath = reportPath; });

  return {
    reportPath,
    renderedPath,
    activeCount: active.length,
    inlineCount: comments.length,
    demotedCount: demotedFindings.length,
  };
}

function cmdRender(argv) {
  const { outDir } = parseFlaggedOutDir(argv);
  process.stdout.write(JSON.stringify(renderStep(outDir), null, 2) + '\n');
}

async function postStep(outDir) {
  const context = readOutDirContext(outDir);
  if (context.isLocal) fail(2, 'cannot post a --local review to GitHub');
  if (context.dryRun) fail(2, '--dry-run was set at prepare time; refusing to post');
  if (!context.target || context.target.kind !== 'pr') {
    fail(2, `post is only supported for GitHub pull requests (target kind: ${context.target?.kind || 'unknown'})`);
  }

  const finalDoc = loadBestFinal(outDir);
  const rendered = JSON.parse(fs.readFileSync(path.join(outDir, 'rendered.json'), 'utf8'));

  const result = await postGithubReview(context.target, {
    head: context.head,
    base: context.baseRef,
    mode: context.mode,
    finalDoc,
    postedFindings: rendered.postedFindings,
    demotedFindings: rendered.demotedFindings,
    comments: rendered.comments,
  });

  updateRunLog(outDir, r => {
    r.postResult = result;
    r.finishedAt = new Date().toISOString();
  });

  cleanupWorktreeIfSafe(context);
  return result;
}

async function cmdPost(argv) {
  const { outDir } = parseFlaggedOutDir(argv);
  process.stdout.write(JSON.stringify(await postStep(outDir), null, 2) + '\n');
}

async function cmdRun(argv) {
  const opts = parsePrepareArgs(argv);
  const roleCwd = opts.repoDir ? path.resolve(opts.repoDir) : process.cwd();
  const mainWho = resolveRelayRole('main', { explicit: opts.main, lane: opts.mainLane, cwd: roleCwd });
  let debateWho;
  try {
    debateWho = resolveRelayRole('debate', { explicit: opts.debate, lane: opts.debateLane, cwd: roleCwd });
  } catch (err) {
    if (opts.main && !opts.debate) {
      log(`warning: ${err.message}; reusing ${mainWho.implementer} for debate pass`);
      debateWho = mainWho;
    } else {
      throw err;
    }
  }

  const { outDir, context } = await prepareReview(opts);
  let posted = false;

  try {
    if (context.mode === 'fast') {
      const fastRes = await dispatchRelay({
        role: 'fast',
        who: mainWho,
        promptPath: context.prompts.fast,
        worktree: context.worktree,
        outDir,
        timeout: opts.timeout,
      });
      const fastOut = path.join(outDir, 'fast.txt');
      fs.writeFileSync(fastOut, fastRes.text);
      finalizeStep(outDir, { fastFile: fastOut });
    } else {
      const lensJobs = [
        ['correctness', context.prompts.correctness, 'lens-correctness.txt'],
        ['security', context.prompts.security, 'lens-security.txt'],
        ['specTests', context.prompts.specTests, 'lens-spec-tests.txt'],
      ];
      const lensOutputs = await Promise.all(lensJobs.map(async ([role, promptPath, fileName]) => {
        const res = await dispatchRelay({
          role: `lens-${role}`,
          who: mainWho,
          promptPath,
          worktree: context.worktree,
          outDir,
          timeout: opts.timeout,
        });
        const outPath = path.join(outDir, fileName);
        fs.writeFileSync(outPath, res.text);
        return outPath;
      }));

      const mergeRes = mergeStep(outDir, lensOutputs);
      const debateRes = await dispatchRelay({
        role: 'debate',
        who: debateWho,
        promptPath: mergeRes.verifierPromptPath,
        worktree: context.worktree,
        outDir,
        timeout: opts.timeout,
      });
      const debateOut = path.join(outDir, 'debate.txt');
      fs.writeFileSync(debateOut, debateRes.text);

      const arbiterPrep = prepareArbiterStep(outDir, debateOut);
      const arbiterRes = await dispatchRelay({
        role: 'arbiter',
        who: mainWho,
        promptPath: arbiterPrep.arbiterPromptPath,
        worktree: context.worktree,
        outDir,
        timeout: opts.timeout,
      });
      const finalOut = path.join(outDir, 'final.txt');
      fs.writeFileSync(finalOut, arbiterRes.text);
      validateStep(outDir, finalOut);
    }

    const rendered = renderStep(outDir);
    let postResult = null;
    if (opts.post) {
      postResult = await postStep(outDir);
      posted = true;
    }

    process.stdout.write(JSON.stringify({
      outDir,
      mode: context.mode,
      relays: { main: mainWho, debate: debateWho },
      ...rendered,
      ...(postResult ? { postResult } : {}),
    }, null, 2) + '\n');
  } finally {
    if (!posted && !opts.keep) {
      cleanupWorktreeIfSafe(context);
    }
  }
}

function cleanupWorktreeIfSafe(context) {
  if (!context || context.keepSnapshot || !context.worktree) return false;
  const tmpBase = fs.realpathSync(os.tmpdir());
  let targetReal;
  try { targetReal = fs.realpathSync(context.worktree); } catch { return false; }
  const inTmp = process.platform === 'win32'
    ? targetReal.toLowerCase().startsWith(tmpBase.toLowerCase() + path.sep)
    : targetReal.startsWith(tmpBase + path.sep);
  if (!inTmp) return false;

  if (!context.isLocal && context.repoRoot) {
    // Best-effort git worktree prune before rmSync fallback
    try { text('git', ['-C', context.repoRoot, 'worktree', 'remove', '--force', context.worktree], { allowFail: true }); } catch { /* ignore */ }
  }
  fs.rmSync(targetReal, { recursive: true, force: true });
  return true;
}

function cmdCleanup(argv) {
  const { outDir } = parseFlaggedOutDir(argv);
  const context = readOutDirContext(outDir);
  const removed = cleanupWorktreeIfSafe(context);
  process.stdout.write(JSON.stringify({ outDir, removed }) + '\n');
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === '--help' || sub === '-h') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (sub === 'prepare') await cmdPrepare(rest);
  else if (sub === 'run') await cmdRun(rest);
  else if (sub === 'merge') cmdMerge(rest);
  else if (sub === 'prepare-arbiter') cmdPrepareArbiter(rest);
  else if (sub === 'finalize') cmdFinalize(rest);
  else if (sub === 'validate') cmdValidate(rest);
  else if (sub === 'render') cmdRender(rest);
  else if (sub === 'post') await cmdPost(rest);
  else if (sub === 'cleanup') cmdCleanup(rest);
  else if (process.argv.slice(2).includes('--use-relays')) await cmdRun(process.argv.slice(2));
  else fail(2, `unknown subcommand: ${sub}`);
}

const invokedAsCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsCli) {
  main().catch(err => {
    process.stderr.write(`code-review: ${err.message}\n`);
    process.exit(1);
  });
}
