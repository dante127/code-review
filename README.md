# code-review

Multi-lens adversarial code review and PR shepherding plugin for Antigravity, supporting **local code** and **GitHub code** (PRs, commits, compare URLs, branches/trees, and files).

## Skills

| Skill | Purpose |
| :--- | :--- |
| [`code-review`](skills/code-review/SKILL.md) | Dynamic Fast/Deep multi-lens adversarial review for local changes and GitHub URLs, with cross-lens deduplication, stateless `--since-last`, resilient PR posting, and optional `delegate-skills` relay execution. |
| [`pr-shepherd`](skills/pr-shepherd/SKILL.md) | Pure Node.js PR babysitter (`pr-threads.mjs`): harvests unresolved review threads and CI check rollup, verifies every finding against code, pushes consolidated fixes once, replies with evidence, and resolves closed threads. |

## Features

- **Dual-mode execution:** Works out of the box with native Antigravity subagents (`invoke_subagent`) — no external CLI setup or `bash`/`jq` required. Optionally dispatches through `delegate-skills` CLI relays via `review.mjs run --main <relay> --debate <relay>`.
- **Flexible local targets:** Review `--working-tree` (staged + unstaged + untracked), `--staged`, `--base <ref>`, `--commit <sha>`, `--range <a..b>`, or `--files <paths...>` (even without git commits).
- **Extended GitHub targets:** Review PRs (`/pull/<n>` or `#<n>`), commits (`/commit/<sha>`), compare diffs (`/compare/a...b`), and branch/directory/file audits (`/tree/<ref>/<path>`, `/blob/<ref>/<file>`).
- **Dynamic Fast / Deep triage:** Filters lockfiles, minified assets, and build artifacts (`triage.mjs`), routing small low-risk diffs through a fast single-pass review and larger or security-sensitive changes through parallel specialist lenses (`correctness`, `security`, `spec-tests`) + adversarial verifier + final arbiter.
- **Cross-lens deduplication & stateless `--since-last`:** Clusters overlapping findings (`merge.mjs`); embeds `<!-- code-review:meta {"last_sha":"...","schema":"v2"} -->`; emits GitHub alerts (`[!CAUTION]`, `[!WARNING]`, `[!NOTE]`) and ```` ```suggestion ```` blocks; and demotes unanchorable inline comments to prevent `422` errors.
- **Security hardening:** Strips untrusted project agent configs (`.agents`, `.agent`, `.claude`, `.codex`, `.cursor`, `.gemini`, `.opencode`, `.mcp.json`, etc.) from disposable snapshots/worktrees, and blocks `--run-checks` on remote GitHub targets unless `--allow-untrusted-exec` is explicitly set.

## Quick Start

### Local & GitHub review (`code-review`)

```bash
node skills/code-review/scripts/review.mjs prepare --local --working-tree
node skills/code-review/scripts/review.mjs prepare --local --files src/auth/
node skills/code-review/scripts/review.mjs prepare https://github.com/owner/repo/pull/123 --dry-run
node skills/code-review/scripts/review.mjs prepare https://github.com/owner/repo/commit/<sha>
node skills/code-review/scripts/review.mjs run --local --working-tree --main opencode --debate copilot
```

### PR thread & CI shepherding (`pr-shepherd`)

```bash
node skills/pr-shepherd/scripts/pr-threads.mjs harvest https://github.com/owner/repo/pull/123
node skills/pr-shepherd/scripts/pr-threads.mjs reply 123 --thread-id PRRT_... --body-file reply.md
node skills/pr-shepherd/scripts/pr-threads.mjs resolve 123 --thread-id PRRT_...
```

## Development & Tests

Requires Node 18+ and `git` (zero npm dependencies).

```bash
node --test test/local.test.mjs test/triage.test.mjs test/diff-render.test.mjs test/github.test.mjs test/pr-shepherd.test.mjs test/dispatch.test.mjs
```

## License

[MIT](LICENSE)
