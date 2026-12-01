# Pi SDK 1.7.0 compatibility

This package is verified against the frozen SDK wave: `@earendil-works/pi-agent-core`, `pi-ai`, `pi-coding-agent`, and `pi-tui` are pinned to `1.7.0` for development and tests. Public peer dependency ranges remain unchanged.

## 1.7.0 migration notes

The [upstream Pi 1.7.0 release notes](https://github.com/earendil-works/pi/releases/tag/v1.7.0) list one breaking change: install telemetry reporting (`/api/report-install`) is removed, together with the `enableInstallTelemetry` setting (`SettingsManager.getEnableInstallTelemetry()` / `setEnableInstallTelemetry()`) and `PI_TELEMETRY`. This package never used those APIs; a grep for `enableInstallTelemetry`, `getEnableInstallTelemetry`, `setEnableInstallTelemetry`, `PI_TELEMETRY`, and `report-install` over `extensions/`, `lib/`, `scripts/`, and `tests/` returns no matches. No replacement is required.

The 1.6.0 wave, which this package skipped over in its documentation, changed extension components so that `render()` returns `readonly string[]` and `Container` returns a cached array. This package registers tools and commands without custom render output, `Container` subclasses, or in-place modification of rendered lines, so the change does not apply; `npm run typecheck` verifies the current type contracts of the extension entrypoint, `registerTool`, `registerCommand`, the event bus, UI context, compaction, and follow-up message APIs used here.

The terminal resume, image generation, and Copilot prompt-cache features in 1.7.0 are additive and optional. The shared smoke harness is unaffected.

## 1.5.0 migration notes (still applicable)

The merged [`pi-extension-template` baseline PR #141](https://github.com/eiei114/pi-extension-template/pull/141) verifies the shared smoke-test pattern for this SDK wave. The [upstream Pi 1.5.0 release notes](https://github.com/earendil-works/pi/releases/tag/v1.5.0) change extension tool-argument validation to `@earendil-works/pi-schema`; TypeBox features outside JSON Schema no longer affect tool arguments. This package's `decision_request` schema uses only JSON Schema-compatible object, string, boolean, array, optional-field, and `additionalProperties` constructs. It does not use the unsupported `Type.Refine()`, `Type.BigInt()`, `Type.Undefined()`, codecs, or custom formats. The extension imports `Type` directly from `typebox`, so the pi-ai TypeBox re-export compatibility change does not apply. No deprecated API replacement is required for the APIs this extension uses.

`pi-coding-agent` still pins its own `typebox` dependency to exactly `1.3.27`, which the lockfile keeps nested under that package; the root `typebox` resolution (`latest`, in development only) is separate and unchanged by the SDK wave.

## Verification

Run `npm run smoke:pi` to load the package in the actual locally pinned Pi host. `npm run ci` runs the harness. The committed result is `docs/verification/pi-sdk-smoke.json` with `verification_contract=pi-sdk-behavior-v2`. The harness verifies extension registration, the actual routed feature response, handled child-process failure, registration and feature response from a second Pi process plus clean shutdown, and the native host-shell boundary. It checks every installed SDK version against exact pins and uses an isolated temporary Pi agent directory without changing global settings.

The feature path is deterministic and offline, so no paid model inference is made. Pi's host process, extension loader, RPC handling, event adapter, fallback selection, audit write, and feature response are real rather than mocked. The error case launches a deliberately missing child executable and asserts that the router handles and audits the failure. Contract regression tests check both positive and deliberately missing responses. All smoke processes have a 15-second deadline; the shell probe launches the pinned CLI through native Windows PowerShell or `/bin/sh` on POSIX.
