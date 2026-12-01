---
name: code-review
description: >-
  Multi-lens adversarial code review for local code (working tree, staged, commits,
  ranges, or specific files) and GitHub code (PRs, commits, compare URLs, branches/trees,
  and files), with dynamic Fast/Deep triage, cross-lens deduplication, stateless
  incremental --since-last PR reviews, resilient GitHub posting, and optional
  delegate-skills relay execution. Use for any local or GitHub code review request.
license: MIT
compatibility: Requires Node 18+ and git. GitHub PR posting requires `gh` CLI authenticated or `GITHUB_TOKEN`/`GH_TOKEN`; read-only public GitHub reviews work without `gh`.
metadata:
  version: 2.0.0
---

# Code Review (`v2`)

You are the **review orchestrator**. You coordinate deterministic preparation, dynamic Fast/Deep triage, parallel subagent review lenses, adversarial verification, validation, and final reporting or GitHub posting.

- Never modify or commit the user's source code during a review unless the user explicitly asks you to fix verified findings afterward.
- Never run project tests/checks on an untrusted GitHub PR unless the user explicitly passes `--allow-untrusted-exec`.
- `<skill-dir>` is the folder containing this `SKILL.md`.

---

## Quick Start & Modes

| User Intent | Command |
| :--- | :--- |
| Review local working tree (staged + unstaged + untracked) | `node "<skill-dir>/scripts/review.mjs" prepare --local --working-tree` |
| Review only staged changes | `node "<skill-dir>/scripts/review.mjs" prepare --local --staged` |
| Review branch diff against base (`main`/`master`) | `node "<skill-dir>/scripts/review.mjs" prepare --local --base <ref>` |
| Review a local commit or commit range | `node "<skill-dir>/scripts/review.mjs" prepare --local --commit <sha>` or `--range <a..b>` |
| Audit specific local files/dirs (no diff required) | `node "<skill-dir>/scripts/review.mjs" prepare --local --files src/auth/ src/db.mjs` |
| Run local checks/tests as ground-truth context | Add `--run-checks` (local only, or `--allow-untrusted-exec` for PRs) |
| Review a GitHub PR (dry-run / print only) | `node "<skill-dir>/scripts/review.mjs" prepare <pr-url-or-num> --dry-run` |
| Review & post to a GitHub PR | `node "<skill-dir>/scripts/review.mjs" prepare <pr-url-or-num>` (then `post`) |
| Incremental PR review since last `code-review` | Add `--since-last` |
| Review a GitHub commit or compare URL | `node "<skill-dir>/scripts/review.mjs" prepare https://github.com/o/r/commit/<sha>` or `.../compare/a...b` |
| Audit a GitHub branch, subfolder, or file URL | `node "<skill-dir>/scripts/review.mjs" prepare https://github.com/o/r/tree/<ref>/<dir>` or `.../blob/<ref>/<file>` |
| Run end-to-end via external `delegate-skills` relays | `node "<skill-dir>/scripts/review.mjs" run <target-and-flags> --main <relay> [--debate <relay>] [--post]` |

---

## Step-by-Step Orchestration (Native Antigravity Mode)

### 1. Prepare & Triage
Run `prepare`:

```bash
node "<skill-dir>/scripts/review.mjs" prepare <target-and-flags>
```

`prepare` performs:
1. Creates an isolated snapshot/worktree (for `--local` or GitHub PRs) or scopes `--files` safely.
2. Sanitizes untrusted agent configs (`.agents`, `.agent`, `.claude`, `.codex`, `.cursor`, `.gemini`, `.opencode`, `opencode.json*`, `.mcp.json`, `.pi`, `.grok`, `.vscode/mcp.json`) from disposable clones/snapshots.
3. Filters lockfiles, build artifacts, and minified noise (`triage.mjs`), discovers repo standards/check commands, and scores risk to pick **`fast`** vs **`deep`** mode (override with `--mode fast|deep`).
4. Writes `<outDir>/context.json` and ready-to-run prompt files under `<outDir>/prompts/`, then prints a compact JSON summary on stdout (`outDir`, `mode`, `worktree`, `prompts`, `stats`).

If `prepare` exits with code `3`, the PR head SHA already has a `code-review` summary (use `--force` or `--since-last` if the user wants another pass).

### 2. Execute Review Passes

Read `<outDir>/context.json` (or stdout from `prepare`) to check `mode`:

#### A. Fast Path (`mode === "fast"`)
Triggered for small, low-risk diffs (e.g., <= 3 code files, <= 120 changed lines, no security-sensitive paths or dependency/schema changes):
1. Spawn **one** read-only subagent (`invoke_subagent`, `TypeName: "research"` or `"self"` with strict read-only instructions) using the prompt at `<outDir>/prompts/fast-reviewer.md`.
2. Save the subagent's JSON output to `<outDir>/fast.json`.
3. Synthesize and validate the final document:
   ```bash
   node "<skill-dir>/scripts/review.mjs" finalize --out-dir "<outDir>" --fast "<outDir>/fast.json"
   ```

