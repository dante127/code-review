import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  relayRoots,
  findRelayScript,
  resolveRelayRole,
  dispatchRelay,
} from '../skills/code-review/scripts/lib/dispatch.mjs';

test('relayRoots discovers sibling delegate-skills plugin and DELEGATE_SKILLS_DIR', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-roots-'));
  try {
    const fakeSkillDir = path.join(tmp, 'code-review', 'skills', 'code-review');
    const siblingSkills = path.join(tmp, 'delegate-skills', 'skills');
    const opencodeRelayFile = path.join(siblingSkills, 'opencode-delegate', 'scripts', 'relay.mjs');
    const envSkills = path.join(tmp, 'custom-env-skills');
    const customRelayFile = path.join(envSkills, 'custom-delegate', 'scripts', 'relay.mjs');

    fs.mkdirSync(fakeSkillDir, { recursive: true });
    fs.mkdirSync(path.dirname(opencodeRelayFile), { recursive: true });
    fs.mkdirSync(path.dirname(customRelayFile), { recursive: true });
    fs.writeFileSync(opencodeRelayFile, '// fake opencode relay\n');
    fs.writeFileSync(customRelayFile, '// fake custom relay\n');

    const roots = relayRoots({
      skillDir: fakeSkillDir,
      homeDir: path.join(tmp, 'empty-home'),
      env: { DELEGATE_SKILLS_DIR: envSkills },
    });

    assert.equal(roots.includes(path.resolve(siblingSkills)), true);
    assert.equal(roots.includes(path.resolve(envSkills)), true);

    const opencodeRelay = findRelayScript('opencode', { roots });
    assert.equal(opencodeRelay, opencodeRelayFile);
    assert.equal(findRelayScript('opencode-delegate', { roots }), opencodeRelayFile);
    assert.equal(findRelayScript('custom', { roots }), customRelayFile);

    const role = resolveRelayRole('main', { explicit: 'opencode-delegate' });
    assert.deepEqual(role, { implementer: 'opencode', lane: null });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatchRelay runs fake relay in --read-only mode and enforces readOnlyViolation and status checks', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-dispatch-'));
  const skillsRoot = path.join(base, 'skills');
  const fakeRelayDir = path.join(skillsRoot, 'fakemodel-delegate', 'scripts');
  const worktree = path.join(base, 'wt');
  const outDir = path.join(base, 'out');

  try {
    fs.mkdirSync(fakeRelayDir, { recursive: true });
    fs.mkdirSync(worktree, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const relayPath = path.join(fakeRelayDir, 'relay.mjs');
    fs.writeFileSync(relayPath, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      "if (args.includes('--help')) { console.log('--read-only --brief --cd --out-dir'); process.exit(0); }",
      "const outIdx = args.indexOf('--out-dir');",
      "const relayOut = args[outIdx + 1];",
      "const mode = process.env.FAKE_MODE || 'ok';",
      "const result = mode === 'violation'",
      "  ? { status: 'completed', readOnlyViolation: true, finalMessage: 'oops' }",
      "  : mode === 'failed'",
      "  ? { status: 'failed', readOnlyViolation: false, error: 'auth missing' }",
      "  : { status: 'completed', readOnlyViolation: false, finalMessage: '```json\\n{\"ok\":true}\\n```' };",
      "fs.writeFileSync(path.join(relayOut, 'result.json'), JSON.stringify(result));",
    ].join('\n'));

    const promptPath = path.join(outDir, 'brief.md');
    fs.writeFileSync(promptPath, 'Review this.');

    // Happy path
    process.env.FAKE_MODE = 'ok';
    const okRes = await dispatchRelay({
      role: 'fast',
      who: { implementer: 'fakemodel', lane: null },
      promptPath,
      worktree,
      outDir,
      roots: [skillsRoot],
    });
    assert.match(okRes.text, /"ok":true/);

    // Read-only violation fails loudly
    process.env.FAKE_MODE = 'violation';
    await assert.rejects(() => dispatchRelay({
      role: 'fast-violation',
      who: { implementer: 'fakemodel', lane: null },
      promptPath,
      worktree,
      outDir,
      roots: [skillsRoot],
    }), /read-only violation/);

    // Failed status fails loudly
    process.env.FAKE_MODE = 'failed';
    await assert.rejects(() => dispatchRelay({
      role: 'fast-failed',
      who: { implementer: 'fakemodel', lane: null },
      promptPath,
      worktree,
      outDir,
      roots: [skillsRoot],
    }), /status "failed"/);

    // Relay without --read-only is rejected
    const unsafeDir = path.join(skillsRoot, 'unsafe-delegate', 'scripts');
    fs.mkdirSync(unsafeDir, { recursive: true });
    fs.writeFileSync(path.join(unsafeDir, 'relay.mjs'), "console.log('--brief only');\n");
    await assert.rejects(() => dispatchRelay({
      role: 'main',
      who: { implementer: 'unsafe', lane: null },
      promptPath,
      worktree,
      outDir,
      roots: [skillsRoot],
    }), /no --read-only mode/);
  } finally {
    delete process.env.FAKE_MODE;
    fs.rmSync(base, { recursive: true, force: true });
  }
});
