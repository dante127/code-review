// Windows-safe local target preparation: working-tree snapshots, staged changes, commits,
// ranges, branch diffs, and direct file/directory audits. Never modifies the user's tree.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';
import { run, text, log } from './shell.mjs';
import { sanitizeAgentConfig } from './agent-config.mjs';
import { normalizeRelPath } from './triage.mjs';

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const GIT_REPO_LOCAL_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_NAMESPACE',
];

function getEmptyGitConfig() {
  const p = path.join(os.tmpdir(), 'code-review-empty-gitconfig');
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, '');
  }
  return p;
}

function isolatedEnv() {
  const emptyCfg = getEmptyGitConfig();
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyCfg,
    GIT_CONFIG_SYSTEM: emptyCfg,
  };
  for (const key of GIT_REPO_LOCAL_ENV) delete env[key];
  return env;
}

function isolatedGit(tmp, hooksDir, args, opts = {}) {
  return run(
    'git',
    ['-C', tmp, '-c', `core.hooksPath=${hooksDir}`, '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', ...args],
    { ...opts, env: { ...isolatedEnv(), ...(opts.env || {}) } },
  );
}

function gitText(repoDir, args, opts) {
  return text('git', ['-C', repoDir, ...args], opts);
}

function nulSplit(bufOrStr) {
  const str = Buffer.isBuffer(bufOrStr) ? strictUtf8(bufOrStr) : String(bufOrStr || '');
  return str.split('\0').filter(Boolean);
}

function strictUtf8(raw) {
  try {
    return STRICT_UTF8.decode(raw);
  } catch {
    throw new Error('cannot snapshot non-UTF-8 Git paths; rename them before local review');
  }
}

function withoutIndexRefresh(opts = {}) {
  return { ...opts, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(opts.env || {}) } };
}

export function isClean(repoDir) {
  return gitText(repoDir, ['status', '--porcelain', '--untracked-files=normal'], withoutIndexRefresh()) === '';
}

export function resolveBase(repoDir, override) {
  if (override) {
    const sha = gitText(repoDir, ['rev-parse', '--verify', `${override}^{commit}`]);
    return { name: override, sha };
  }

  const sym = run('git', ['-C', repoDir, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { allowFail: true });
  if (sym.status === 0) {
    const ref = sym.stdout.trim();
    const probe = run('git', ['-C', repoDir, 'rev-parse', '--verify', `${ref}^{commit}`], { allowFail: true });
    if (probe.status === 0) {
      return { name: ref.replace(/^refs\/remotes\//, ''), sha: probe.stdout.trim() };
    }
  }

  for (const name of ['main', 'master']) {
    const probe = run('git', ['-C', repoDir, 'rev-parse', '--verify', `${name}^{commit}`], { allowFail: true });
    if (probe.status === 0) return { name, sha: probe.stdout.trim() };
  }

  throw new Error('cannot resolve a base branch; pass --base <ref>');
}

function assertGitRepo(dir) {
  const probe = run('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], { allowFail: true });
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    throw new Error(`not a git work tree: ${dir}`);
  }
  const head = run('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD'], { allowFail: true });
  if (head.status !== 0) throw new Error(`no commits in ${dir} (use --files to audit uncommitted files without git history)`);
  return gitText(dir, ['rev-parse', '--show-toplevel']);
}

function worktreeStatusPaths(repoDir) {
  const raw = run(
    'git',
    ['-C', repoDir, 'status', '--porcelain', '-z', '--untracked-files=all'],
    withoutIndexRefresh({ encoding: null }),
  ).stdout;
  const tokens = strictUtf8(raw).split('\0');
  const paths = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const code = entry.slice(0, 2);
    paths.add(entry.slice(3));
    if (code.includes('R') || code.includes('C')) {
      i += 1;
      if (tokens[i]) paths.add(tokens[i]);
    }
  }
  return paths;
}

function createIsolatedClone(repoDir, ref, prefix = 'code-review-local-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.rmSync(tmp, { recursive: true, force: true });
  run('git', ['clone', '--local', '--no-checkout', repoDir, tmp], { env: isolatedEnv() });
  const hooksDir = path.join(tmp, '.git', 'code-review-empty-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const key of ['core.fileMode', 'core.autocrlf', 'core.symlinks']) {
    const src = run('git', ['-C', repoDir, 'config', '--get', key], { allowFail: true });
    if (src.status === 0 && src.stdout.trim() !== '') {
      isolatedGit(tmp, hooksDir, ['config', key, src.stdout.trim()]);
    }
  }
  isolatedGit(tmp, hooksDir, ['checkout', '--detach', '--quiet', ref]);
  return { tmp, hooksDir };
}

function removeLeafNoFollow(abs) {
  let st;
  try { st = fs.lstatSync(abs); } catch { return; }
  if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(abs, { recursive: true, force: true });
  else fs.unlinkSync(abs);
}

function mkdirParentsNoFollow(root, rel) {
  const parts = rel.split('/').filter(Boolean);
  parts.pop();
  let cur = root;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch { fs.mkdirSync(cur); continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      removeLeafNoFollow(cur);
      fs.mkdirSync(cur);
    }
  }
}

