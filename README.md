# code-review

Multi-lens adversarial code review skill and Antigravity plugin for **local code** and **GitHub pull requests**.

## Features

- **Dual-mode execution:** Works out of the box with native Antigravity subagents (`invoke_subagent`) — no external CLI setup or `bash`/`jq` required.
- **Flexible local targets:** Review `--working-tree` (staged + unstaged + untracked), `--staged`, `--base <ref>`, `--commit <sha>`, `--range <a..b>`, or `--files <paths...>` (even without git commits).
- **Dynamic Fast / Deep triage:** Automatically filters lockfiles, minified assets, and build artifacts (`triage.mjs`), routing small low-risk diffs through a fast single-pass review and larger or security-sensitive changes through parallel specialist lenses (`correctness`, `security`, `spec-tests`) + an adversarial verifier + a final arbiter.
- **Cross-lens deduplication:** Clusters overlapping findings across specialist lenses (`merge.mjs`) before adversarial verification.
- **GitHub PR support & stateless `--since-last`:** Supports `gh` CLI, `GITHUB_TOKEN`/`GH_TOKEN`, or public REST/`git` fallback; embeds `<!-- code-review:meta {"last_sha":"...","schema":"v2"} -->` for incremental reviews; emits GitHub alerts (`[!CAUTION]`, `[!WARNING]`, `[!NOTE]`) and ```` ```suggestion ```` blocks; and gracefully demotes unanchorable inline comments to the summary body to prevent `422` failures.
- **Security hardening:** Strips untrusted project agent configs (`.agents`, `.agent`, `.claude`, `.codex`, `.cursor`, `.gemini`, `.opencode`, `.mcp.json`, etc.) from disposable snapshots/worktrees, and blocks `--run-checks` on GitHub PR targets unless `--allow-untrusted-exec` is explicitly set.

## Quick Start

### Local review

```bash
node skills/code-review/scripts/review.mjs prepare --local --working-tree
```

Other local modes:

```bash
node skills/code-review/scripts/review.mjs prepare --local --staged
node skills/code-review/scripts/review.mjs prepare --local --base main
node skills/code-review/scripts/review.mjs prepare --local --commit HEAD
node skills/code-review/scripts/review.mjs prepare --local --files src/auth/
```

### GitHub PR review

```bash
node skills/code-review/scripts/review.mjs prepare https://github.com/owner/repo/pull/123 --dry-run
node skills/code-review/scripts/review.mjs prepare https://github.com/owner/repo/pull/123 --since-last
```

## Development & Tests

Requires Node 18+ and `git` (zero npm dependencies).

```bash
node --test test/local.test.mjs test/triage.test.mjs test/diff-render.test.mjs test/github.test.mjs
```

## License

[MIT](LICENSE)
