// Strip project-level agent configuration from disposable snapshots/worktrees so untrusted
// code cannot execute hooks, plugins, or MCP servers during review. Never touches the real tree.
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_CONFIG_PATHS = Object.freeze([
  '.agents',
  '.agent',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.opencode',
  'opencode.json',
  'opencode.jsonc',
  '.mcp.json',
  '.pi',
  '.grok',
  '.vscode/mcp.json',
]);

function splitRelParts(rel) {
  if (!rel || typeof rel !== 'string' || path.isAbsolute(rel)) {
    throw new Error(`unsafe agent config path: ${rel}`);
  }
  const parts = rel.split(/[\\/]/).filter(Boolean);
  if (parts.length === 0 || parts.some(p => p === '.' || p === '..')) {
    throw new Error(`unsafe agent config path: ${rel}`);
  }
  return parts;
}

/** Remove a file, symlink, or directory without following symlinks. */
function removeNoFollow(abs) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const entry of fs.readdirSync(abs)) {
      removeNoFollow(path.join(abs, entry));
    }
    fs.rmdirSync(abs);
    return true;
  }
  fs.unlinkSync(abs);
  return true;
}

function removeAgentPath(root, rel) {
  const parts = splitRelParts(rel);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
      throw error;
    }
    if (st.isSymbolicLink()) {
      fs.unlinkSync(cur);
      return true;
    }
    if (i === parts.length - 1) {
      return removeNoFollow(cur);
    }
    if (!st.isDirectory()) return false;
  }
  return false;
}

/**
 * Strip untrusted agent-config paths from `root`.
 * Refuses if `root` resolves to `protect` (the user's working tree).
 */
export function sanitizeAgentConfig(root, { protect } = {}) {
  const resolvedRoot = fs.realpathSync(root);
  if (protect != null) {
    const resolvedProtect = fs.realpathSync(protect);
    const same = process.platform === 'win32'
      ? resolvedRoot.toLowerCase() === resolvedProtect.toLowerCase()
      : resolvedRoot === resolvedProtect;
    if (same) {
      throw new Error('refusing to strip agent config from the protected working tree');
    }
  }
  const removed = [];
  for (const rel of AGENT_CONFIG_PATHS) {
    if (removeAgentPath(resolvedRoot, rel)) removed.push(rel);
  }
  return removed;
}

/** Return repo-relative agent config paths currently present in `root`. */
export function presentAgentConfig(root) {
  const found = [];
  for (const rel of AGENT_CONFIG_PATHS) {
    try {
      fs.lstatSync(path.join(root, ...splitRelParts(rel)));
      found.push(rel);
    } catch {
      // absent
    }
  }
  return found;
}