function gitlinkEntries(repoDir) {
  const raw = run('git', ['-C', repoDir, 'ls-files', '-s', '-z'], { encoding: null }).stdout;
  const map = new Map();
  for (const line of nulSplit(raw)) {
    if (line.startsWith('160000 ')) {
      const tab = line.indexOf('\t');
      if (tab !== -1) map.set(line.slice(tab + 1), line.slice(7, tab).split(' ')[0]);
    }
  }
  return map;
}

function underGitlink(rel, links) {
  for (const link of links) {
    if (rel === link || rel.startsWith(`${link}/`)) return true;
  }
  return false;
}

/**
 * Snapshot dirty working tree (staged + unstaged + untracked) onto a throwaway clone.
 */
export function snapshotWorkingTree(repoDir, { keep = false, base, includeBaseDiff = false } = {}) {
  const top = assertGitRepo(path.resolve(repoDir));
  const unmerged = gitText(top, ['ls-files', '-u']);
  if (unmerged !== '') throw new Error('cannot snapshot a conflicted working tree');

  const userHead = gitText(top, ['rev-parse', 'HEAD']);
  const resolvedBase = includeBaseDiff ? resolveBase(top, base) : { name: 'HEAD', sha: userHead };
  const { tmp, hooksDir } = createIsolatedClone(top, userHead);

  const cleanup = () => {
    if (keep) log(`keeping local snapshot at ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    let madeCommit = false;
    if (!isClean(top)) {
      const dirty = worktreeStatusPaths(top);
      const links = new Set(gitlinkEntries(top).keys());
      const changed = [];

      for (const rel of dirty) {
        if (underGitlink(rel, links)) continue;
        const src = path.join(top, ...rel.split('/'));
        const dst = path.join(tmp, ...rel.split('/'));
        let st;
        try { st = fs.lstatSync(src); } catch { st = null; }
        if (!st) {
          removeLeafNoFollow(dst);
          changed.push(rel);
          continue;
        }
        if (st.isDirectory() && !st.isSymbolicLink()) continue;
        mkdirParentsNoFollow(tmp, rel);
        removeLeafNoFollow(dst);
        if (st.isSymbolicLink()) {
          fs.symlinkSync(fs.readlinkSync(src), dst);
        } else if (st.isFile()) {
          fs.copyFileSync(src, dst);
        }
        changed.push(rel);
      }

      if (changed.length > 0) {
        isolatedGit(tmp, hooksDir, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
          input: `${changed.join('\0')}\0`,
        });
        const cached = isolatedGit(tmp, hooksDir, ['diff', '--cached', '--quiet', 'HEAD', '--'], { allowFail: true });
        if (cached.status !== 0) {
          isolatedGit(tmp, hooksDir, [
            '-c', 'user.name=code-review',
            '-c', 'user.email=code-review@local',
            'commit', '--no-verify', '-m', 'code-review local snapshot',
          ]);
          madeCommit = true;
        }
      }
    }

    const head = gitText(tmp, ['rev-parse', 'HEAD']);
    const branch = gitText(top, ['branch', '--show-current'], { allowFail: true }) || 'HEAD';
    const baseSha = resolvedBase.sha;
    const diffRange = includeBaseDiff ? `${baseSha}...HEAD` : `${userHead}..HEAD`;
    const diff = text('git', ['-C', tmp, 'diff', diffRange]);

    sanitizeAgentConfig(tmp, { protect: top });

    return {
      targetKind: 'diff',
      dir: tmp,
      repoRoot: top,
      baseRef: resolvedBase.name,
      baseSha,
      head,
      headRef: branch,
      diffCmd: `git diff ${diffRange}`,
      diff,
      madeCommit,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Snapshot only staged index changes (`git diff --cached`) onto an isolated clone.
 */
export function snapshotStaged(repoDir, { keep = false } = {}) {
  const top = assertGitRepo(path.resolve(repoDir));
  const userHead = gitText(top, ['rev-parse', 'HEAD']);
  const patch = run('git', ['-C', top, 'diff', '--cached', '--binary'], { encoding: null }).stdout;
  if (!patch || patch.length === 0) {
    throw new Error('no staged changes to review (stage files with git add or use --working-tree)');
  }

  const { tmp, hooksDir } = createIsolatedClone(top, userHead, 'code-review-staged-');
  const cleanup = () => {
    if (keep) log(`keeping staged snapshot at ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    isolatedGit(tmp, hooksDir, ['apply', '--index', '--binary', '--whitespace=nowarn'], { input: patch });
    isolatedGit(tmp, hooksDir, [
      '-c', 'user.name=code-review',
      '-c', 'user.email=code-review@local',
      'commit', '--no-verify', '-m', 'code-review staged snapshot',
    ]);
    const head = gitText(tmp, ['rev-parse', 'HEAD']);
    const diff = text('git', ['-C', tmp, 'diff', `${userHead}..HEAD`]);
    const branch = gitText(top, ['branch', '--show-current'], { allowFail: true }) || 'HEAD';
    sanitizeAgentConfig(tmp, { protect: top });

    return {
      targetKind: 'diff',
      dir: tmp,
      repoRoot: top,
      baseRef: 'HEAD',
      baseSha: userHead,
      head,
      headRef: branch,
      diffCmd: `git diff ${userHead}..HEAD`,
      diff,
      madeCommit: true,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Prepare a disposable clone checked out at `commit` or `range` end ref.
 */
export function prepareCommitOrRange(repoDir, { commit, range, keep = false } = {}) {
  const top = assertGitRepo(path.resolve(repoDir));
  let baseRef;
  let headRefName;

  if (commit) {
    headRefName = gitText(top, ['rev-parse', '--verify', `${commit}^{commit}`]);
    const parent = run('git', ['-C', top, 'rev-parse', '--verify', `${headRefName}^`], { allowFail: true });
    baseRef = parent.status === 0 ? parent.stdout.trim() : EMPTY_TREE_SHA;
  } else {
    const parts = String(range).split(/\.\.\.|\.\./);
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`invalid --range "${range}" (expected <base>..<head> or <base>...<head>)`);
    }
    baseRef = gitText(top, ['rev-parse', '--verify', `${parts[0]}^{commit}`]);
    headRefName = gitText(top, ['rev-parse', '--verify', `${parts[1]}^{commit}`]);
  }

  const { tmp } = createIsolatedClone(top, headRefName, 'code-review-range-');
  const cleanup = () => {
    if (keep) log(`keeping snapshot at ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    const diffOp = range && range.includes('...') ? '...' : '..';
    const diffCmd = `git diff ${baseRef}${diffOp}${headRefName}`;
    const diff = text('git', ['-C', tmp, 'diff', `${baseRef}${diffOp}${headRefName}`]);
    sanitizeAgentConfig(tmp, { protect: top });
    return {
      targetKind: 'diff',
      dir: tmp,
      repoRoot: top,
      baseRef: baseRef.slice(0, 12),
      baseSha: baseRef,
      head: headRefName,
      headRef: commit || range,
      diffCmd,
      diff,
      madeCommit: false,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Prepare a sanitized snapshot for direct file/directory audit (`--files`), works even without git commits.
 */
export function prepareFilesAudit(baseDir, fileArgs, { keep = false } = {}) {
  const root = path.resolve(baseDir);
  if (!fs.existsSync(root)) throw new Error(`directory does not exist: ${root}`);
  if (!Array.isArray(fileArgs) || fileArgs.length === 0) {
    throw new Error('--files requires at least one file or directory path');
  }

  const collected = new Set();
  const walk = (absDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) collected.add(abs);
    }
  };

  const resolvedRoot = fs.realpathSync(root);
  for (const rawTarget of fileArgs) {
    const absTarget = path.resolve(root, rawTarget);
    if (!fs.existsSync(absTarget)) throw new Error(`--files target not found: ${rawTarget}`);
    const realTarget = fs.realpathSync(absTarget);
    const rel = path.relative(resolvedRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`--files target escapes root directory: ${rawTarget}`);
    }
    const st = fs.statSync(realTarget);
    if (st.isDirectory()) walk(realTarget);
    else if (st.isFile()) collected.add(realTarget);
  }

  if (collected.size === 0) {
    throw new Error('--files matched zero readable files');
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'code-review-files-'));
  const cleanup = () => {
    if (keep) log(`keeping file-audit snapshot at ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  };

  try {
    const fileStats = [];
    for (const src of collected) {
      const rel = normalizeRelPath(path.relative(resolvedRoot, src));
      const dst = path.join(tmp, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      let lineCount = 0;
      try {
        const content = fs.readFileSync(src, 'utf8');
        lineCount = content ? content.split('\n').length : 0;
      } catch {
        lineCount = 0;
      }
      fileStats.push({ path: rel, added: lineCount, deleted: 0, binary: false });
    }
    sanitizeAgentConfig(tmp, { protect: resolvedRoot });

    return {
      targetKind: 'files',
      dir: tmp,
      repoRoot: resolvedRoot,
      baseRef: 'files-audit',
      baseSha: 'files-audit',
      head: 'files-audit',
      headRef: 'files-audit',
      diffCmd: 'none (direct file audit — read the listed target files directly)',
      diff: '',
      fileStats,
      madeCommit: false,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * Resolve default local target when user runs `prepare --local` without explicit sub-mode.
 */
export function prepareLocalTarget(repoDir, opts = {}) {
  const dir = path.resolve(repoDir || process.cwd());
  if (opts.files && opts.files.length > 0) {
    return prepareFilesAudit(dir, opts.files, { keep: opts.keep });
  }
  if (opts.staged) {
    return snapshotStaged(dir, { keep: opts.keep });
  }
  if (opts.commit || opts.range) {
    return prepareCommitOrRange(dir, { commit: opts.commit, range: opts.range, keep: opts.keep });
  }

  const top = assertGitRepo(dir);
  if (opts.workingTree) {
    return snapshotWorkingTree(top, { keep: opts.keep, base: opts.base, includeBaseDiff: Boolean(opts.base) });
  }
  if (opts.base) {
    return snapshotWorkingTree(top, { keep: opts.keep, base: opts.base, includeBaseDiff: true });
  }

  // Auto-detect: dirty working tree reviews working tree vs HEAD; clean tree reviews base...HEAD.
  if (!isClean(top)) {
    return snapshotWorkingTree(top, { keep: opts.keep, includeBaseDiff: false });
  }
  return snapshotWorkingTree(top, { keep: opts.keep, includeBaseDiff: true });
}
