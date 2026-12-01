// Cross-platform process execution and logging helpers (Node 18+, zero dependencies).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function log(message) {
  process.stderr.write(`[code-review] ${message}\n`);
}

function quoteWinCmdArg(arg) {
  const str = String(arg);
  if (str.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(str)) return str;
  return `"${str.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Execute a command synchronously without invoking a shell by default.
 * On Windows, `.cmd`/`.bat` shims cannot be spawned directly without a shell on patched Node
 * releases (CVE-2024-27980 / EINVAL), so route only those through `cmd.exe /d /s /c`.
 * Handles Buffer stdout when `encoding: null` is passed.
 */
export function run(cmd, args = [], opts = {}) {
  const {
    cwd,
    env = process.env,
    input,
    allowFail = false,
    encoding = 'utf8',
    timeoutMs,
    stdio,
  } = opts;

  const spawnOpts = {
    cwd,
    env,
    input,
    encoding,
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: stdio ?? [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  };

  let res;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const commandLine = [quoteWinCmdArg(cmd), ...args.map(quoteWinCmdArg)].join(' ');
    res = spawnSync(env.ComSpec || process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
      ...spawnOpts,
      windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(cmd, args, spawnOpts);
  }

  if (res.error) {
    if (allowFail) return { status: 1, stdout: encoding === null ? Buffer.alloc(0) : '', stderr: res.error.message, error: res.error };
    throw new Error(`${cmd} ${args.join(' ')} failed to spawn: ${res.error.message}`);
  }

  if (res.status !== 0 && !allowFail) {
    const errText = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : (res.stderr || '');
    const outText = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : (res.stdout || '');
    const detail = (errText || outText || `exit code ${res.status}`).trim();
    throw new Error(`${cmd} ${args.slice(0, 4).join(' ')} failed (${res.status}): ${detail}`);
  }

  return res;
}

export function text(cmd, args = [], opts = {}) {
  const res = run(cmd, args, { ...opts, encoding: 'utf8' });
  return String(res.stdout || '').trim();
}

export function json(cmd, args = [], opts = {}) {
  const raw = text(cmd, args, opts);
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON from ${cmd} ${args.slice(0, 3).join(' ')}: ${error.message}`);
  }
}

/** Check whether a binary exists on PATH in a cross-platform way without spawning a shell. */
export function resolveBinary(binary, env = process.env) {
  const pathVal = env.PATH ?? env.Path ?? '';
  if (!pathVal) return null;
  const entries = pathVal
    .split(path.delimiter)
    .map(p => p.replace(/^"(.*)"$/, '$1').trim())
    .filter(Boolean);

  if (process.platform === 'win32') {
    const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map(e => e.trim().toLowerCase())
      .filter(Boolean);
    const hasExt = /\.[a-z0-9]+$/i.test(binary);
    for (const dir of entries) {
      if (hasExt) {
        const candidate = path.join(dir, binary);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* continue */ }
      } else {
        for (const ext of exts) {
          const candidate = path.join(dir, `${binary}${ext}`);
          try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* continue */ }
        }
      }
    }
    return null;
  }

  for (const dir of entries) {
    const candidate = path.join(dir, binary);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* continue */ }
  }
  return null;
}
