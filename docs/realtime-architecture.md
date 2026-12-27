# Real-Time Phone Use Architecture

This document records the Phase 1 latency and reliability improvements delivered in `feat/realtime-phone-use`, and the later phases that added a resident UI daemon and faster phone use without APK installation or root.

## Phase 1 (Delivered)

### Audit 2B Blocker Fixes

- **B1 — Stale hash validation (`src/core/ui/actions.ts`, `src/core/ui/actions/`):** When `expectedStateHash` is explicitly provided, `runUiActions` always bypasses `UiSnapshotCache` and performs a fresh `uiautomator` tree dump before accepting the hash. Ref-only batches (without `expectedStateHash`) continue to reuse the cache after a live `strict` guard and `UiWindowContext` check.
- **B2 — `listDevices` hang guard (`src/core/adb/transport.ts`):** `TangoAdbTransport.listDevices()` enforces `listDevicesTimeoutMs` (defaulting to `defaultShellTimeoutMs`) using an `AbortController`. Real/connector paths call `AdbServerClient.createConnection("host:devices-l", { signal })`, race both connect and `readString()`, dispose streams and late-resolving connections, and throw retryable `ADB_TIMEOUT` if the daemon accepts TCP and stalls.
- **B3 — Temp XML cleanup visibility (`src/core/ui/snapshot.ts`):** `rm -f` failures (non-zero `exitCode`, `truncated: true`, or thrown/rejected transport error) are never swallowed. Failures emit a sanitized warning via `cleanupWarning` (on `UiSnapshot`, `CompactUiSnapshot`, and `UiSnapshotWithContext`) plus `onCleanupWarning` or `process.stderr`, without leaking XML/`stdout` content or masking primary errors such as `POLICY_BLOCKED`.

### Round-Trip & Latency Improvements (Before → After)

| Area | Before | After | Key Mechanism |
| --- | --- | --- | --- |
| **R1** Control-only `scrcpy` touch (`src/core/ui/scrcpy.ts`) | `10` `dumpsys window displays` calls per 10 `tap`/`swipe` gestures (`1`/gesture) | **`≤1`** call per 5 s TTL window (`1`/batch) | Per-session display cache (`DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS = 5_000`) with coalesced refresh and invalidation on TTL expiry, clock skew, `invalidateDisplayCache()`, `dumpsys`/control errors, disconnect, or reconnect. |
| **R2** `device_diag` (`src/core/diag/diagnostics.ts`, `src/core/adb/transport.ts`) | `5` sequential ADB shell waves | **`1`** concurrent wave (peak = `5`) | `Promise.allSettled` + `{ allowConcurrent: true }` across `getprop`, `dumpsys battery`, `dumpsys power`, `cat /proc/meminfo`, and `df -k /data`, preserving schema and error priority. |
| **R3** Open-mode `scrcpy` screenshots (`src/core/ui/scrcpy.ts`, `src/core/ui/screenshot.ts`) | `resetVideo()` triggered at GOP > `10` (300 ms timeout tears down session); `ffmpeg` spawned even for unchanged idle frames; caller/`ffmpeg` errors tore down warm sessions | GOP reset threshold raised to **`60`**; **`0`** `ffmpeg` spawns on unchanged idle frames; warm session preserved on `FFMPEG_UNAVAILABLE`, `INVALID_ARGUMENTS`, `POLICY_BLOCKED` | `#videoFrameVersion`-keyed PNG cache active **only** in `open` mode (`!requireFresh && retainIdleFrames && !beforeDecode`), cleared on any new packet, buffer clear, or disconnect. `strict` mode guarantees (`forceNewSession`, `requireFresh`, `resetVideo()`, `beforeDecode` before `ffmpeg`, wipe & close in `finally`) are unchanged. |
| **R4** Smart wait / UI settle (`src/core/ui/actions.ts`, `src/core/ui/actions/`, `src/mcp/server.ts`) | Fixed manual `wait` guesses before `thenSnapshot` | Optional adaptive `settleTimeoutMs` (`0..10_000`, omitted by default) | When `thenSnapshot: true` and `settleTimeoutMs > 0`, polls with adaptive delays (`100 → 150 → 200 ms`, capped to budget) until two consecutive snapshots share `stateHash` without context drift (or returns latest capture at budget ceiling; `POLICY_BLOCKED` propagates immediately). Fully backwards-compatible MCP schema. |
| **R5** Dead code & test determinism (`src/core/ui/snapshot.ts`, `tests/unit/adb-transport.test.ts`) | Unused `captureUiSnapshotInQueue` export; wall-clock `65 ms` / `90 ms` timeout test | Dead wrapper removed; deterministic fake timers | Verified zero callers before deletion; replaced real sleeps with `vi.useFakeTimers()`. |

