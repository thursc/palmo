# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.0] - 2026-12-26

### Added
- **Focused-field `typeInto` for single-turn search batches:** `typeInto` in `ui_act` now accepts omitting both `ref` and `textMatch` to type directly into the single live `editable && enabled && focused` element (fail-closed: `ELEMENT_NOT_FOUND` / `target_disappeared` on `0` focused fields, `UI_ACTION_FAILED` on `>1`), allowing `[tapText("Search"), waitSettle, typeInto({ text: "...", submit: true })]` to complete in 1 turn.

### Changed
- **Faster `strict` guard on idle persistent shell (`src/core/adb/transport/`, `src/core/guard/`):** `checkUiAccess` reuses an idle `PersistentShell` via a synchronous `#busyShells` mutex with automatic one-shot fallback (zero deadlock inside `SerialQueue` `enqueue`, preserving `PALMO_PERSISTENT_SHELL=off`, 64-bit nonce framing, and the `8 MiB` cap).
- **Event-driven `scrollToText` settle (`src/core/ui/actions/taps.ts`, `src/core/ui/snapshot/`):** uses `UiDaemon` `wait_settle` (`quietMs: 120`, `settleTimeoutMs <= 600`, `waitForReady: false`) when available, returning early only on confirmed daemon stability with transparent fallback to the stability loop.
- **Cold-start setup/ping budget separation (`src/core/ui/daemon/manager.ts`, `adb-session.ts`):** separates finite initial `.dex` push + `app_process` spawn budget (`10 s` default) from the `ping` RPC timeout, preventing false `UI_DAEMON_TIMEOUT` on cold ADB wakeups (verified on Samsung Galaxy S21 FE / Android 16).
- **Full codebase modularization & code hygiene (`brianbell-x/codehygiene --pack behavioral --check` clean, zero behavior changes):** split all 8 remaining large files (`src/cli/index.ts`, `src/core/ui/scrcpy.ts`, `src/core/guard/guard.ts`, `src/mcp/server.ts`, `src/core/adb/transport.ts`, `src/core/storage/storage.ts`, `src/core/profiles/profiles.ts`, `src/core/ui/snapshot.ts`) into cohesive submodules behind stable public facades (`10` MCP tools intact, `tools/list` = `14,366 bytes`, `842/842` unit tests green).
- **Live dual-device verification (blind 3-app cold-start, `Helium high`, `0` errors, `0` screenshots):**
  - **POCO X7 Pro (Android 17 / HyperOS 4):** `102.10 s` / `20` calls (`v0.4.0`) → `68.81 s` / `12` calls (`v0.6.1`) → **`63.00 s` / `10` calls (`v0.7.0`, `-38.3%` time & `-50%` calls vs `v0.4.0`)**.
  - **Galaxy S21 FE (Android 16 / One UI 8.0):** `104.97 s` / `16` calls (`v0.6.1`) → **`88.06 s` / `12` calls (`v0.7.0`, `-16.1%` time & `-25%` calls; warm `UiDaemon` tree `45–55 ms`)**.

## [0.6.1] - 2026-12-26

### Added
- `type` action in `ui_act` now accepts optional `submit: true` (matching `typeInto`), sending `ENTER` with guarded navigation and auto-settle.
- Shared `isGuardedCrossPackageTransitionAllowed` helper in `src/core/guard/guard.ts` preserving pre-existing system/OEM gesture windows (such as HyperOS `GestureStub`) while staying fail-closed against any newly appeared third-party overlay, rotation drift, or ambiguous focus.

