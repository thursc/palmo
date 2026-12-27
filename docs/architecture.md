# Architecture

Palmo is structured as a thin-adapter TypeScript application (Node.js `>= 24` LTS, Strict ESM) with all domain logic isolated under `src/core/`.

## Layer Overview

```text
src/
├── core/
│   ├── types.ts              # PalmoError ({ code, message, retryable })
│   ├── paths.ts              # PALMO_DATA_DIR, scrcpy cache path, bundled policy paths
│   ├── version.ts            # Package version shared by the CLI and MCP adapters
│   ├── adb/
│   │   ├── escape.ts         # Package/key/URL validation and POSIX shell escaping
│   │   ├── transport.ts      # Public facade for AdbTransport, TangoAdbTransport (:5037) & SerialQueue
│   │   └── transport/        # Persistent shell, binary shell, streams, server bootstrap, sync & sessions
│   ├── guard/
│   │   ├── guard.ts          # Public facade for fail-closed strict/open UI guard & OEM protection
│   │   └── *.ts              # Policies, dumpsys parsers, window context, transitions, command privacy
│   ├── history/
│   │   └── history.ts        # HistoryStore (PALMO_DATA_DIR/history/<id>.json) & reverse undo
│   ├── diag/
│   │   ├── diagnostics.ts    # Enriched device listing, info, and structured diagnostics
│   │   └── doctor.ts         # Local readiness checks (Node, ADB, devices, scrcpy, UiDaemon SHA-256)
│   ├── mcp-install/
│   │   └── installer.ts      # Safe atomic MCP config preview/installer (Antigravity, Claude, Codex, Cursor)
│   ├── apps/
│   │   ├── uad.ts            # External UAD-ng catalog sync/load (zod-validated, outside Git)
│   │   ├── apps.ts           # listApps (--user 0, query), compact list, install/launch/stop/openUrl
│   │   └── debloat.ts        # Safe UAD-ng debloat planner/executor with anti-bootloop & undo
│   ├── profiles/
│   │   ├── profiles.ts       # Public facade for YAML ProfileSchema, loadProfile, applyProfile & verifyProfile
│   │   └── *.ts              # Schema, loader, state probes, planners, transactional apply & verify
│   ├── storage/
│   │   ├── storage.ts        # Public facade for sandboxed /sdcard analysis, listing, trash & move
│   │   └── *.ts              # Path policy, MediaStore/diskstats/du analyzers, parsers & mutations
│   └── ui/
│       ├── action-contract.ts # Shared CLI <-> MCP UI limits and snapshot/delta validation rules
│       ├── snapshot.ts       # Public facade for UI snapshots, compact/delta formatters & cache
│       ├── snapshot/         # XML parser, readiness, cache, compact/delta, capture & settle submodules
│       ├── scrcpy.ts         # Public facade for optional scrcpy v3 fast-path & pinned SHA-256 sync
│       ├── scrcpy/           # Protocol, display, keycodes, ffmpeg, download, sync, session & manager
│       ├── screenshot.ts     # On-demand PNG capture (scrcpy+ffmpeg or screencap) + native zlib resize
│       ├── ui-daemon.ts      # Optional resident UiDaemon client & session manager facade
│       ├── daemon/           # DEX verification, NDJSON client, sessions, tree mapping
│       ├── actions.ts        # Public facade for batched UI actions
│       └── actions/          # UI action submodules (targeting, self-healing, taps, typing, scroll, waits)
├── cli/
│   ├── index.ts              # Thin CLI entrypoint ("palmo")
│   └── *.ts                  # Args, help, validation, formatters, and command handlers
└── mcp/
    ├── server.ts             # Thin MCP server facade registering exactly 10 tools
    ├── index.ts              # stdio-only entrypoint ("palmo mcp")
    ├── schemas/              # Zod input schemas shared across the 10 MCP tools
    └── tools/                # Per-domain MCP tool handlers (device, apps, debloat/profiles, storage, undo, ui)
```

Static policy lists live in `policies/` (`sensitive-apps.yaml` and `oem-protected.yaml`). Example device profiles live in `profiles/examples/`, while personal profiles belong in `profiles/local/` (gitignored).