---

## Phase 2 (Delivered & Verified on Android 17 / SDK 37)

To move beyond the structural floor of `uiautomator dump` + `cat` + `rm` (~1–3 s per snapshot), Phase 2 delivers the minimal on-device daemon pattern popularized by [`hridaya423/phonedriver`](https://github.com/hridaya423/phonedriver) — with **no APK install** and **no root**:

```text
Palmo MCP/CLI (Node.js)
  │
  └── ADB shell / sync ────────────► app_process (minimal pinned DEX in /data/local/tmp/palmo-ui-daemon.dex)
                                       ├── Resident UiAutomation
                                       │     • FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES
                                       │     • Runtime-probed clearCache() before reads
                                       │     • Password text redaction on-device & in Node.js
                                       └── NDJSON over stdin/stdout (clean exit on EOF/quit)
```

### Delivered Components

1. **Android Resident DEX Helper (`android-helper/src/dev/palmo/UiDaemon.java`, `android-helper/build-dex.ps1`, `android-helper/build-dex.sh`, `android-helper/README.md`):**
   - Zero external Java dependencies; Android 11–17 (SDK 30–37) compatible using runtime reflection for `UiAutomation`, `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`, and `clearCache()`.
   - NDJSON protocol (`ping`, `window`, `tree`, `quit`) over `stdin`/`stdout` with `elapsedMs`, `id` echo, on-device password redaction, and clean teardown on `stdin` EOF.
   - Reproducible Windows build script generating `palmo-ui-daemon.dex` + `palmo-ui-daemon.dex.sha256` into `PALMO_DATA_DIR/bin/` (never downloaded implicitly at runtime).
2. **Node.js Daemon Client & Manager (`src/core/ui/ui-daemon.ts`, `src/core/ui/daemon/`, `src/core/paths.ts`):**
   - Resolves `PALMO_UI_DAEMON` (`auto` default, `on`, `off`), `PALMO_UI_DAEMON_PATH`, and optional/pinned SHA-256 verification (`PALMO_UI_DAEMON_SHA256` or `.sha256` sidecar).
   - Idempotently pushes `/data/local/tmp/palmo-ui-daemon.dex` (checks remote `sha256sum` first, invalidates cached SHA on spawn/handshake failure), keeps one warm session per serial with automatic idle release (`DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS = 30_000`, `.unref()`), converts nodes into the exact `UiSnapshot` / `e1..eN` / `stateHash` schema with post-filter `maxNodes` + faithful `truncated` propagation and defense-in-depth `password` redaction (`text` and `contentDesc`), and enforces strict timeouts + EOF/kill teardown.
   - Integrated into `captureUiSnapshot`, `runUiActions`, CLI (`snap`/`act`), and MCP (`ui_snapshot`/`ui_act`) with transparent fallback to `uiautomator dump` on missing/corrupt/failing daemon — while keeping `strict` pre-flight and post-flight `assertUiAllowed` checks inviolable (never falling back on `POLICY_BLOCKED`).
### Windows ~5 s CLI Latency Diagnosis (Empirical)

Measurements against a live Android 17 (SDK 37) device with Platform Tools `37.0.1-15733141` on Windows showed **no IPv6/handle bug in `TangoAdbTransport` or `src/cli/`**:

- `TangoAdbTransport` already connects to IPv4 `127.0.0.1:5037` (`localhost` / `::1` do not appear in `src/`). When the ADB daemon is down, TCP fails with `ECONNREFUSED` in `1.6 ms`; when warm, `host:devices-l` completes in `3.4 ms` and `transport.close()` completes in `< 1 ms`.
- Each standalone Windows shell invocation's Job Object terminates `adb.exe` on exit, forcing the next standalone CLI command to run a cold `adb start-server` (`5141.9–5188.2 ms` even with `stdio: "ignore"` and `ADB_MDNS_OPENSCREEN=0`; TCP 5037 binds at `2196 ms`, but `host:devices-l` does not answer until `5186.5 ms`).
- Within the same shell (warm ADB server), CLI timings drop from ~5.7–6.6 s to **`499 ms` (`devices --json`)**, **`543 ms` (`diag --json`)**, and **`635 ms` (`info --json`)** (of which `354.2 ms` is Node.js ESM module loading). Keeping `adb` running or using the persistent `palmo mcp` server avoids cold starts.

### Live Android 17 Verification & Phase 3 (Zero-Friction Phone Use)

Live verification on a Xiaomi POCO X7 Pro (Android 17, SDK 37) confirmed `Looper.prepareMainLooper()` is required before initializing `UiAutomation` on SDK 37 and reduced UI tree reads from **`11.4 s` (failing `uiautomator dump`)** to **`~0.43 s`** via the resident `UiDaemon` DEX.

Building on Phase 2, **Phase 3 (`v0.3.0`)** eliminates multi-turn discovery overhead, blind waits, and banner-triggered `STALE_UI_STATE` aborts:

1. **Protocol v2 `wait_settle` (`UiDaemon.java`, `src/core/ui/ui-daemon.ts`, `src/core/ui/daemon/`):** registers an `AccessibilityEvent` listener on-device and waits until window/content change events stay quiet for `quietMs` (capped by `timeoutMs`), falling back cleanly to adaptive snapshot polling on v1 daemons.
2. **Fuzzy `app_manage` Launch + `thenSnapshot` (`src/core/apps/apps.ts`, `src/mcp/server.ts`):** `action: "launch"` accepts `query` (strict package/segment/token matching, 5-minute per-transport cache, fail-closed on ambiguity) plus `thenSnapshot: true` (`settleTimeoutMs` default `2500 ms`), turning 3-turn package lookup + launch + snapshot flows into 1 round-trip.
3. **Banner-Resilient Semantic Actions (`src/core/ui/actions.ts`, `src/core/ui/actions/`):** `tapText` taps matched text bounds directly (exact match outranking clickable substrings, live tree read); `typeInto` verifies post-tap editable focus (tracking unique `class` + `resourceId` across `adjustResize` keyboard shifts so bottom inputs work while wrong pre-focused fields are never cleared or typed into); `waitForText` waits for target text within budget.
4. **Live End-to-End Result (cold-start search flow on Android 17, same agent model):** `110 s` (`v0.1.3`) → `44 s` device ops / `69 s` total (`v0.2.0` DEX v1) → **`38 s` device ops / `57 s` total with `0` `STALE_UI_STATE` errors and `0` screenshots (`v0.3.0`)**.

### Phase 4 (`v0.4.0` — Ultra-Fast Model-Agnostic Phone Use)

Delivered four pure model- and harness-agnostic optimizations (zero API keys, zero LLM SDKs, 100% fail-closed `strict` invariants intact):

1. **Multi-screen semantic batches (`waitSettle`):** `ui_act` adds `waitSettle` (`UiDaemon` v2 `wait_settle` + adaptive fallback) and permits same-package navigation across `tapText`/`typeInto`/`waitForText`/`waitSettle` while keeping `tap`/`swipe`/`ref` pinned to the initial window context. Live Android 17 validation executed `[tapText("Busca"), waitSettle, typeInto(..., "Big Mac", submit: true), waitSettle]` in **`6.1 s` in a single MCP call**.
2. **Parallel launch warm-up:** `app_manage(launch, thenSnapshot: true)` warms up `UiDaemon` and control-only `scrcpy` concurrently (`1.52 s` live launch) and returns `device` so single-device agents skip `device_list`.
3. **Coalesced `strict` guard:** `dumpsys activity activities` + `dumpsys window windows` run in one 64-bit CSPRNG nonce-framed shell call with individual exit-code validation (`367–470 ms` full `strict` snapshots on animated 61-element screens).
4. **Tighter `compact` + optional `delta` snapshots:** omits duplicate `desc === text` and static `#id` tags, and supports `sinceStateHash` + `delta: true` diffs with `refShifts` (live Android 17 check: `3,375 B → 1,110 B`, **`-67%` payload**).

To build and install `palmo-ui-daemon.dex` locally (JDK 17+ and Android SDK `platforms/android-30+` + `build-tools` `d8`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File android-helper\build-dex.ps1
```

On Linux and macOS:

```bash
bash android-helper/build-dex.sh
```

## Phase 5 (v0.5.0 — Real-Time Feel)

### Removals and cleanup

- The experimental persistent H.264 decoder from Phase 2 (`src/core/ui/video-decoder.ts`, `PALMO_PERSISTENT_DECODER`) was removed. It was opt-in and was never validated against a live `scrcpy` + `ffmpeg` pipe. `scrcpy` screenshots use one-shot decoding.
- The UI daemon client (`ui-daemon.ts`) and UI actions (`actions.ts`) were split into submodules without changing their public signatures.
- `android-helper/build-dex.sh` builds the DEX on Linux and macOS, alongside `build-dex.ps1` on Windows. The npm package ships `android-helper/` sources and scripts, never a built DEX.
- The MCP `tools/list` payload was trimmed from 19,599 to 14,042 bytes, and the CLI gained matching `launch`, `snap` and `act` options.

### Smart settle

A quiet accessibility stream can still describe a splash screen. `UiDaemon` v3 reports interactive nodes, text nodes, loading indicators and a settle reason. The host uses `assessUiReadiness(snapshot)` to recognize empty or loading trees without app-specific rules. A positive settle budget lets the capture wait for usable content. Reaching the budget does not prove that the requested content appeared.

### MCP and CLI defaults

The ten MCP tools guide single-device clients directly to `app_manage({ action: "launch", query: "<app>", thenSnapshot: true })`. Package resolution and parallel warm-up precede the compact snapshot. The launch settle budget is 5,000 ms. With `thenSnapshot: true`, `ui_act` defaults to 2,500 ms after navigation, taps or submit. Both budgets allow early completion. Explicit `settleTimeoutMs: 0` disables settling. The CLI equivalent for action batches is `palmo act --then-snapshot --settle-timeout-ms 0`.

### Persistent shell

`TangoAdbTransport` reuses a `shell,v2,raw` channel for sequential commands (and idle persistent shells for `strict` guard reads via a synchronous `#busyShells` mutex with automatic one-shot fallback, preventing deadlocks inside `SerialQueue`). Each command runs in a subshell with unique markers on stdout and stderr. Timeout, truncation or loss of synchronization closes the channel and fails the command. The transport never retries automatically after sending. Busy concurrent reads and `shellBinary` retain isolated sessions. Set `PALMO_PERSISTENT_SHELL=off` to disable reuse.

### Guarded compound actions

`scrollToText` searches beyond the current viewport in one batch. `tapAndWaitChange` checks for a screen change after tapping. Use `waitForText` when the destination must contain specific text. Strict checks apply at each step. After `tapText` or a submitted `typeInto`, `waitSettle` can accept a package transition only if the new context passes the guard. Old references expire and policy blocks stop the batch.

## Setup and snapshot recovery

Check readiness with `palmo doctor [--json]`. Preview stdio settings via `palmo mcp --print-config <client>` and apply them via `palmo mcp --install <client>`.

CLI and MCP share the same action limits and snapshot validation. Use `palmo snap --delta --since-state-hash <hash>` or `ui_snapshot` with `delta: true` and `sinceStateHash`. A hash alone is invalid. Deltas require compact output. For actions, request `--then-snapshot` or `thenSnapshot: true` before setting format or delta. Without an explicit base, action deltas use the expected hash or the last cached tree.

UiDaemon uses prefetch on API 33+, clips bounds, selects relevant windows (caching verified SystemUI bar IDs to skip redundant `getRoot()` IPCs), and exposes `errorText`, `paneTitle` and `heading` when available. `wait_settle` and `assessUiReadiness` treat multi-wrapper empty splash screens and textless skeletons as not ready yet, `app_manage(launch)` confirms guarded `expectedPackage` transitions into `snapshotCache`, and trailing `waitSettle`/`tapAndWaitChange` captures are reused directly for `thenSnapshot: true`. A stale `ref` can recover only with a unique compatible match. On `details.reason` of `target_disappeared`, `target_shifted` or `target_occupied`, capture a fresh tree and reassess the target before acting.

### Live Blind 3-App Cold-Start Progression (`Helium high`)

**POCO X7 Pro (Android 17 / HyperOS 4):**
- `v0.4.0`: `102.10 s` · `20` tool calls
- `v0.5.0`: `98.85 s` · `14` tool calls
- `v0.6.0`: `86.61 s` · `17` tool calls
- `v0.6.1`: `68.81 s` · `12` tool calls · `0` errors · `0` screenshots
- **`v0.7.0`:** **`63.00 s`** · **`10` tool calls** · **`0` errors** · **`0` screenshots** (`-38.3%` time & `-50%` calls vs `v0.4.0`)

**Samsung Galaxy S21 FE (Android 16 / One UI 8.0):**
- `v0.6.1`: `104.97 s` · `16` tool calls
- **`v0.7.0`:** **`88.06 s`** · **`12` tool calls** · **`0` errors** · **`0` screenshots** (`-16.1%` time & `-25%` calls vs `v0.6.1`; warm `UiDaemon` tree `45–55 ms`)
