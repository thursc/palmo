# Real-Time Phone Use Architecture

This document records the Phase 1 latency and reliability improvements delivered in `feat/realtime-phone-use`, alongside the Phase 2 roadmap for sub-50 ms UI tree reads and persistent video decoding without APK installation or root.

## Phase 1 (Delivered)

### Audit 2B Blocker Fixes

- **B1 — Stale hash validation (`src/core/ui/actions.ts`):** When `expectedStateHash` is explicitly provided, `runUiActions` always bypasses `UiSnapshotCache` and performs a fresh `uiautomator` tree dump before accepting the hash. Ref-only batches (without `expectedStateHash`) continue to reuse the cache after a live `strict` guard and `UiWindowContext` check.
- **B2 — `listDevices` hang guard (`src/core/adb/transport.ts`):** `TangoAdbTransport.listDevices()` enforces `listDevicesTimeoutMs` (defaulting to `defaultShellTimeoutMs`) using an `AbortController`. Real/connector paths call `AdbServerClient.createConnection("host:devices-l", { signal })`, race both connect and `readString()`, dispose streams and late-resolving connections, and throw retryable `ADB_TIMEOUT` if the daemon accepts TCP and stalls.
- **B3 — Temp XML cleanup visibility (`src/core/ui/snapshot.ts`):** `rm -f` failures (non-zero `exitCode`, `truncated: true`, or thrown/rejected transport error) are never swallowed. Failures emit a sanitized warning via `cleanupWarning` (on `UiSnapshot`, `CompactUiSnapshot`, and `UiSnapshotWithContext`) plus `onCleanupWarning` or `process.stderr`, without leaking XML/`stdout` content or masking primary errors such as `POLICY_BLOCKED`.

### Round-Trip & Latency Improvements (Before → After)

| Area | Before | After | Key Mechanism |
| --- | --- | --- | --- |
| **R1** Control-only `scrcpy` touch (`src/core/ui/scrcpy.ts`) | `10` `dumpsys window displays` calls per 10 `tap`/`swipe` gestures (`1`/gesture) | **`≤1`** call per 5 s TTL window (`1`/batch) | Per-session display cache (`DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS = 5_000`) with coalesced refresh and invalidation on TTL expiry, clock skew, `invalidateDisplayCache()`, `dumpsys`/control errors, disconnect, or reconnect. |
| **R2** `device_diag` (`src/core/diag/diagnostics.ts`, `src/core/adb/transport.ts`) | `5` sequential ADB shell waves | **`1`** concurrent wave (peak = `5`) | `Promise.allSettled` + `{ allowConcurrent: true }` across `getprop`, `dumpsys battery`, `dumpsys power`, `cat /proc/meminfo`, and `df -k /data`, preserving schema and error priority. |
| **R3** Open-mode `scrcpy` screenshots (`src/core/ui/scrcpy.ts`, `src/core/ui/screenshot.ts`) | `resetVideo()` triggered at GOP > `10` (300 ms timeout tears down session); `ffmpeg` spawned even for unchanged idle frames; caller/`ffmpeg` errors tore down warm sessions | GOP reset threshold raised to **`60`**; **`0`** `ffmpeg` spawns on unchanged idle frames; warm session preserved on `FFMPEG_UNAVAILABLE`, `INVALID_ARGUMENTS`, `POLICY_BLOCKED` | `#videoFrameVersion`-keyed PNG cache active **only** in `open` mode (`!requireFresh && retainIdleFrames && !beforeDecode`), cleared on any new packet, buffer clear, or disconnect. `strict` mode guarantees (`forceNewSession`, `requireFresh`, `resetVideo()`, `beforeDecode` before `ffmpeg`, wipe & close in `finally`) are unchanged. |
| **R4** Smart wait / UI settle (`src/core/ui/actions.ts`, `src/mcp/server.ts`) | Fixed manual `wait` guesses before `thenSnapshot` | Optional adaptive `settleTimeoutMs` (`0..10_000`, omitted by default) | When `thenSnapshot: true` and `settleTimeoutMs > 0`, polls with adaptive delays (`100 → 150 → 200 ms`, capped to budget) until two consecutive snapshots share `stateHash` without context drift (or returns latest capture at budget ceiling; `POLICY_BLOCKED` propagates immediately). Fully backwards-compatible MCP schema. |
| **R5** Dead code & test determinism (`src/core/ui/snapshot.ts`, `tests/unit/adb-transport.test.ts`) | Unused `captureUiSnapshotInQueue` export; wall-clock `65 ms` / `90 ms` timeout test | Dead wrapper removed; deterministic fake timers | Verified zero callers before deletion; replaced real sleeps with `vi.useFakeTimers()`. |

---

## Phase 2 Roadmap — Resident DEX Helper (`phonedriver`-Inspired)

To move beyond the structural floor of `uiautomator dump` + `cat` + `rm` (~1–3 s per snapshot) and per-frame `ffmpeg` process spawns, Phase 2 adopts the minimal on-device daemon pattern popularized by [`hridaya423/phonedriver`](https://github.com/hridaya423/phonedriver) — with **no APK install** and **no root**:

```text
Palmo MCP/CLI (Node.js)
  │
  ├── ADB shell / forward socket ──► app_process (minimal pinned DEX in /data/local/tmp)
  │                                    ├── Resident UiAutomation
  │                                    │     • FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES
  │                                    │     • Runtime-probed clearCache() before reads
  │                                    └── Structured JSON/binary tree framing (~13–40 ms)
  │
  └── scrcpy v3 video stream ───────► Persistent H.264 decoder (open mode)
                                       (strict mode: fresh frame + pre/post guard before decode)
```

### Design Pillars

1. **Minimal DEX via `app_process`:**
   - Distributed like `scrcpy-server` via explicit pinned-SHA-256 sync (`PALMO_DATA_DIR/bin/`), never downloaded implicitly during runtime calls.
   - Launched through `app_process` over a framed local stream; torn down cleanly on session close or transport disconnect.
2. **Resident `UiAutomation` without breaking user accessibility:**
   - Connects with `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES` so TalkBack, password autofill, or OEM accessibility services keep running.
3. **Explicit `clearCache()` with API-level compatibility:**
   - Window-state listeners alone miss content-only updates within the same window. Before reading nodes, invoke `clearCache()` using runtime method discovery (handling signature differences on Android 12 / API 31+ to avoid `NoSuchMethodException`).
   - Target UI tree latency: **~13–40 ms** per snapshot (down from ~1–3 s for `uiautomator dump`).
4. **Persistent H.264 decoder (`open` mode):**
   - Replace per-capture `ffmpeg` process spawns with a persistent decoder pipeline fed SPS/PPS + GOP packets from the warm `scrcpy` stream, bounded by memory and watchdog limits.
5. **Unchanged Privacy & Guard Contract:**
   - Every Phase 2 UI tree read or video frame must remain gated by `assertUiAllowed` (`strict` default: `FLAG_SECURE`, `KEYGUARD_ACTIVE`, `NOTIFICATION_SHADE_ACTIVE`, `policies/sensitive-apps.yaml`, and `PALMO_FORCE_STRICT`).
   - `strict` mode continues to enforce pre- and post-flight TOCTOU validation before returning any UI nodes or decoding/saving any pixel data, tearing down continuous capture streams after each authorized operation.
