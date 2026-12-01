// Optional delegate-skills relay runner (Phase 2).
// Native Antigravity mode remains the default; this module enables dispatching
// read-only review passes through external delegate-skills CLI relays when requested.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, json, log } from './shell.mjs';

const DEFAULT_SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function stripDelegateSuffix(name) {
  return String(name || '').trim().replace(/-delegate$/i, '');
}

/**
 * Locate candidate `delegate-skills` roots across workspace plugins, global plugins, and user skill dirs.
 */
export function relayRoots({
  skillDir = DEFAULT_SKILL_DIR,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const candidates = [
    env.DELEGATE_SKILLS_DIR,
    // Sibling plugin inside the same .agents/plugins or config/plugins folder:
    path.resolve(skillDir, '..', '..', '..', 'delegate-skills', 'skills'),
    // Global Antigravity plugin & skill directories:
    path.join(homeDir, '.gemini', 'config', 'plugins', 'delegate-skills', 'skills'),
    path.join(homeDir, '.gemini', 'config', 'skills'),
    // Cross-agent standard skill directories:
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
  ];

  const seen = new Set();
  const existing = [];
  for (const dir of candidates) {
    if (!dir) continue;
    const resolved = path.resolve(dir);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(resolved)) existing.push(resolved);
  }
  return existing;
}

export function findSkillScript(skillName, scriptRelPath, opts = {}) {
  const roots = opts.roots || relayRoots(opts);
  for (const root of roots) {
    const candidate = path.join(root, skillName, 'scripts', ...scriptRelPath.split('/'));
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `cannot find ${skillName}/scripts/${scriptRelPath}. Install delegate-skills (searched: ${roots.join(', ') || 'none'})`,
  );
}

export function findRelayScript(implementer, opts = {}) {
  const key = stripDelegateSuffix(implementer);
  if (!key) throw new Error('implementer name cannot be empty');
  return findSkillScript(`${key}-delegate`, 'relay.mjs', opts);
}

/**
 * Resolve who plays `role` ('main' or 'debate').
 * Explicit implementer wins; otherwise reads `lane` from delegate-setup config.
 */
export function resolveRelayRole(role, { explicit, lane, cwd, roots } = {}) {
  if (explicit) return { implementer: stripDelegateSuffix(explicit), lane: null };

  const configScript = findSkillScript('delegate-setup', 'config.mjs', { roots });
  const config = json('node', [configScript, 'load', '--cwd', cwd]);
  const entry = config.lanes && config.lanes[lane];
  if (!entry) {
    throw new Error(`lane "${lane}" is not configured. Run delegate-setup, or pass --${role} <implementer>`);
  }
  return { implementer: stripDelegateSuffix(entry.implementer), lane };
}

const readOnlyProbeCache = new Map();

export function supportsReadOnly(relayPath) {
  if (!readOnlyProbeCache.has(relayPath)) {
    const help = run('node', [relayPath, '--help'], { allowFail: true });
    const combined = `${help.stdout || ''}\n${help.stderr || ''}`;
    readOnlyProbeCache.set(relayPath, /--read-only/.test(combined));
  }
  return readOnlyProbeCache.get(relayPath);
}

function spawnNodeAsync(args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', args, {
      cwd: opts.cwd,
      env: opts.env || process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => reject(err));
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

/**
 * Dispatch one review prompt through a delegate-skills relay in strict `--read-only` mode.
 * Checks `result.json` for completion and fails loudly if `readOnlyViolation === true`.
 */
export async function dispatchRelay({
  role,
  who,
  promptPath,
  brief,
  worktree,
  outDir,
  timeout = '30m',
  roots,
  runner = spawnNodeAsync,
  skipReadOnlyProbe = false,
}) {
  const relayPath = findRelayScript(who.implementer, { roots });
  if (!skipReadOnlyProbe && !supportsReadOnly(relayPath)) {
    throw new Error(`${who.implementer}-delegate has no --read-only mode; choose another ${role} implementer`);
  }

  const relayOutDir = path.join(outDir, 'relays', role);
  fs.mkdirSync(relayOutDir, { recursive: true });

  let briefFile = promptPath;
  if (!briefFile) {
    if (!brief) throw new Error(`${role}: either promptPath or brief is required`);
    briefFile = path.join(relayOutDir, 'brief.md');
    fs.writeFileSync(briefFile, brief);
  }

  const args = [
    relayPath,
    '--brief', briefFile,
    '--cd', worktree,
    '--read-only',
    '--out-dir', relayOutDir,
    '--timeout', timeout,
  ];
  if (who.lane) args.push('--lane', who.lane);

  log(`relay ${role}: ${who.implementer}${who.lane ? ` (lane ${who.lane})` : ''} ...`);
  const started = Date.now();
  const proc = await runner(args, { cwd: worktree });
  const seconds = Math.round((Date.now() - started) / 1000);

  const resultPath = path.join(relayOutDir, 'result.json');
  if (!fs.existsSync(resultPath)) {
    throw new Error(`${role}: relay exited ${proc.status} without writing result.json (${(proc.stderr || '').trim()})`);
  }

  const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  if (result.readOnlyViolation === true) {
    throw new Error(`${role}: relay reported a read-only violation in ${relayOutDir}`);
  }
  if (result.status !== 'completed') {
    const detail = result.error ? `: ${result.error}` : '';
    throw new Error(`${role}: relay finished with status "${result.status}"${detail} (see ${relayOutDir})`);
  }

  log(`relay ${role}: done in ${seconds}s`);
  return {
    role,
    implementer: who.implementer,
    text: result.finalMessage || '',
    seconds,
    resultPath,
  };
}