### Changed
- **`captureSettledUiSnapshotInQueue` (`src/core/ui/snapshot.ts`):** confirms guarded transitions into `expectedPackage` on `app_manage(launch, thenSnapshot: true)` so launches wait for readiness through splash screens and populate `snapshotCache` cleanly for immediate follow-up `ref` actions.
- **Zero duplicate settle on `thenSnapshot: true` (`src/core/ui/actions/runner.ts`):** reuses already-settled, ready captures from a trailing `waitSettle` or `tapAndWaitChange` step instead of running a second settle/guard round-trip.
- **Tighter splash/skeleton readiness (`android-helper/src/dev/palmo/UiDaemon.java`, `src/core/ui/snapshot.ts`):** `UiDaemon.handleWaitSettle` and `assessUiReadiness` treat multi-wrapper empty splash screens (`interactiveNodes == 0 && textNodes == 0`) and textless ≤2-node skeletons (e.g., a lone back button) as not ready yet.
- **`UiDaemon` multi-window IPC & resilience (`UiDaemon.java`):** caches verified `SystemUI` bar window IDs per daemon instance (pruned per read, re-checking type/focus/geometry before skipping `getRoot()`) and guards `display.getRotation()` / `display.getRealSize()` defensively.
- Clarified `ui_act` action types in `src/mcp/server.ts` (keeping 10 tools and `tools/list < 15 KB`) and dynamic-feed `tapText` guidance in `skills/palmo/SKILL.md`.

### Fixed
- `tapAndWaitChange` with `ref` now allows guarded cross-package navigation when `expectedStateHash` is omitted (invalidating subsequent batch refs via `refsInvalidated = true`), eliminating false `STALE_UI_STATE` errors on HyperOS Settings.
- Live Android 17 / POCO X7 Pro blind 3-app cold-start benchmark (`Helium high`): improved from `102.10 s` / `20` calls (`v0.4.0`) → `98.85 s` / `14` calls (`v0.5.0`) → `86.61 s` / `17` calls (`v0.6.0`) → **`68.81 s` / `12` calls / `0` errors / `0` screenshots (`v0.6.1`, `-32.6%` vs `v0.4.0`)**.

## [0.6.0] - 2026-12-26

### Added
- **`palmo doctor` (`--json`):** single-command environment check verifying Node.js `>= 24`, local ADB reachability, device connection/authorization, `scrcpy-server`, and `palmo-ui-daemon.dex` SHA-256 integrity, returning an ordered `nextSteps` fix list and `ready` / `degraded` / `blocked` verdict.
- **`palmo mcp --print-config <client>` & `--install <client>`:** safe, atomic MCP client configuration preview and installer for `antigravity`, `claude` (Claude Code), `codex`, and `cursor` with `.bak.<timestamp>` backups, symlink/JSON/TOML fail-closed checks, and zero changes to the 10-tool MCP budget (`tools/list` = `14.1 KB`).
- **Conservative `ref` self-healing & target failure taxonomy:** recovers `ref` targets shifted beyond `24 px` (e.g., by banners or soft keyboards) only when a single unique, compatible, unobstructed element matches in the refreshed tree (preserving `strict` guard invariants), and reports structured `PalmoError.details.reason` (`target_disappeared` | `target_shifted` | `target_occupied`) without leaking raw UI text.
- **Shared CLI ↔ MCP action contract (`src/core/ui/action-contract.ts`):** unified source of truth for UI snapshot/delta/action option limits and validation rules across CLI and MCP with parity tests.

### Changed
- **`UiDaemon` v3 speed, accuracy, and multi-window support (`android-helper/src/dev/palmo/UiDaemon.java`):**
  - Uses API 33+ batched child prefetch (`FLAG_PREFETCH_DESCENDANTS_HYBRID` with safe fallback on SDK `< 33`).
  - Clips node bounds against the display, window, and scrollable ancestors, dropping fully clipped off-screen nodes when `includeInvisible` is false.
  - Traverses selective overlay windows (e.g., system/permission dialogs) in ascending layer order while filtering localized system bars geometrically.
  - Emits optional `errorText` (masked on password nodes across all layers), `paneTitle`, and `heading` only when present so compact snapshots stay lean.
- Hardened cold-start `UiDaemon` retries in `src/core/ui/daemon/manager.ts` to require minimum remaining timeout headroom (`> delay + 100 ms`) and propagate mid-sleep session drops cleanly to fallback.
- Updated `README.md`, `README.pt-BR.md`, `docs/architecture.md`, `docs/realtime-architecture.md`, `android-helper/README.md`, `llms.txt`, and `skills/palmo/SKILL.md` for `v0.6.0`.

