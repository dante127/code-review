# `code-review` Output & Comment Formats

This document defines the exact Markdown templates rendered by `scripts/lib/render.mjs` for both **GitHub Pull Requests** and **Local Code Reports**.

---

## 1. GitHub PR Comment Markers

Every GitHub PR review summary embeds two HTML comments so future runs (`--since-last`, duplicate-head guard, and Phase 2 `pr-shepherd`) operate **statelessly** from GitHub API data alone:

1. **Head & summary metadata marker:**
   ```html
   <!-- code-review head=<HEAD_SHA> mode=<fast|deep> agreed=<N> contested=<N> p0=<N> p1=<N> p2=<N> -->
   ```
2. **Stateless incremental metadata marker (parsed by `github.mjs` for `--since-last`):**
   ```html
   <!-- code-review:meta {"last_sha":"<HEAD_SHA>","schema":"v2"} -->
   ```
   - Must appear verbatim in the review summary body on a single line.
   - When `--since-last` is passed, `github.mjs` scans PR reviews/comments for the latest `<!-- code-review:meta {...} -->` JSON payload with `schema === "v2"`, extracts `last_sha`, verifies the commit is an ancestor of the current PR `head` (falling back to the PR base SHA if force-pushed/rebased), and scopes the review diff to `<last_sha>..<head>`.

3. **Inline finding marker (first line of each inline comment):**
   ```html
   <!-- code-review:<ID> status=<agreed|contested> severity=<blocking|non-blocking> level=<P0|P1|P2> -->
   ```

---

## 2. Severity Levels & GitHub Alerts

| Level | Rule | GitHub Alert |
| :--- | :--- | :--- |
| **P0** | `severity === "blocking"` and `axis === "security"` | `[!CAUTION]` |
| **P1** | `severity === "blocking"` and any other axis | `[!WARNING]` |
| **P2** | `severity === "non-blocking"` | `[!NOTE]` |

### Inline Comment Template (GitHub)

```markdown
<!-- code-review:M1 status=agreed severity=blocking level=P0 -->
> [!CAUTION]
> **P0, agreed (traced-in-code).** Session cookie lacks `HttpOnly`, allowing script access.

`src/auth/session.mjs:42`: `res.cookie('sid', token, { secure: true })` omits `httpOnly: true`. Any XSS payload can exfiltrate the session token.

Suggested: Set `httpOnly: true` on the cookie options.

```suggestion
res.cookie('sid', token, { secure: true, httpOnly: true })
```

_Confirmed by adversarial pass (`session.mjs:42` has no downstream header override)._
```

- ```` ```suggestion ```` blocks are emitted **only** when `suggested_patch` is present and the comment is anchored to an exact line range (`!snapped` and lines in the diff hunk).
- If `anchor()` snaps to a nearby line, a short note is appended: `_(anchored to nearest diff line; finding named L1-L2)_`.

---

## 3. GitHub Review Summary Body & Resilient Demotion

```markdown
<!-- code-review head=abc123... mode=deep agreed=2 contested=0 p0=1 p1=1 p2=0 -->
<!-- code-review:meta {"last_sha":"abc123...","schema":"v2"} -->
| Level | Count |
| --- | ---: |
| P0 | 1 |
| P1 | 1 |
| P2 | 0 |
| contested | 0 |

**code-review** (`deep` mode) on `abc1234` (range `base..head`).

<summary paragraph>

### Findings outside diff / unanchorable inline
- **P1 (agreed).** `src/legacy/helper.mjs:18-20` — <claim>. <evidence> *(Suggested: <recommendation>)*
```

**Resilient Posting Guarantee:**
- Before calling GitHub's Create Review API, every finding in `toPost` passes through `diff.mjs` `anchor(lineMap, finding)`.
- Any finding whose file is outside the diff, on a removed-only line, or outside commentable hunk boundaries is **demoted to the `Findings outside diff / unanchorable inline` section** of the summary body instead of being sent in `comments[]` (preventing GitHub `422 Unprocessable Entity` failures).
- If GitHub still returns 422 on `comments[]` (e.g., edge-case multi-line range), `github.mjs` retries posting with unaccepted inline items demoted into the summary body.

---

## 4. Local Code Report Format (`report.md`)

For `--local` runs, `renderLocalReport()` produces a human-scannable Markdown report with clickable `file:///` links (using forward slashes on Windows), grouped by severity (`P0` -> `P1` -> `P2`):

```markdown
# Local Code Review (`deep` mode)

- **Target:** Working tree snapshot (`feature/auth` -> `main`)
- **Snapshot Head:** `abc1234`
- **Triage:** `deep` (6 code files, 240 changed lines, risk triggers: `auth/session path`, `multi-file contract change`)
- **Counts:** P0: 1 | P1: 1 | P2: 0 (Contested: 0)

## Summary
<summary>

## Findings

### [P0] Session cookie lacks HttpOnly (`agreed`, `traced-in-code`)
- **Location:** [src/auth/session.mjs:42-46](file:///d:/repo/src/auth/session.mjs#L42-L46)
- **Claim:** ...
- **Evidence:** ...
- **Recommendation:** ...
- **Debate Note:** ...
```