#### B. Deep Path (`mode === "deep"`)
Triggered for larger diffs, multi-file contract changes, security-sensitive paths (`auth`, `crypto`, `db`, `migrations`, `webhooks`, CI/permissions), or `--files` audits:
1. **Parallel Specialist Lenses:** Spawn up to 3 read-only subagents **in parallel** (`invoke_subagent`), passing each its prepared prompt:
   - `<outDir>/prompts/lens-correctness.md` -> save JSON to `<outDir>/lens-correctness.json`
   - `<outDir>/prompts/lens-security.md` -> save JSON to `<outDir>/lens-security.json`
   - `<outDir>/prompts/lens-spec-tests.md` -> save JSON to `<outDir>/lens-spec-tests.json`
2. **Merge & Deduplicate:** Cluster overlapping findings across lenses and drop sub-threshold items (`--min-confidence`, default `0.5`):
   ```bash
   node "<skill-dir>/scripts/review.mjs" merge --out-dir "<outDir>" "<outDir>/lens-correctness.json" "<outDir>/lens-security.json" "<outDir>/lens-spec-tests.json"
   ```
   This writes `<outDir>/merged.json` and `<outDir>/prompts/debate-verifier.md` (with `M1`, `M2`, ... populated).
   *(If `merged.json` has `0` findings and the user did not request an adversarial gap sweep, you may still run `debate-verifier.md` once on high-risk diffs or skip straight to `finalize --empty` when low/medium risk.)*
3. **Adversarial Verification:** Spawn a read-only `debate-verifier` subagent using `<outDir>/prompts/debate-verifier.md` -> save JSON to `<outDir>/debate.json`.
4. **Final Arbiter:** Prepare the arbiter prompt and validate `debate.json`:
   ```bash
   node "<skill-dir>/scripts/review.mjs" prepare-arbiter --out-dir "<outDir>" --debate "<outDir>/debate.json"
   ```
   Spawn a read-only `final-arbiter` subagent using `<outDir>/prompts/final-arbiter.md` -> save JSON to `<outDir>/final.json`.
   Validate `final.json`:
   ```bash
   node "<skill-dir>/scripts/review.mjs" validate --out-dir "<outDir>" --final "<outDir>/final.json"
   ```

### 3. Render & Deliver

1. Render the final output (`report.md` for local, `review.json` + summary/inline comments for GitHub):
   ```bash
   node "<skill-dir>/scripts/review.mjs" render --out-dir "<outDir>"
   ```
2. **For Local Reviews:** Read `<outDir>/report.md` and present the findings to the user with clickable `file:///` links. Ask if they want you to fix any verified blockers (never edit without permission). Then remove the temporary snapshot:
   ```bash
   node "<skill-dir>/scripts/review.mjs" cleanup --out-dir "<outDir>"
   ```
3. **For GitHub PRs (`--dry-run`):** Present the rendered summary and inline comments from `<outDir>/rendered.json` without posting, then clean up the temporary worktree:
   ```bash
   node "<skill-dir>/scripts/review.mjs" cleanup --out-dir "<outDir>"
   ```
4. **For GitHub PRs (live post):**
   ```bash
   node "<skill-dir>/scripts/review.mjs" post --out-dir "<outDir>"
   ```
   `post` pre-validates every inline anchor via `diff.mjs`, gracefully demotes unanchorable findings to the summary body (preventing 422 errors), embeds `<!-- code-review:meta {"last_sha":"...","schema":"v2"} -->` for future `--since-last` runs, automatically cleans up the temporary worktree (unless `--keep` was passed), and prints the posted review URL. *(Note: `post` is only valid for PR targets; `/commit/`, `/compare/`, `/tree/`, and `/blob/` targets produce local `report.md` + `rendered.json` only.)*

---

## Optional External CLI Relay Mode (`delegate-skills`)

By default, you orchestrate reviews in **Native Antigravity Mode** above with zero external CLI setup. When you want cross-vendor CLI debates via installed `delegate-skills` relays (e.g., `opencode`, `claude`, `codex`, `copilot`), use `run`:

```bash
node "<skill-dir>/scripts/review.mjs" run --local --working-tree --main opencode --debate copilot
node "<skill-dir>/scripts/review.mjs" run https://github.com/owner/repo/pull/123 --main claude --debate codex --post
```

`run` automatically prepares the sanitized snapshot, dispatches all passes with `--read-only` (failing loudly on any `readOnlyViolation`), runs `merge` / `prepare-arbiter` / `validate` / `render` (and optional `post`), and cleans up temporary checkouts. If `--main`/`--debate` are omitted, it resolves `review-main` and `review-debate` fleet lanes from `delegate-setup`.