## [0.5.1] - 2026-12-25

### Added
- `android-helper/build-dex.sh` builds `palmo-ui-daemon.dex` on Linux and macOS (Bash 3.2 / POSIX safe) alongside hardened `build-dex.ps1` (numeric `build-tools` sort and atomic swap).
- CLI parity with MCP: `palmo launch` (`--query`, `--then-snapshot`, `--settle-timeout-ms`, `--mode`, `--lock-ui`, `--allow-ui`, `--format compact|full`, `--max-nodes`), `palmo snap` / `palmo act` (`--since-state-hash`, `--delta`, `--format`, `--max-nodes`), and `palmo screenshot --max-dimension`.
- The npm package ships `android-helper/` sources, build scripts and README (no built `.dex`/`.sha256` artifacts). CI and publishing run `npm run check:pack` to verify required files and reject build artifacts in `npm pack --dry-run`.

### Changed
- Reduced the MCP `tools/list` payload from `19,599` to `14,049` bytes (-28.3%), tightened strict argument validation (zero silent ignores on conflicting snapshot/delta flags), and updated the `undo` description to include `batteryWhitelist` (Doze).
- Modularized `src/core/ui/daemon/*` and `src/core/ui/actions/*` behind stable public facades, wired `ControlDisplayHint` from UI actions to `scrcpy`, and invalidated the fuzzy app cache in `debloat`, `profiles`, and `undo`.
- Calibrated `assessUiReadiness` (preventing decorative spinners or lone `ScrollView`s from misclassifying screen readiness and keeping loading indicators out of `e1..eN`/`stateHash`), raised the coalesced `strict` guard buffer to `8 MiB` with granular error reporting, and improved `formatDeltaUiSnapshot` spatial/class matching.

### Fixed
- **Live Android 17 / HyperOS 4:** `guard` ignores `AccessibilityWindowsPopulator` `Display #N: [...]` window-handle lists so connecting `UiDaemon` never triggers false `STALE_UI_STATE`, and cold `UiDaemon` sessions retry brief empty `[0,0,0,0]` stub roots within timeout budget.
- Preserved `SHELL_TIMEOUT` in `PersistentShell.run()` (with injectable `env` on `TangoAdbTransport`), fixed `NdjsonLineReader` framing and `close()` race, removed `TAB` from `NAVIGATION_KEY`, aligned `navigationStep` and orientation-aware `scrollGesture`, and hardened `isSamePreFocusedEditable` against scrolled repeated row triggers.

### Removed
- The experimental, unvalidated persistent H.264 decoder (`src/core/ui/video-decoder.ts`, `PALMO_PERSISTENT_DECODER`).

## [0.5.0] - 2026-12-25

### Added
- `UiDaemon` v3 and `assessUiReadiness` check for empty, splash and loading screens before returning settled snapshots.
- `scrollToText` searches beyond the visible screen. `tapAndWaitChange` checks for a change after a tap. Both keep strict guard checks at each step.
- Sequential ADB shell commands can reuse a persistent channel. Set `PALMO_PERSISTENT_SHELL=off` to disable it. Sent commands are never replayed automatically.

### Changed
- MCP guidance now starts single-device flows with one launch call. With `thenSnapshot: true`, launch waits up to 5 seconds and `ui_act` automatically settles after navigation, taps or submit for up to 2.5 seconds. Set `settleTimeoutMs: 0` or use `palmo act --settle-timeout-ms 0` to opt out.
- `waitSettle` can follow a guarded package transition after `tapText` or a submitted `typeInto`. Previous references expire.

## [0.4.0] - 2026-12-25

