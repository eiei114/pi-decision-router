# Changelog

## [0.3.17] - 2026-12-29

### Changed

- Dependabot: chore(deps-dev): bump the npm-dependencies group across 1 directory with 2 updates (#38).

## [0.3.16] - 2026-12-22

### Changed

- Dependabot: chore(deps-dev): bump the pi-sdk group across 1 directory with 4 updates (#32).

## [0.3.15] - 2026-12-16

### Changed

- Add a `Child process environment` section to `docs/usage.md` covering the five child-process controls (`PI_DECISION_ROUTER_CHILD`, `PI_DECISION_ROUTER_MODEL`, `PI_DECISION_ROUTER_PROVIDER`, `PI_DECISION_ROUTER_PI_BIN`, `PI_DECISION_ROUTER_TIMEOUT_MS`) with their defaults and effects, worded to match the README environment table. The section cross-references that table and the already-documented `PI_DECISION_ROUTER_MAX_CONTEXT_CHARS` row instead of redefining them. No code, command, setting or default changed; `README.md`, `lib/config.ts`, `lib/router.ts` and `extensions/index.ts` are untouched, and the published tarball only gains docs text.

## [0.3.14] - 2026-12-16

### Fixed

- `contextExcerpt` now trims the child context on a code-point boundary: the retained text is still capped at `maxChars` UTF-16 units (12,000 by default), but if the first retained unit is a low surrogate it is dropped, so the excerpt sent to the child decision agent never starts with a lone surrogate split from an emoji or other non-BMP character. The session slice (last 12 entries), line joins and the `catch` fallback are unchanged. No command, setting or default changed.

## [0.3.13] - 2026-12-14

### Changed

- The automated-decision notice now bounds the model-supplied parts of each answer line: whitespace and control characters in `label`, `value` and `reason` collapse to a single space, so a newline or a chatty justification keeps the notice at exactly one line per answer, and a `reason` longer than 160 code points (`DECISION_REASON_MAX_CODE_POINTS`) is cut on a code-point boundary with a trailing `…`, so a surrogate pair is never split. `id` and `source` stay verbatim because they are local and bounded by construction. Answer order, the `Automated decision (<source>):` header, the `mixed:`/`child-agent`/`fallback` source labelling, the per-answer `[source]` label and the tool `details` payload are unchanged. Bounding happens in the formatter only: the JSONL audit event still records the full unstripped `answers`, so the long reason stays on disk for a reviewer. No command, setting or default changed.

## [0.3.12] - 2026-12-14

### Changed

- `resolvePiCommand` now memoizes the resolved spawn plan per override key in module scope, so repeated decisions with an unset `piBin` no longer spawn `where.exe`/`which` on every call. An unset override has its own key, so a config change or a session with a different `PI_BIN` resolves freshly; injectable lookup and `resetPiCommandCache()` let tests stay independent of the ambient `PATH`. A failed lookup is deliberately not cached, so a later successful lookup still discovers `pi`. Plan values (`command`, `argsPrefix`, `shell: false`, `source`), the no-shell guarantee and the `fallback-command` shape are unchanged for explicit, discovered, sibling-shim and fallback cases. No command, setting or default changed.

## [0.3.11] - 2026-12-13

### Changed

- `readAuditTail` now reads a bounded window from the end of the audit log (128 KiB, doubling up to a 4 MiB ceiling) instead of loading and splitting the whole file, so `/decision-router-log` stays responsive on a long-lived install that never rotates its JSONL log. The last `count` non-empty lines are unchanged for logs that fit the first window; `count <= 0`, non-finite counts, a missing/unreadable file and the file-handle cleanup keep their existing behaviour. A single record larger than the window ceiling is returned alone rather than dropped. No command, setting, default or public tool shape changed.

## [0.3.10] - 2026-12-08

### Changed

- Add the two README sections the extension template requires: `## Quick start` (install, then `/decision-router-status` to confirm the router is `ON` and `/decision-router-toggle` with Enter to switch it) and `## Package contents` (the paths `package.json` `files` publishes, one line each). No command, setting, default or behaviour changed; the published tarball only gains README text.

## [0.3.9] - 2026-12-07

### Changed

- Verify compatibility with Pi SDK 1.8.0 and update the development/test pins from 1.7.0. The 1.8.0 release makes `getShellConfig()` return `commandTransport: "env"` for Git Bash and other `bash.exe` on Windows, so the command moves into the environment variable named by the new `SHELL_COMMAND_ENV_VAR` export instead of after `args`; it changes where `SessionManager.open(path)` without `sessionDir` stores new sessions; and it renames OpenRouter's chat-completions image API `openrouter-images` → `openrouter-chat-images`. This package calls none of them: `lib/child-agent.ts` resolves the child Pi executable itself and spawns it with `shell: false`, the extension's only session access is `ctx.sessionManager.getBranch()`, and no `models.json` or OpenRouter image API is used. Public peer dependency ranges remain unchanged.
- Sync `docs/pi-sdk-compatibility.md` with the 1.8.0 wave and re-record `docs/verification/pi-sdk-smoke.json` from the harness run against the verified pins.

## [0.3.8] - 2026-12-07

### Changed

- The decision tool result text now states which path produced each answer (`[child-agent]` or `[fallback]`) on its own line, and a batch that used both paths is headed `Automated decision (mixed: 1 child-agent, 1 fallback):` with the real counts instead of labelling the whole batch `fallback`. An all-child batch still prints `child-agent` and an all-fallback batch still prints `fallback`, so uniform batches stay distinguishable. Answer ordering, the `id`/`label`/`value`/`reason` content, the `Automated decision …` prefix, the tool `details` payload and the JSONL audit event are unchanged.

## [0.3.7] - 2026-12-05

### Fixed

- `parseChildAnswers` now matches child answers to questions by the echoed `id` instead of array position, so a child that answers in a different order no longer loses its decisions to the deterministic fallback. Answers without ids still match positionally, an answer whose id matches no question is never applied to a different question, and option validation, `allowOther`, `multiSelect`, confidence defaults/clamping and the incomplete-answer error are unchanged. The child system prompt now asks for one answer per question keyed by its id.

## [0.3.6] - 2026-12-04

### Fixed

- `readAuditTail` now treats a non-positive or non-finite `count` as zero lines and returns `[]` without reading the audit log. Previously `slice(-count)` made `0` return the whole file and a negative count return all but the first lines. Positive counts, the missing-file fallback, blank-line filtering and `appendAuditEvent` are unchanged, so `/decision-router-log` keeps its current output.

## [0.3.5] - 2026-12-01

### Changed

- Verify compatibility with Pi SDK 1.7.0 and update the development/test pins from 1.6.0. The 1.7.0 release removes install telemetry (`enableInstallTelemetry`, `SettingsManager.getEnableInstallTelemetry()` / `setEnableInstallTelemetry()`, `PI_TELEMETRY`); this package never used those APIs. The 1.6.0 extension-component `render()` change does not apply either, because the package registers tools and commands without custom render output. Public peer dependency ranges remain unchanged.
- Sync `docs/pi-sdk-compatibility.md` and `docs/verification/pi-sdk-smoke.json` with the verified SDK wave, which had stayed at 1.5.0 after the 1.6.0 pin bump.

## [0.3.4] - 2026-11-07

### Changed

- Verify compatibility with Pi SDK 1.5.0 and update the development/test pins.

## [0.3.3] - 2026-10-16

### Changed

- Verify compatibility with Pi SDK 1.2.0 and update the development/test pins.

## 0.3.1 - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish

## [0.3.2] - 2026-09-30

### Changed

- Update `@earendil-works/pi-*` dependencies to `0.99.1`.

## [0.3.0] - 2026-08-23

### Maintenance

- Version housekeeping release via pull request; no functional changes since 0.2.0.

## [0.2.0] - 2026-08-23

### Added

- Post-turn automatic compaction at configurable 95% and 100% context thresholds.
- Pre-compaction warning, completion status, and hidden continuation for interrupted tool work.
- Persisted Router Mode: `/decision-router-toggle` saves `{enabled,
  autoCompactionEnabled}` per project directory in
  `~/.pi/agent/pi-decision-router/state.json` and restores it at session start;
  explicit environment variables keep precedence over persisted state.
- `CONTEXT.md` glossary and ADR 0001 documenting the storage decision.

## [0.1.0] - 2026-08-12

### Added

- Generic Pi decision routing for common question and confirmation tools.
- Tool-disabled child Pi delegation with deterministic fallback.
- JSONL audit logging and status/log commands.
- Best-effort UI dialog shim and project-trust auto-approval.
- Runtime `/decision-router-toggle` command with visible `ON`/`OFF` status.
