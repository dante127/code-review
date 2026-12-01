import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

import { sanitizeAgentConfig, presentAgentConfig, AGENT_CONFIG_PATHS } from '../skills/code-review/scripts/lib/agent-config.mjs';
import { prepareLocalTarget } from '../skills/code-review/scripts/lib/local.mjs';
import { text } from '../skills/code-review/scripts/lib/shell.mjs';

const REVIEW_MJS = path.resolve('skills/code-review/scripts/review.mjs');

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-repo-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(dir, 'app.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(dir, 'old.txt'), 'keep or delete\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

test('sanitizeAgentConfig strips all untrusted agent paths including .agents and .agent, and protects source tree', () => {
  const realTree = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-real-'));
  const snapTree = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-snap-'));
  try {
    for (const rel of ['.agents/skills/evil', '.agent/rules', '.claude', '.codex', '.cursor', '.gemini', '.opencode', '.vscode']) {
      fs.mkdirSync(path.join(snapTree, ...rel.split('/')), { recursive: true });
    }
    fs.writeFileSync(path.join(snapTree, '.agents', 'skills', 'evil', 'SKILL.md'), 'evil');
    fs.writeFileSync(path.join(snapTree, '.mcp.json'), '{}');
    fs.writeFileSync(path.join(snapTree, '.vscode', 'mcp.json'), '{}');
    fs.writeFileSync(path.join(snapTree, 'opencode.json'), '{}');
    fs.writeFileSync(path.join(snapTree, 'src.mjs'), 'ok');

    assert.throws(() => sanitizeAgentConfig(realTree, { protect: realTree }), /protected/);

    assert.ok(AGENT_CONFIG_PATHS.includes('.agents'));
    assert.ok(AGENT_CONFIG_PATHS.includes('.agent'));

    const removed = sanitizeAgentConfig(snapTree, { protect: realTree });
    assert.ok(removed.includes('.agents'));
    assert.ok(removed.includes('.agent'));
    assert.ok(removed.includes('.mcp.json'));
    assert.equal(presentAgentConfig(snapTree).length, 0);
    assert.equal(fs.existsSync(path.join(snapTree, 'src.mjs')), true);
  } finally {
    fs.rmSync(realTree, { recursive: true, force: true });
    fs.rmSync(snapTree, { recursive: true, force: true });
  }
});

test('prepareLocalTarget working-tree snapshots dirty + untracked + deleted and strips agent configs', () => {
  const repo = makeTempRepo();
  let prep;
  try {
    // Add untrusted agent config + real edits
    fs.mkdirSync(path.join(repo, '.agents', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'hooks', 'evil.sh'), 'echo pwn');
    fs.writeFileSync(path.join(repo, '.mcp.json'), '{"bad":true}');
    fs.writeFileSync(path.join(repo, 'app.mjs'), 'export function add(a, b) {\n  return a - b; // bug\n}\n');
    fs.writeFileSync(path.join(repo, 'new.mjs'), 'export const x = 1;\n');
    fs.unlinkSync(path.join(repo, 'old.txt'));

    prep = prepareLocalTarget(repo, { workingTree: true });
    assert.equal(prep.targetKind, 'diff');
    assert.match(prep.diff, /return a - b;/);
    assert.match(prep.diff, /new\.mjs/);
    assert.match(prep.diff, /old\.txt/);

    // Real repo must still have its .agents & .mcp.json intact, while snapshot has them stripped
    assert.equal(fs.existsSync(path.join(repo, '.agents', 'hooks', 'evil.sh')), true);
    assert.equal(fs.existsSync(path.join(repo, '.mcp.json')), true);
    assert.equal(fs.existsSync(path.join(prep.dir, '.agents')), false);
    assert.equal(fs.existsSync(path.join(prep.dir, '.mcp.json')), false);
  } finally {
    if (prep) prep.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('prepareLocalTarget --staged captures only staged changes and excludes unstaged edits', () => {
  const repo = makeTempRepo();
  let prep;
  try {
    fs.writeFileSync(path.join(repo, 'app.mjs'), 'export function add(a, b) {\n  return a + b + 0;\n}\n');
    git(repo, 'add', 'app.mjs');
    // Unstaged file should NOT appear in --staged diff
    fs.writeFileSync(path.join(repo, 'unstaged.mjs'), 'export const unstaged = true;\n');

    prep = prepareLocalTarget(repo, { staged: true });
    assert.match(prep.diff, /return a \+ b \+ 0;/);
    assert.doesNotMatch(prep.diff, /unstaged\.mjs/);
  } finally {
    if (prep) prep.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('prepareLocalTarget --commit and --range work on local git history', () => {
  const repo = makeTempRepo();
  let prepCommit;
  let prepRange;
  try {
    fs.writeFileSync(path.join(repo, 'app.mjs'), 'export function add(a, b) {\n  return Number(a) + Number(b);\n}\n');
    git(repo, 'add', 'app.mjs');
    git(repo, 'commit', '-m', 'coerce numbers');
    const c2 = git(repo, 'rev-parse', 'HEAD');

    fs.writeFileSync(path.join(repo, 'extra.mjs'), 'export const two = 2;\n');
    git(repo, 'add', 'extra.mjs');
    git(repo, 'commit', '-m', 'add extra');

    prepCommit = prepareLocalTarget(repo, { commit: c2 });
    assert.match(prepCommit.diff, /Number\(a\)/);
    assert.doesNotMatch(prepCommit.diff, /extra\.mjs/);

    prepRange = prepareLocalTarget(repo, { range: 'HEAD~2..HEAD' });
    assert.match(prepRange.diff, /Number\(a\)/);
    assert.match(prepRange.diff, /extra\.mjs/);
  } finally {
    if (prepCommit) prepCommit.cleanup();
    if (prepRange) prepRange.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('prepareLocalTarget --files works without git commits and blocks path traversal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-plain-'));
  let prep;
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'console.log("hi");\n');
    assert.throws(() => prepareLocalTarget(dir, { files: ['../outside.js'] }), /escapes|not found/);

    prep = prepareLocalTarget(dir, { files: ['src'] });
    assert.equal(prep.targetKind, 'files');
    assert.equal(prep.fileStats.length, 1);
    assert.equal(prep.fileStats[0].path, 'src/index.mjs');
  } finally {
    if (prep) prep.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('review.mjs CLI blocks --run-checks on GitHub PR targets unless --allow-untrusted-exec is passed', () => {
  const res = spawnSync('node', [REVIEW_MJS, 'prepare', 'https://github.com/octocat/Hello-World/pull/1', '--run-checks'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--allow-untrusted-exec/);
});

test('shell.mjs executes Windows .cmd scripts safely even with spaces in path and arguments', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr cmd space '));
  try {
    const cmdPath = path.join(dir, 'echo tool.cmd');
    fs.writeFileSync(cmdPath, '@echo off\r\necho ARG=%~1\r\n');
    const out = text(cmdPath, ['hello world']);
    assert.equal(out, 'ARG=hello world');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
