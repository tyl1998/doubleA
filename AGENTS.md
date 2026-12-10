# AGENTS.md

## Highest priority: do not build your own tools to "verify"

**When changing code, do not stand up extra measurement / verification tooling just to "see it with your own eyes".** Typical anti-patterns:

- For a frontend visual issue, installing or probing a browser-automation CLI, writing CDP scripts, or sweeping across viewports;
- Writing one-off probe scripts, throwaway HTML / test pages to measure layout or widths, or running matrix experiments;
- Repeatedly running several rounds of the same kind of experiment to "confirm the same conclusion".

When **insufficient information** is the premise that makes this tempting, **ask the user first** — do not start building tools.

### If such an action is genuinely needed, confirm first

If it really is needed (for example, a defect is only visible when running), **first explain the following to the user and get their consent**:

1. What I am going to do (run a browser / start a service / write a temporary script);
2. Why reading the code or the existing scripts cannot answer this question;
3. Roughly how long it will take.

Without confirmation, do not: install new dependencies or global CLIs, add temporary scripts that are left in the repo, or hold ports / processes for a long time.

### What to do instead

- If one pass of reading code or one measurement can answer it, do not run an experiment matrix;
- Prefer reusing the repo's **existing** verification scripts (`pnpm verify:*`) and tools; do not build a parallel set;
- When a requirement or a symptom description is ambiguous, **clarify the intent first** rather than guessing and trying a few rounds;
- Once the conclusion already follows from the evidence at hand, **stop and start implementing** — do not keep adding measurements.

## Repository conventions

- Run commands with Node 22 (`.nvmrc`): `export PATH="$PATH:/Users/along/.nvm/versions/node/v22.23.3/bin"`.
- Local dev login (this machine's dev stack): `admin / admin123` (and `member / admin123`).
- After editing files, run `eslint` on the changed files; after changing source, run the matching `pnpm verify:*`.
- `curl` against localhost must always include `--noproxy '*'`.
- Do not proactively run full regressions / end-to-end tests (user decision: manual E2E).
- Commit only when the user explicitly asks.

## Sandbox artifacts change = re-run `release:build` and swap `release.json`

v2 no longer runs layer images by tag: the control plane reads digests from `release.json`
(`deploy/release.json` or `SANDBOX_RELEASE_FILE`), and `sandbox-host` pulls those digests. The v1
`pnpm sandbox:build` / `SANDBOX_IMAGE` path and `infra/sandbox/toolkit/` were removed in P1-25e-4.

When `base` / `toolbox` / `agent` / a `runtime` / `sandbox-host` / `sandbox-builder` changes:

1. Re-run `pnpm release:build` (optionally `--dry-run` first); it rebuilds only artifacts whose
   `inputsHash` changed and writes new digests into `release.json`.
2. Sign / distribute the new `release.json` as the deployment expects, then roll the affected
   roles with `deploy/scripts/rollout.sh` (or `up.sh --role ...` on a fresh node).
3. `sandbox-host` pulls the new `{repo}@{digest}` before reporting `ready=true`; the control plane
   only schedules hosts whose heartbeat matches the requested runtime digest.
4. Sweep stale references only if the artifact repo/tag policy changed — digests in `release.json`
   are authoritative, not tags in docs.

`infra/sandbox/versions.mjs` now only supplies build inputs (base/toolbox/agent versions, runtime
matrix, sidecar refs). Changing it still requires a `release:build`; there is no `.env` tag to sync.

## Local dev: what to restart after a change

- **Frontend only**: no restart. Vite HMR; just refresh the page.
- **Backend / Prisma / shared contract**: add + apply a migration
  (`pnpm --filter @doubulea/backend db:deploy`) and **restart the backend once**. `tsx watch`
  does not reliably reload `generated/prisma` or a changed migration set:
  `bash infra/scripts/dev-stop.sh && bash infra/scripts/dev-run.sh`.
  If the stack was started by an Agent Manager setup script, keep that parent shell alive
  (or start the same command as a persistent background process); a bare `dev-run.sh` whose
  parent shell exits can take the background services with it.
- **Sandbox artifacts** (`infra/sandbox/agent/tools/gen-models.mjs`, `base` / `toolbox` / `agent` /
  `runtime` / `sandbox-host` / `sandbox-builder`): **a backend restart is not enough**. Re-run
  `pnpm release:build` and swap `release.json`; `sandbox-host` materializes the new artifact
  digests at startup and recycles existing containers when their `doubulea.agent` / `doubulea.base`
  labels no longer match. Existing containers keep the old baked files until that recycle.
- **Model limits belong to the model pool, not migrations**: `models.max_output_tokens` /
  `max_context` / capability flags are admin configuration. Migrations only add columns; never
  backfill a specific model's numeric limit (that turns a one-off rescue into every environment's
  default). Set it through the model form / `PATCH /api/models/:id`.

## i18n — every new string is a key, never a literal (P1-23)

The platform ships zh + en. **Any user-visible text added or changed by a batch must go through i18n in the same batch** — it is not a "later cleanup" step.

- **Backend `AppError` messages**: always `appMsg('app.mNNN', { p0, p1 })`, never a template literal with Chinese. A new message needs **three places**: the template in `shared/src/appMessages.ts`, the zh text in `shared/src/i18n/messages.zh.ts`, and the en text in `shared/src/i18n/messages.en.ts`. `pnpm verify:i18n` K1/K2 fails otherwise.
- **zod validation messages**: always `validationMessage('validation.<area>.<name>', { max })` (also zh + en dictionaries), never a literal.
- **Frontend**: `translate(locale, '<key>')` / `useFeedback()`; no bare Chinese in components, and no raw `message.success` / `notification.error` (only `app/feedback.ts`).
- **Exception**: domain sub-codes go in `AppError.data.code` (e.g. `SKILL_*`), never into the closed `ERROR_CODES` enum — that would force new `error.<CODE>` keys everywhere and status mapping.
- **Self-check before reporting a batch done**: `pnpm verify:i18n` must be **0 failures**, and the zh/en dictionaries must stay key-for-key aligned (missed translations are a compile error via `Record<MessageKey, string>`).