### Added
- **Multi-Screen Semantic Batches (`waitSettle` in `ui_act`):** added `{ type: "waitSettle", quietMs?, timeoutMs? }` backed by `UiDaemon` v2 `wait_settle` (with adaptive fallback) and same-package transition tracking across `tapText`, `typeInto`, `waitForText`, and `waitSettle`, enabling multi-screen flows (e.g. `[tapText, waitSettle, typeInto, waitSettle]`) in a single turn while keeping `tap`/`swipe`/`ref` pinned to the initial window context and aborting immediately on package drift or `POLICY_BLOCKED`.
- **Parallel Launch Warm-Up:** `app_manage` (`action: "launch"`, `thenSnapshot: true`) warms up `UiDaemon` and control-only `scrcpy` in parallel (respecting `PALMO_UI_DAEMON=off` and without deadlocking `SerialQueue`) while the app opens, and returns `device` alongside `serial` so single-device flows can skip `device_list`.
- **Optional Delta Snapshots (`sinceStateHash` / `delta: true`):** `ui_snapshot` and `ui_act` (`thenSnapshot: true`) can return compact delta diffs (`added`, `removed`, `changed`, `refShifts`, `unchangedCount`) validated against `serial`, `guardMode`, `maxNodes`, and `rotation`, with explicit fallback to `compact` (live Android 17 check: `-67%` payload on animated home screens).

### Changed
- **Coalesced `strict` Guard:** `checkUiAccess` coalesces `dumpsys activity activities` and `dumpsys window windows` into a single 64-bit CSPRNG nonce-framed shell command with individual exit-code validation, `4 MB` buffer cap, CRLF/`noneProtocol` handling, and unchanged fail-closed `strict` invariants.
- **Tighter `compact` Output:** omits duplicate `desc === text` and `#id` on purely informational non-interactive nodes while keeping 1:1 `e1..eN` indexing.
- Updated `skills/palmo/SKILL.md`, `README.md`, `README.pt-BR.md`, `docs/realtime-architecture.md`, and `llms.txt` for `v0.4.0`.

## [0.3.0] - 2026-12-25

### Added
- **Zero-Friction App Launch (`app_manage`):** `action: "launch"` now accepts a fuzzy `query` (accent/case-normalized, strict package/segment/token matching, fail-closed on ambiguity, 5-minute per-transport cache invalidated on install or launch failure) and `thenSnapshot: true` (`settleTimeoutMs` default `2500 ms`), combining app discovery, launch, UI settle, and snapshot into a single round-trip.
- **Banner-Resilient Semantic UI Actions (`ui_act`):** added `tapText`, `typeInto`, and `waitForText` actions that read the live tree and survive dynamic banners/carousels without false `STALE_UI_STATE` aborts. `tapText` taps the matched text bounds directly (exact match outranking clickable substrings); `typeInto` verifies post-tap editable focus (tracking unique `class` + `resourceId` across Android soft-keyboard layout shifts so bottom inputs succeed while wrong pre-focused fields are never cleared or typed into).
- **Event-Driven UI Settle (`UiDaemon` protocol v2):** `android-helper/src/dev/palmo/UiDaemon.java` registers an `AccessibilityEvent` listener and exposes the `wait_settle` op (`quietMs`, `timeoutMs`), integrated into `src/core/ui/ui-daemon.ts` and `src/core/ui/actions.ts` with transparent fallback to adaptive polling on v1 daemons.

### Changed
- Updated `skills/palmo/SKILL.md`, `README.md`, `README.pt-BR.md`, `docs/realtime-architecture.md`, `android-helper/README.md`, and `llms.txt` for `v0.3.0` fast launch, semantic UI actions, and `UiDaemon` protocol v2.

## [0.2.0] - 2026-12-25

### Added
- **Real-Time UI Daemon (Phase 2):** minimal resident Android DEX helper (`android-helper/src/dev/palmo/UiDaemon.java`, built via `android-helper/build-dex.ps1`) launched through `app_process` with `UiAutomation` (`FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`, runtime `clearCache()`, on-device password redaction, clean EOF shutdown) and persistent Node.js client (`src/core/ui/ui-daemon.ts`) with SHA-256 verification, 30 s idle timeout, and transparent fallback to `uiautomator dump` while preserving `strict` pre/post-flight guards.
- **Persistent H.264 Decoder (opt-in, `open` mode):** streaming `ffmpeg` decoder (`src/core/ui/video-decoder.ts`, enabled via `PALMO_PERSISTENT_DECODER=on`) with PNG chunk framing, rotation rebuilds, and budgeted fallback to one-shot decoding (`strict` mode remains one-shot only).
- **Adaptive UI Settle (`settleTimeoutMs`):** optional polling parameter (`0..10000 ms`) in `ui_act` that waits until consecutive snapshots share `stateHash` without context drift, preserving the last valid snapshot on transient errors while still propagating `POLICY_BLOCKED`.
- Documented Phase 1 and Phase 2 real-time architecture and Windows CLI latency diagnosis in `docs/realtime-architecture.md`.