---

## ADB Transport & Command Hygiene

- **Protocol:** `TangoAdbTransport` uses `@yume-chan/adb` and `@yume-chan/adb-server-node-tcp` (MIT) to talk over TCP to the official local Google ADB server (`127.0.0.1:5037`). This eliminates repeated `adb` process spawns and works identically on Windows, Linux, and macOS without native compilation.
- **Bootstrap:** if `127.0.0.1:5037` is not running, Palmo attempts to start `PALMO_ADB_PATH` (or `adb` on `PATH`) and returns a structured `PalmoError` if unavailable.
- **Device targeting:** `resolveDevice` resolves target serials with deterministic precedence — explicit `requestedSerial` (`--device` / MCP `device`) > trimmed non-empty `PALMO_DEVICE` > sole connected device — failing closed with `AMBIGUOUS_DEVICE` (listing each device's serial, state, and `model=` when available) when multiple devices are connected without a target. Discovery (`listEnrichedDevices` / `device_list`) always ignores `PALMO_DEVICE`, while `undoHistory` honors `PALMO_DEVICE` and rejects mismatched records with `DEVICE_MISMATCH`.
- **Persistent shell:** sequential commands reuse one `shell,v2,raw` channel, each run in a subshell framed by unique stdout/stderr markers. Timeout, truncation, or loss of sync closes the channel and fails that command; nothing is replayed automatically after sending. Concurrent reads and `shellBinary` use isolated sessions. `PALMO_PERSISTENT_SHELL=off` disables reuse.
- **Concurrency & Bounds:** mutating operations targeting the same device serial are serialized through an in-process `SerialQueue` (while explicit read-only/cleanup `allowConcurrent: true` calls—such as parallel `dumpsys` checks, `analyzeStorage` probes/scans, and post-flight temp XML `rm -f`—can overlap between sequential barriers on a coalesced ADB session). Shell invocations enforce timeouts and bounded output (`maxOutputBytes`). Binary streams (`screencap`) use `shellBinary` to avoid CRLF corruption, and APK installation transfers via ADB sync with temporary file cleanup in `finally`.
- **Validation & Escaping:** `src/core/adb/escape.ts` enforces strict package name, `settings` namespace/key, and `http://`/`https://` URL validation (rejecting `tel:`, `sms:`, `ussd:`, and `intent://`) and applies POSIX single-quote escaping (`escapePosixArg`, `buildShellCommand`) to all shell arguments.

---

## Privacy Guard (`strict` / `open`) & `UiWindowContext`

- **`strict` mode (default):** fail-closed protection for personal devices. Before and after UI reads/captures, `assertUiAllowed` inspects `dumpsys activity activities` and `dumpsys window windows` concurrently (`Promise.allSettled` with deterministic error priority) to block execution with `POLICY_BLOCKED` whenever:
  - A foreground or visible app matches `policies/sensitive-apps.yaml` (banking, wallets, 2FA authenticators, password managers).
  - Any visible window sets `FLAG_SECURE`.
  - The lock screen is active (`KEYGUARD_ACTIVE`).
  - The notification shade is expanded (`NOTIFICATION_SHADE_ACTIVE`: `mCurrentFocus` targeting `NotificationShade`/`StatusBarExpanded` or a visible `NotificationShade` / `ty=NOTIFICATION_SHADE` window, while ignoring hidden closed shade entries on Android 12–16).
  - `lockUiByDefault` is enabled without explicit `--allow-ui` / `allowUi: true`.
  - System dumpsys output is malformed or cannot be reliably parsed (fail-closed).
- Reading notifications and clipboard is prohibited in `strict` mode (`assertPrivacySafeCommand`), and `runUiActions` refuses `NOTIFICATION` / `KEYCODE_NOTIFICATION` / `83` key events (including trimmed/case-insensitive notification key variants) in `strict` mode to prevent key-triggered shade expansion (arbitrary swipe gestures are not blocked by key filtering, but `NOTIFICATION_SHADE_ACTIVE` blocks subsequent UI operations as soon as the shade opens).
- **`open` mode & `PALMO_FORCE_STRICT`:** `open` allows unrestricted UI control on dedicated test, kiosk, or automation devices without personal accounts. When `PALMO_FORCE_STRICT=1` (or `true`) is set in the host process environment or an explicit `env`, `checkUiAccess` unconditionally rejects `mode: "open"` with `FORCE_STRICT_ENFORCED` (`POLICY_BLOCKED`) even if a caller passes an empty `env`.
- **`UiWindowContext`:** reuses the already-fetched dumpsys state to snapshot visible activities, resumed package(s), `mFocusedApp`, `mCurrentFocus` (token + resolved owning package), display rotation, and visible non-IME windows. Only legitimate input method windows (`ty=INPUT_METHOD` / `2011` outside `InsetsFrameProvider`) are excluded from mid-batch drift comparisons—never from security checks. `isSamePackageUiTransitionAllowed` permits same-package window/activity/popup/SystemUI-bar transitions only for post-mutation `type`/`key` steps (and `type(ref)` text injection after its own focus tap), while still blocking cross-package changes, missing/ambiguous resumed packages, null focus, rotation changes, or any non-IME/non-system-bar/non-same-app visible window.

---

## External UAD-ng Catalog, Anti-Bootloop & Debloat

- **License boundary:** Palmo is MIT-licensed and does not embed GPLv3 datasets. `palmo uad sync` fetches `uad_lists.json` on demand from Universal Android Debloater Next Generation into `PALMO_DATA_DIR/cache/uad_lists.json`, validating structure with `zod` and writing atomically.
- **Anti-bootloop gates:** packages classified as `Unsafe` in UAD-ng and critical OEM/AOSP packages listed in `policies/oem-protected.yaml` (supporting exact matches and trailing prefix wildcards across `samsung`, `xiaomi`, `google`, `motorola`, and `oplus` for OnePlus/OPPO/Realme) are unconditionally blocked in both `debloat` and `apply`.
- **Safe default scoping:**
  - `listApps` defaults to primary user `--user 0` to avoid `SecurityException` on devices with isolated work/Knox profiles.
  - Automatic `debloat` (when no explicit package list is supplied) evaluates only system packages (`pm list packages -f -s --user 0`), covering factory apps updated via Play Store while never touching user-installed apps.
  - Only the `Recommended` tier is selected by default (`--include-advanced` opts into `Advanced`), and `--dry-run` is the default action.
  - Supports `--action disable|suspend|uninstall` (`disable` by default): `suspend` runs `pm suspend --user 0`, checks `dumpsys package` User 0 `suspended=true` for idempotency, and requires positive `new suspended state: true` confirmation (useful on modern OEMs such as HyperOS / Android 16–17 where `disable-user` is blocked and `pm suspend` may exit `0` with `new suspended state: false`); `uninstall` (`pm uninstall -k --user 0`) is permitted only for APKs confirmed to reside on a system partition so `cmd package install-existing` can always restore them.

---

## Declarative Profiles & Reversible History

- **Schema (`ProfileSchema`):** strict `zod` validation of YAML files specifying `name`, `guardMode`, optional `lockUiByDefault`, `packages` (`disable`, `uninstallSystem`), `settings` (`system`, `secure`, `global`), `appops`, `standbyBuckets`, and `batteryWhitelist` (Doze exemptions). `guardMode` and `lockUiByDefault` are declarative metadata only: `applyProfile` does **not** persist guard or UI-lock settings for subsequent invocations — callers must pass `--mode` (`guardMode`) and `--lock-ui` (`lockUiByDefault`) explicitly per CLI or MCP UI call.
- **Execution:** `verifyProfile` performs read-only compliance checks; `applyProfile` supports `--dry-run` and idempotent delta execution (mutating only drifted items) under the same anti-bootloop and UAD `Unsafe` gates.
- **`HistoryStore` & `undoHistory`:** before mutating a device, `runDebloat` and `trashStorage` persist JSON history incrementally in `PALMO_DATA_DIR/history/<id>.json` immediately before each item mutation (`[...confirmedOrUncertain, nextEntry]`, never writing unstarted items) and preserve uncertain/contradictory outcomes (timeouts, truncated output, or positive `stdout` confirmation paired with a non-zero exit code/`stderr`), reconciling out proven no-effect failures or removing the file when zero entries remain; `applyProfile` and `moveStorage` likewise persist pre-mutation history before applying changes and reconcile on partial/uncertain failures. `undo <id>` reverts recorded operations in exact reverse order: `pm enable`, `pm unsuspend` (requiring positive `new suspended state: false` confirmation), `cmd package install-existing`, restoring prior `settings` values (or deleting keys that were originally absent), restoring exact prior `appops` modes without running a broad `appops reset`, restoring standby buckets and Doze exemptions, and moving quarantined/moved `/sdcard` entries back without overwriting existing paths (removing empty `/sdcard/.palmo-trash/<historyId>` folders with `rmdir`, never `rm -rf`).

---

## Sandboxed Shared Storage (`src/core/storage/storage.ts`)

- **Strict `/sdcard` sandbox:** `normalizeStoragePath` and `validateStoragePath` restrict every storage operation to shared Android user storage (`/sdcard` or `/storage/emulated/0`, canonicalized to `/sdcard`), rejecting NUL/control characters, backslashes, relative dot segments (`.` / `..`), non-`/sdcard` paths, and mutations targeting `/sdcard` itself or `/sdcard/.palmo-trash`. Protected-path, quarantine, and overlap checks compare `foldStoragePath` keys (NFD, casefold, default-ignorable code points removed) so Unicode spellings that Android's casefolded filesystem resolves to the same entry cannot bypass them. Every shell path is single-quote escaped via `escapePosixArg` / `buildShellCommand`, and all four operations (`analyzeStorage`, `listStorage`, `trashStorage`, `moveStorage`) serialize per device through `transport.enqueue`.
- **Fast hybrid read-only inspection:** `analyzeStorage` and `listStorage` inspect metadata only (never file contents) and refuse symlinks inside `/sdcard`. Inside `analyzeStorage`'s `transport.enqueue` barrier, independent read-only probes (`targetPath`, `Download`, `.palmo-trash`) run first before launching concurrent scans (`allowConcurrent: true` + `Promise.allSettled` with deterministic error priority). When `timeoutMs` is omitted, each analyze command uses a `60 s` per-command default timeout (`10 s` for best-effort `dumpsys diskstats`); a `MediaStore` fallback to `find` runs as an additional command under the same per-command timeout:
  - When analyzing `/sdcard` with `includeAndroid: false` (default), `topDirectories` runs Toybox-safe `find -H /sdcard -mindepth 1 -maxdepth 1 -type d ! -name Android -exec du -k -s -- {} +` while concurrently summarizing `/sdcard/Android/media` via primary external `MediaStore` (`content://media/external_primary/file` + sentinel-checked on-device `awk` single-line sum) and recording `/sdcard/Android/data` and `/sdcard/Android/obb` (plus `/sdcard/Android/media` if `MediaStore` is unavailable) in `excludedPaths`. Passing `includeAndroid: true` (or targeting a subdirectory) runs the full sibling `find -exec du -k -s` scan with `excludedPaths: []`.
  - For `largestFiles` on `/sdcard` (or `/sdcard/Android/media`), `analyzeStorage` queries `content://media/external_primary/file` (`--projection _size:_data --where "_size>=<integer>" --sort "_size DESC"` bounded and exit-checked via sentinel + on-device `awk`, zero user-string SQL interpolation), applying the exact same `excludedPaths` exclusions as `topDirectories`, and automatically falls back to pruned `find -H ... -exec stat -c "%s %n" {} +` if `MediaStore` fails, is unavailable, or hits the row cap with fewer than `limit` eligible files; non-root subdirectories use direct `find` + `stat`.
  - A best-effort `dumpsys diskstats` call populates compact aggregate `storageSummary` fields (`appSizeMb`..`otherSizeMb`, never per-package arrays) and degrades cleanly to `null` on failure or unrecognized output. In MCP, `storage_manage action="analyze"` enforces an `8 KB` UTF-8 JSON payload budget via `formatBoundedStorageAnalyzeResult`, trimming list tails evenly and reporting `truncated: true` + `omittedCounts` when long filenames would otherwise exceed `8 KB`.
  - `du`/`find` scans tolerate Android 11–17 permission-denied warnings on restricted subdirectories while rejecting fatal stderr errors.
- **Reversible quarantine & protected-path guard:** `trashStorage` and `moveStorage` default to `dryRun: true` and `guardMode: "strict"`, never execute `rm -rf`, verify source/destination non-symlink and non-overwrite invariants, and in `strict` mode block mutations targeting `/sdcard/DCIM` (including `DCIM/Camera`), `/sdcard/Android/data`, `/sdcard/Android/obb`, WhatsApp `Databases`/`Backups`, or any ancestor directory containing them. `PALMO_FORCE_STRICT=1` unconditionally blocks `guardMode: "open"` (`FORCE_STRICT_ENFORCED` / `POLICY_BLOCKED`). `trashStorage` moves items into `/sdcard/.palmo-trash/<historyId>/<index>_<sanitizedBasename>`, and both `trashStorage` and `moveStorage` record `storage_trash` / `storage_move` entries in `HistoryStore` for exact reverse replay via `undo`.

---

## UI Automation & `scrcpy` v3 Fast-Path

### Snapshot & Action Batching
- `captureUiSnapshot` parses `uiautomator` XML into a compact list of actionable elements (`e1..eN`) with bounds and a deterministic `stateHash`, guarded by pre- and post-flight `strict` checks against TOCTOU races while cleaning up the temporary remote XML concurrently with the post-flight check (and unconditionally in `finally`).
- `formatCompactUiSnapshot` projects `UiSnapshot` into a concise `< 4 KB` representation (retaining `stateHash`, truthy flags, short `#id` suffixes, `@(x,y)` centers, and scrollable bounds). MCP `ui_snapshot` and `ui_act` (`thenSnapshot`) default to `format: "compact"` (with `format: "full"` available on demand), while CLI `palmo snap --json` preserves the full `UiElement[]` schema by default (`--compact` opt-in).
- `UiSnapshotCache` (bounded, default 15 s TTL, managed by `src/mcp/server.ts`) lets `runUiActions` reuse a freshly captured `strict` snapshot for ref-only batches (when `expectedStateHash` is omitted and `(serial, maxNodes)` match) **after** executing a live `assertUiAllowed` check and confirming `areUiWindowContextsEquivalent`; any explicit `expectedStateHash`, miss, expiry, drift, or mutation forces a fresh dump or invalidates the cache.
- `runUiActions` validates `expectedStateHash` before step 1 (aborting with `STALE_UI_STATE` and zero executed steps on mismatch).
- During multi-step batches, legitimate same-screen and same-package typing transitions do not trigger false positives:
  - In `strict` mode, `tap` and `swipe` steps enforce full `areUiWindowContextsEquivalent`, while post-mutation `type`/`key` steps (and `type(ref)` text injection after its own focus tap) allow same-package IME, autocomplete `PopupWindow`, and in-app search transitions under `isSamePackageUiTransitionAllowed` after a fresh `assertUiAllowed` check.
  - Subsequent steps targeting a `ref` (`e1..eN`) after a mutation, `wait`, or driver reconnect re-capture the XML tree, check screen rotation, and require a single unambiguous compatible match (`class`, `resourceId`, `editable`, `clickable`, `enabled`, non-editable text/desc, and position/dimension tolerances).

### `scrcpy` v3 Fast-Path & Screenshots
- `@yume-chan/adb-scrcpy` + `@yume-chan/scrcpy` v3.x provide an optional binary control session managed by `ScrcpySessionManager`. Control-only sessions query `dumpsys window displays` once per touch gesture for display 0's current dimensions or rotation relative to `wm size`. Video sessions use stream size events.
- `palmo scrcpy sync [--force]` explicitly downloads official `scrcpy-server-v3.3.4` (`Genymobile/scrcpy`, Apache-2.0) over `https://` with a streaming byte limit, verifies the pinned SHA-256 hash before touching disk, and atomically writes `PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4`. No implicit download ever happens during `act` or `screenshot`.
- Binary resolution order in `resolveScrcpyServerPath`:
  1. Explicit `serverPath` option passed via API.
  2. Non-empty `PALMO_SCRCPY_SERVER_PATH` environment variable.
  3. Auto-detected regular file at `PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4`.
- `captureScreenshot` uses `scrcpy` + `ffmpeg` (`PALMO_FFMPEG_PATH` or `ffmpeg` on `PATH`) when configured under `driver: "auto" | "scrcpy"`, or falls back cleanly to ADB `screencap` (`shellBinary`). Pre- and post-flight `strict` guard checks run before decoding or saving, and PNG resizing runs proportionally in-process using native `node:zlib` (never upscaling).

---

## Local setup and shared UI contract

Run `palmo doctor [--json]` to check Node, ADB, device authorization, scrcpy and the daemon SHA-256. Exit 1 means `blocked`. Both `ready` and `degraded` exit 0. Follow `nextSteps` to restore missing helpers.

Use `palmo mcp --print-config <client>` for a read-only preview or `palmo mcp --install <client> [--config-path <path>]` to register `npx -y @thursc/palmo mcp`. Both accept `--json`. Choose `antigravity`, `claude` (Claude Code), `cursor` (JSON) or `codex` (TOML). Installation backs up changed files as `.bak.<timestamp>` before replacement. For ambiguous TOML, merge the preview manually. Plain `palmo mcp` starts stdio.

`src/core/ui/action-contract.ts` defines the shared bounds. Node counts range from 1 to 4096 (default 200), screenshot edges from 1 to 16384 px (default 1280), and batches from 1 to 50 actions. Settle budgets range from 0 to 10000 ms (default 2500 for actions, 5000 for launch). Quiet periods range from 50 to 1000 ms (default 180).

CLI and MCP share the same action limits and snapshot validation. Use `palmo snap --delta --since-state-hash <hash>` or `ui_snapshot` with `delta: true` and `sinceStateHash`. A hash alone is invalid. Deltas require compact output. For actions, request `--then-snapshot` or `thenSnapshot: true` before setting format or delta. Without an explicit base, action deltas use the expected hash or the last cached tree.

UiDaemon uses prefetch on API 33+, clips bounds, selects relevant windows and exposes `errorText`, `paneTitle` and `heading` when available. A stale `ref` can recover only with a unique compatible match. On `details.reason` of `target_disappeared`, `target_shifted` or `target_occupied`, capture a fresh tree and reassess the target before acting.

## MCP Server Contract (`stdio`-only)

`src/mcp/server.ts` registers exactly **10 tools** over JSON-RPC `stdio` (zero HTTP server), returning consistent `{ code, message, retryable }` errors on failure and native `image/png` blocks for `ui_snapshot` in `screenshot` mode:

| Tool | CLI Equivalent | Role |
| :--- | :--- | :--- |
| `device_list` | `palmo devices` | List connected devices |
| `device_info` | `palmo info` | Device summary |
| `device_diag` | `palmo diag` | Battery, wakelocks, RAM, and storage diagnostics |
| `app_manage` | `palmo apps` / `install` / `launch` / `stop` / `open-url` | App lifecycle (`list` supports `query` + compact package list) and safe URL opening |
| `debloat` | `palmo uad sync` / `palmo debloat` | UAD-ng catalog sync, dry-run, and safe debloat |
| `profile_apply` | `palmo apply` / `palmo verify` | Dry-run, idempotent apply, and compliance check |
| `storage_manage` | `palmo storage analyze` / `list` / `trash` / `move` | Sandboxed `/sdcard` analysis, listing, quarantine, and move |
| `undo` | `palmo undo <id>` | Reverse recorded changes by history ID |
| `ui_snapshot` | `palmo snap` / `palmo screenshot` | Compact UI tree (`format: "compact" \| "full"`, default `"compact"`) or on-demand PNG |
| `ui_act` | `palmo act` | Batched UI input with guard-verified cache, drift checks, and optional `thenSnapshot` |

On shutdown, the MCP server drains and closes active `ScrcpySessionManager` sessions and the ADB transport cleanly.
