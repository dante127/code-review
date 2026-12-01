// Dynamic triage: noise filtering, risk scoring (Fast vs Deep path), standards & check discovery.
import fs from 'node:fs';
import path from 'node:path';
import { run, resolveBinary } from './shell.mjs';

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'bun.lockb',
  'bun.lock',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'gemfile.lock',
  'composer.lock',
  'go.sum',
  'flake.lock',
]);

const NOISE_DIR_PREFIXES = [
  'dist/',
  'build/',
  'out/',
  'coverage/',
  '.next/',
  '.nuxt/',
  'vendor/',
  'node_modules/',
];

const NOISE_EXTENSIONS = [
  '.min.js',
  '.min.mjs',
  '.min.cjs',
  '.min.css',
  '.js.map',
  '.css.map',
  '.snap',
];

const SECURITY_PATH_RE = /(^|\/)(auth|authn|authz|security|crypto|cipher|token|jwt|session|cookie|oauth|oidc|saml|rbac|acl|perm|permission|middleware|migrations?|schema|prisma|sql|webhook|billing|payment|checkout|secrets?|keys?|cert|tls|docker|k8s|helm|terraform|\.github\/workflows|\.github\/actions)(\/|\.|$)/i;

const MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'cargo.toml',
  'go.mod',
  'requirements.txt',
  'gemfile',
]);

export function normalizeRelPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

export function isNoisePath(relPath) {
  const norm = normalizeRelPath(relPath).toLowerCase();
  const base = path.posix.basename(norm);
  if (LOCKFILE_NAMES.has(base)) return 'lockfile';
  for (const prefix of NOISE_DIR_PREFIXES) {
    if (norm.startsWith(prefix) || norm.includes(`/${prefix}`)) return 'generated-dir';
  }
  for (const ext of NOISE_EXTENSIONS) {
    if (norm.endsWith(ext)) return 'generated-asset';
  }
  if (norm.endsWith('.pb.go') || norm.endsWith('_pb2.py') || norm.endsWith('.generated.ts')) {
    return 'generated-code';
  }
  return null;
}

/**
 * Parse unified diff into per-file change summaries: { path, added, deleted, binary }.
 */
export function summarizeDiffFiles(diffText) {
  const files = [];
  let current = null;

  for (const rawLine of String(diffText || '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = {
        path: normalizeRelPath(m ? m[2] : ''),
        added: 0,
        deleted: 0,
        binary: false,
      };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).replace(/^b\//, '');
      if (p !== '/dev/null') current.path = normalizeRelPath(p);
      continue;
    }
    if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
      current.binary = true;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      current.added += 1;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      current.deleted += 1;
    }
  }

  return files.filter(f => f.path);
}

/**
 * Triage files and pick `fast` vs `deep` path.
 * Supports both diff-based reviews and file-audit reviews (`fileList` without diff).
 */
export function triageTarget({ diffText = '', fileStats = null, targetKind = 'diff', modeOverride = null } = {}) {
  const entries = fileStats ?? summarizeDiffFiles(diffText);
  const codeFiles = [];
  const omittedNoise = [];
  const riskTriggers = new Set();

  let totalAdded = 0;
  let totalDeleted = 0;

  for (const entry of entries) {
    const norm = normalizeRelPath(entry.path);
    const noiseReason = entry.binary ? 'binary' : isNoisePath(norm);
    if (noiseReason) {
      omittedNoise.push({ path: norm, reason: noiseReason, added: entry.added || 0, deleted: entry.deleted || 0 });
      continue;
    }
    const added = entry.added || 0;
    const deleted = entry.deleted || 0;
    totalAdded += added;
    totalDeleted += deleted;
    codeFiles.push({ path: norm, added, deleted });

    if (SECURITY_PATH_RE.test(norm)) {
      riskTriggers.add(`sensitive-path:${norm}`);
    }
    const base = path.posix.basename(norm).toLowerCase();
    if (MANIFEST_NAMES.has(base) && added + deleted > 10) {
      riskTriggers.add(`manifest-change:${norm}`);
    }
  }

  const totalChangedLines = totalAdded + totalDeleted;
  if (codeFiles.length > 3) riskTriggers.add(`multi-file(${codeFiles.length})`);
  if (totalChangedLines > 120) riskTriggers.add(`large-diff(${totalChangedLines} lines)`);
  if (targetKind === 'files') riskTriggers.add('file-audit-target');

  let mode = riskTriggers.size > 0 ? 'deep' : 'fast';
  if (modeOverride === 'fast' || modeOverride === 'deep') {
    mode = modeOverride;
  }

  return {
    mode,
    modeOverride: modeOverride || null,
    codeFiles,
    omittedNoise,
    riskTriggers: [...riskTriggers],
    stats: {
      codeFileCount: codeFiles.length,
      omittedFileCount: omittedNoise.length,
      totalAdded,
      totalDeleted,
      totalChangedLines,
    },
  };
}

/** Locate repo standards files inside `root`. */
export function findStandards(root) {
  const candidates = [
    'CONTRIBUTING.md',
    'CODING_STANDARDS.md',
    'CLAUDE.md',
    'AGENTS.md',
    'GEMINI.md',
    '.github/PULL_REQUEST_TEMPLATE.md',
    'docs/agents',
  ];
  const found = [];
  for (const rel of candidates) {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) continue;
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const child of fs.readdirSync(abs)) {
        found.push(normalizeRelPath(path.posix.join(rel, child)));
      }
    } else {
      found.push(rel);
    }
  }
  return found;
}

/** Discover safe read/verify scripts in package.json (for local `--run-checks`). */
export function discoverChecks(root) {
  const checks = [];
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts || {};
      for (const name of ['typecheck', 'lint', 'check', 'test']) {
        if (typeof scripts[name] === 'string' && scripts[name].trim()) {
          // Skip placeholder default npm test script
          if (name === 'test' && /no test specified/i.test(scripts[name])) continue;
          checks.push({ name: `npm:${name}`, cmd: 'npm', args: ['run', name] });
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }
  return checks;
}

/**
 * Execute discovered checks inside `root`.
 * SECURITY: Callers MUST block this on GitHub PRs unless `--allow-untrusted-exec` is set.
 */
export function runChecks(root, { timeoutMs = 120_000 } = {}) {
  const checks = discoverChecks(root);
  if (checks.length === 0) return [];
  const results = [];

  for (const check of checks) {
    const resolved = resolveBinary(check.cmd);
    if (!resolved) {
      results.push({ name: check.name, ok: false, skipped: true, output: `${check.cmd} not found on PATH` });
      continue;
    }
    const res = run(resolved, check.args, { cwd: root, allowFail: true, timeoutMs });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const lines = combined.split('\n');
    const tail = lines.slice(-25).join('\n');
    results.push({
      name: check.name,
      ok: res.status === 0,
      status: res.status,
      output: tail.slice(0, 2000),
    });
  }
  return results;
}