### Security
- Storage `strict` protection, quarantine isolation, and overlap checks now compare Unicode-folded paths, so spellings with invisible or casefold-equivalent characters (e.g. `DCI\u200bM`) can no longer reach `DCIM`, `Android/data`, or `.palmo-trash`.
- `palmo act` no longer echoes fragments of a malformed `--actions` payload in JSON error messages.
- `UiDaemon` redacts both `text` and `contentDesc` on password fields on-device and in the TypeScript parser.
- Release workflow installs dependencies without a shared cache or lifecycle scripts, and all GitHub Actions are pinned to commit SHAs.

### Fixed
- `ui_act` with an explicit `expectedStateHash` always bypasses `UiSnapshotCache` to prevent stale content matches within the same window.
- `TangoAdbTransport.listDevices()` enforces a local timeout via `AbortController` and closes hung sockets cleanly instead of hanging indefinitely.
- `captureUiSnapshot` surfaces temp XML cleanup (`rm -f`) failures via `cleanupWarning` without leaking XML content or masking `POLICY_BLOCKED`.
- `palmo apply` keeps the undo entry when a step exits non-zero after being killed or after confirming the change on `stdout`.
- `palmo act` with `--driver auto` sends keys unknown to `scrcpy` through ADB instead of failing and closing the warm session.
- `runStdioMcpServer` forwards injected `historyStore`, `snapshotCache`, and `uiDaemonManager` dependencies.
- Failure to create the history directory is reported as `HISTORY_IO_ERROR` instead of a generic internal error.

### Changed
- Control-only `scrcpy` sessions cache display dimensions/rotation for 5 s (`<=1` `dumpsys window displays` per stable gesture batch) with immediate invalidation on out-of-bounds coordinates, batch start, and after `wait`.
- `device_diag` executes its 5 ADB shell queries concurrently via `Promise.allSettled`.
- Open-mode `scrcpy` screenshots cache unchanged idle PNGs by frame version and raise the GOP reset threshold to 60 without affecting `strict` guarantees.
- CI no longer cancels verification of commits pushed to `main` and stops hung jobs after 10 minutes.

## [0.1.3] - 2026-12-22

### Added
- Declarative, reversible `batteryWhitelist` (Android Doze exemption) in YAML device profiles (`palmo apply`, `palmo verify`, and `palmo undo`), verifying `dumpsys deviceidle whitelist` entries, requiring explicit `Added: <pkg>` confirmation on grant, and reverting cleanly via `-<pkg>`.
- Added `com.samsung.android.fmm` (Samsung Find My Mobile) to `policies/oem-protected.yaml` under `oems.samsung`.

### Fixed
- Strict UI guard (`src/core/guard/guard.ts`) now handles Samsung One UI 9.0 / Android 17 `dumpsys window windows` continuation lines with 1-space indentation inside `mAttrs={...}` (e.g., `dimAmount=0.0 ...`) without prematurely truncating window blocks, eliminating `DUMP_PARSE_FAILED` false positives while preserving fail-closed `FLAG_SECURE` enforcement.
- Control-only `scrcpy` sessions (`src/core/ui/scrcpy.ts`) now refresh rotated display dimensions (`cur=WxH` from `dumpsys window displays`, falling back to `wm size` + display rotation `1`/`3`, ignoring benign `stderr`) before `tap`/`swipe`, fixing landscape coordinate clamping on rotated tablets and phones.

### Changed
- Clarified in the `profile_apply` MCP tool description, `skills/palmo/SKILL.md`, `docs/architecture.md`, and READMEs that `guardMode` is configured inside the YAML profile (not as an MCP argument) and documented `batteryWhitelist`.

