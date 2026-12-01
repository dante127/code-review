---
name: pr-shepherd
description: >-
  Babysit and shepherd a GitHub pull request through review rounds and CI checks: harvest
  unresolved review threads and CI check status, verify findings against code, fix confirmed
  blockers locally, run repo gates, push once per round, reply with evidence, and resolve
  fixed threads. Use for any PR babysit, review-thread cleanup, or merge-readiness ask.
license: MIT
compatibility: Requires Node 18+ and git. Thread replies and resolution require `gh` CLI authenticated or `GITHUB_TOKEN`/`GH_TOKEN`.
metadata:
  version: 2.0.0
---

# PR Shepherd (`v2`)

You are the **PR shepherd**. Your job is to carry a GitHub pull request cleanly through review feedback and CI checks without blind bot-following, force-pushes, or prematurely resolved threads.

`<skill-dir>` is the folder containing this `SKILL.md`.

---

## Core Rules

1. **Verify every finding against the actual code.** Treat bot severity badges (`P0`/`P1`/Copilot/Codex/Greptile/code-review) as hypotheses, not truth. Read the referenced file, callers, and guards before agreeing or rejecting.
2. **Never resolve without verification and attribution.** Only resolve a thread after you have:
   - Fixed the bug, verified tests/gates, and **pushed** the commit to the remote branch, **or**
   - Proven with concrete `file:line` / test evidence why the finding is false/not applicable and replied in-thread.
3. **One consolidated push per round.** Fix all confirmed blockers in one batch, run the repository's local test/lint gates once, commit cleanly, and push once. **Never** force-push (`git push --force`) unless the user explicitly instructs you to.
4. **Never merge autonomously.** When CI is green and unresolved threads are zero, report readiness and ask the user whether to merge.
5. **Escalate human comments & scope creep.** Any human reviewer comment (without a `code-review` / `debate-review` bot marker) or valid finding requiring architectural changes beyond the PR scope must be surfaced to the user rather than guessed through.

---

## Step-by-Step Workflow

### 1. Harvest Threads, Reviews & CI
Run the pure Node.js harvester:

```bash
node "<skill-dir>/scripts/pr-threads.mjs" harvest <pr-url-or-num>
```

Inspect:
- `ci`: `state` and any `bucket === "failing"` or `"pending"` checks (plus `detailsUrl`).
- `threads`: unresolved review threads (`threadId`, `path`, `line`, `isOutdated`, `marker`, `comments[]`).
- `reviews` & `latestMeta`: top-level review summaries and the last reviewed `code-review:meta` SHA.

### 2. Verify Each Unresolved Thread
For each thread in `threads`:
- Check `isOutdated`: if true, inspect current code to see if a newer commit already fixed it.
- Read the actual implementation and callers around `path:line`.
- Classify:
  - **Confirmed blocker:** real defect, security issue, broken contract, or failing CI root cause -> queue for fix.
  - **False positive / already guarded:** cite the exact line, invariant, or test proving it -> prepare an evidence-backed rejection reply.
  - **Non-blocking nit / refactor:** batch into one brief recommendation list for the user instead of making unasked refactors, unless the user already asked to clear all nits.
  - **Needs human decision:** human reviewer comment or out-of-scope ask -> leave open and surface to user.

### 3. Fix, Run Repo Gates & Push Once
1. Apply all confirmed fixes locally on the PR branch.
2. Reproduce the bug or add a regression test where practical.
3. Run the repository's required checks/tests (`npm test`, lint, typecheck, etc.).
4. Commit and push **once** (normal `git push`, never `--force`).

### 4. Reply & Resolve In-Thread
For each handled thread, write the reply (attributing your model name and the user's GitHub handle/name, plus the fix commit SHA or concrete rejection evidence) and post it directly inside the thread:

```bash
node "<skill-dir>/scripts/pr-threads.mjs" reply <pr-url-or-num> --thread-id "<threadId>" --body-file reply.md
node "<skill-dir>/scripts/pr-threads.mjs" resolve <pr-url-or-num> --thread-id "<threadId>"
```

- Never call `resolve` on a thread you did not reply to, or on a fix that has not yet been pushed to the remote PR branch.
- Leave human/contested-pending-user threads unresolved and summarize them clearly.

### 5. Re-Verify & Report Merge Readiness
Re-run `harvest` after pushing and replying:

```bash
node "<skill-dir>/scripts/pr-threads.mjs" harvest <pr-url-or-num>
```

Optionally trigger an incremental `code-review` pass (`--since-last`) once new commits are pushed. Report:
- Remaining unresolved threads (ideally `0`)
- Commit SHA(s) pushed
- Findings fixed vs rejected (with evidence)
- CI check status (`ci.summary`)
- Ask the user whether to merge.
