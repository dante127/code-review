# `code-review` JSON Contracts (`v2`)

Four JSON documents flow through a `code-review` run. Every reviewer pass emits **only** one fenced ```` ```json ```` block matching its schema. `scripts/review.mjs` validates each stage before advancing so malformed outputs fail early and nothing broken is posted.

Keep the numbered `## 1.`, `## 2.`, `## 3.` headings intact if automated prompt-injection helpers slice sections by heading.

---

## 1. `code-review.findings.v2` — Fast Reviewer & Specialist Lenses

Produced by `fast-reviewer`, `lens-correctness`, `lens-security`, and `lens-spec-tests`.

```json
{
  "schema": "code-review.findings.v2",
  "head": "<head sha or snapshot id>",
  "lens": "fast | correctness | security | spec-tests",
  "verdict": "approve | needs-attention",
  "summary": "One-paragraph assessment of the reviewed surface on this lens.",
  "findings": [
    {
      "id": "F1",
      "file": "src/auth/session.mjs",
      "line_start": 42,
      "line_end": 46,
      "severity": "blocking | non-blocking",
      "axis": "correctness | security | spec | standards | tests | docs",
      "claim": "One-sentence statement of the defect.",
      "evidence": "Trigger (input/state/timing/config), wrong result, and quoted file:line.",
      "recommendation": "Concrete, minimal fix.",
      "verification": "verified-by-test | traced-in-code | inferred",
      "confidence": 0.85,
      "suggested_patch": "optional exact replacement lines for line_start..line_end"
    }
  ]
}
```

### Field Rules
- **`id`**: Unique within the single lens document (`F1`, `F2`, ...). `merge.mjs` normalizes and assigns stable merged IDs (`M1`, `M2`, ...) across lenses before the debate pass.
- **`file`**: Repo-relative POSIX path (`a/b/c.js`, no leading `./` or `/`).
- **`line_start` / `line_end`**: 1-based positive integers (`line_end >= line_start`) anchored to the new/current file version. For deleted code, anchor to the nearest surviving line in the diff hunk and explain in `evidence`.
- **`severity`**:
  - `blocking`: Ships a defect, security/auth/data-loss exposure, spec contract violation, migration hazard, or failing check.
  - `non-blocking`: Real improvement that does not break correctness/security (e.g., defensive check, test gap, doc drift).
- **`verification`**:
  - `verified-by-test`: Confirmed by executing a test, check, or reproduction command.
  - `traced-in-code`: Traced concretely through read source files and callers.
  - `inferred`: Plausible failure mode dependent on runtime state not fully verified locally.
- **`confidence`**: Number in `[0, 1]`. Findings below `min_confidence` (default `0.5`) are dropped before merge/debate.
- **`suggested_patch`** *(optional)*: Exact replacement text for `line_start..line_end` (only when a localized 1–5 line replacement is unambiguous; omit otherwise).

---

## 2. `code-review.debate.v2` — Adversarial Verifier

Produced by `debate-verifier` in **Deep Path** runs after `merge.mjs` clusters and deduplicates the lens findings (`M1`, `M2`, ...).

```json
{
  "schema": "code-review.debate.v2",
  "head": "<same head sha or snapshot id>",
  "verdicts": [
    {
      "id": "M1",
      "verdict": "confirm | refute | downgrade",
      "reason": "One sentence explaining why the finding holds, collapses, or was overstated.",
      "evidence": "file:line, quoted code, invariant, or command output"
    }
  ],
  "duplicate_groups": [
    {
      "canonical_id": "M1",
      "duplicate_ids": ["M4"],
      "reason": "Same root cause in session.mjs:42-46."
    }
  ],
  "new_findings": [
    {
      "id": "D1",
      "file": "src/auth/session.mjs",
      "line_start": 70,
      "line_end": 74,
      "severity": "blocking",
      "axis": "security",
      "claim": "One-sentence statement of a missed blocking defect.",
      "evidence": "Concrete trigger and wrong result.",
      "recommendation": "Concrete fix.",
      "verification": "traced-in-code",
      "confidence": 0.85
    }
  ]
}
```

### Field Rules
- Every merged `M*` finding receives **exactly one** verdict (`confirm`, `refute`, or `downgrade`). Any missing `M*` id defaults to `confirm` (`"no objection"`).
- `refute` requires concrete code/invariant/test evidence. A bare objection without evidence is downgraded to `downgrade`.
- `duplicate_groups` *(optional)*: Allows the verifier to flag semantic duplicates that line-proximity clustering did not collapse.
- `new_findings` (`D1`, `D2`, ...): Gap sweep for **blocking** issues missed by all lenses (`min_confidence` applies). Expected to be `[]` on most runs.

---

## 3. `code-review.final.v2` — Final Arbiter & Output Contract

Produced by `final-arbiter` (Deep Path) or synthesized directly by `review.mjs` from `fast-reviewer` output (Fast Path).

```json
{
  "schema": "code-review.final.v2",
  "head": "<same head sha or snapshot id>",
  "mode": "fast | deep",
  "summary": "Concise ship/no-ship read after review (under 150 words).",
  "findings": [
    {
      "id": "M1",
      "status": "agreed | contested | withdrawn",
      "severity": "blocking | non-blocking",
      "axis": "correctness | security | spec | standards | tests | docs",
      "file": "src/auth/session.mjs",
      "line_start": 42,
      "line_end": 46,
      "claim": "Matter-of-fact statement for the final reader.",
      "evidence": "Trigger, wrong result, and code citation.",
      "recommendation": "Concrete fix.",
      "verification": "verified-by-test | traced-in-code | inferred",
      "confidence": 0.85,
      "suggested_patch": "optional exact replacement lines",
      "debate_note": "One sentence summarizing challenge outcome (or fast-path note)."
    }
  ]
}
```

### Status Rules
- **`agreed`**: Confirmed (or fast-path accepted, or downgraded severity accepted). Published in final output.
- **`contested`**: `M*` finding refuted by the verifier, but held by the arbiter with positive counter-evidence. Published with `[contested]` tag unless `--contested drop`.
- **`withdrawn`**: Refutation accepted or `D*` rejected/deduplicated. Never posted; preserved in `run.json` for auditability.
- `D*` findings can only resolve to `agreed` or `withdrawn` (never `contested`).

---

## 4. `code-review.context.v2` & `code-review.run.v2`

- `context.json` (`code-review.context.v2`): Emitted by `review.mjs prepare`. Contains target metadata, base/head SHAs, triage decision (`fast` vs `deep`), filtered file inventory, omitted noise files, discovered repo checks/standards, existing PR review threads (for deduplication), and paths to prepared prompts.
- `run.json` (`code-review.run.v2`): Maintained by `review.mjs` across `prepare`, `merge`, `validate`, `render`, and `post`. Stores inputs, timings, all stage documents, anchored vs demoted comments, and GitHub post response.