## [0.1.2] - 2026-12-22

### Fixed
- `palmo undo` and declarative profiles (`palmo apply` / `palmo verify`) now write `allow` (`MODE_ALLOWED`) instead of `default` (`MODE_DEFAULT`) when restoring or clearing `RUN_ANY_IN_BACKGROUND` (including legacy history records and `OP_`/`android:` aliases), preventing AOSP `AppStateTrackerImpl` from keeping packages permanently background-restricted across reboots (`Service.startForeground() not allowed due to bg restriction`).
- Improved `RUN_ANY_IN_BACKGROUND` compliance checks in `profiles` to detect and heal persisted `MODE_DEFAULT` entries, deduplicate canonical op aliases, and fail closed when a UID-level restriction blocks package-level writes.

## [0.1.1] - 2026-12-21

### Added
- Automated npm Trusted Publishing (OIDC) release workflow (`.github/workflows/publish.yml`) with provenance attestation, release-tag verification, and prerelease dist-tag support (`next`).
- Community documentation and templates (`CHANGELOG.md`, `CONTRIBUTING.md`, GitHub issue forms, and pull request template).

### Changed
- Scoped the npm package to `@thursc/palmo` and documented `npm` / `npx` installation.
- Upgraded GitHub Actions CI to `actions/checkout@v7` and `actions/setup-node@v7` on Node.js 24, and enabled workflow concurrency cancellation for repeated pushes and pull requests.

## [0.1.0] - 2026-12-21

### Added
- Local CLI (`palmo`) and `stdio`-only MCP server (`palmo mcp`) exposing 10 tools (`device_list`, `device_info`, `device_diag`, `app_manage`, `debloat`, `profile_apply`, `storage_manage`, `undo`, `ui_snapshot`, `ui_act`) plus a portable agent skill (`skills/palmo/SKILL.md`).
- USB and Wireless ADB device targeting (`-d` / `--device`, `PALMO_DEVICE`) with fail-closed multi-device ambiguity checks and parallel-agent guidance.
- Fail-closed `strict` UI guard (sensitive apps, `FLAG_SECURE`, lock screen, notification shade, host-enforced `PALMO_FORCE_STRICT=1`), `expectedStateHash` drift protection, compact `e1..eN` snapshot trees with guard-verified caching, shell-safe `--actions-file` / `--actions -` stdin batching, and optional warm `scrcpy-server` v3.3.4 control channel (`palmo scrcpy sync`, SHA-256 verified).
- Safe system debloat powered by the community UAD-ng catalog (`palmo uad sync`), anti-bootloop OEM protection lists (including POCO Launcher), reversible `disable`, `suspend`, and `uninstall` actions, and exact reverse-order `palmo undo <historyId>`.
- Declarative YAML device profiles (`palmo apply`, `palmo verify`) with example profiles (`personal-safe`, `kiosk-display`, `automation-device`).
- Sandboxed `/sdcard` storage analysis (`palmo storage analyze`, `list`) using hybrid `MediaStore`, `dumpsys diskstats`, and FUSE-safe directory sizing, reversible quarantine (`trash`) under `/sdcard/.palmo-trash/` with zero `rm -rf`, and reversible in-sandbox moves/renames (`move`).
- English and Brazilian Portuguese documentation (`README.md`, `README.pt-BR.md`, `SECURITY.md`, `docs/architecture.md`, `docs/linux-server-24x7.md`, `llms.txt`).

### Fixed
- Android 16/17 compatibility for activity/window focus metadata parsing, Toybox `du` per-directory sizing, OEM `settings list` keys, `appops` `Default` mode, and benign `am start` warnings.
- Automatic fallback to standard ADB when `scrcpy` startup fails under `--driver auto`.

[Unreleased]: https://github.com/thursc/palmo/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/thursc/palmo/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/thursc/palmo/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/thursc/palmo/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/thursc/palmo/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/thursc/palmo/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/thursc/palmo/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/thursc/palmo/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/thursc/palmo/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/thursc/palmo/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/thursc/palmo/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/thursc/palmo/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/thursc/palmo/releases/tag/v0.1.0
