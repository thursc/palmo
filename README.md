English | [Português (Brasil)](./README.pt-BR.md)

# Palmo

[![CI](https://github.com/thursc/palmo/actions/workflows/ci.yml/badge.svg)](https://github.com/thursc/palmo/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@thursc/palmo)](https://www.npmjs.com/package/@thursc/palmo)
[![License: MIT](https://img.shields.io/badge/License-MIT-4B5563)](./LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24-339933)](./package.json)

**Safe, fast, reversible Android control for AI agents and terminals — over USB or Wi-Fi, with no root and no companion app.**

Local CLI, `stdio` MCP server (10 tools), and portable agent skill for diagnosing, optimizing, cleaning, and operating Android phones and tablets. MIT-licensed, model-agnostic, and harness-agnostic.

---

## Why Not Just Raw `adb`?

Giving an AI agent unrestricted `adb shell` works for single developer commands (`adb logcat`), but breaks down quickly on real phones:

1. **Safety boundaries live outside the prompt.** Raw `adb shell` lets a mistaken or prompt-injected agent read 2FA codes from notifications, screenshot banking apps, run `rm -rf /sdcard/DCIM`, dial `tel:` intents, or disable critical OEM services into a bootloop. Palmo enforces fail-closed `strict` guards (host-lockable via `PALMO_FORCE_STRICT=1`), anti-bootloop OEM lists, `http(s)`-only URLs, and reversible `/sdcard/.palmo-trash/` quarantine with zero `rm -rf`.
2. **Lower latency and token cost for UI automation.** Raw `uiautomator dump` returns `100–250 KB` of XML that spills past MCP inline limits and forces follow-up parsing scripts, while `adb shell input` takes `~400–800 ms` per action and breaks non-ASCII text. Palmo returns compact `< 4 KB` `e1..eN` trees inline, caches guard-verified snapshots between consecutive actions, batches multi-step inputs, and injects taps/Unicode text over a warm `scrcpy` channel, typically in `< 50 ms` (a periodic display-geometry refresh adds an ADB round-trip).
3. **Reversible mutations and drift checks.** Ad-hoc shell edits leave no rollback trail. Palmo previews changes with `--dry-run`, records pre-mutation history before writing, reverts in exact reverse order with `palmo undo <historyId>`, and verifies post-reboot compliance with `palmo verify`.
4. **Real Android 11–17 and OEM quirks handled once.** Primary-user `--user 0` scoping (avoiding Secure Folder / work profile `SecurityException`), Android 16/17 activity/window focus parsing, Toybox `du` permission-denied workarounds, and `MediaStore` + `dumpsys diskstats` hybrid storage analysis that finishes in seconds instead of timing out over FUSE on 256–512 GB devices.

| Task | Raw `adb` | `palmo` |
| :--- | :--- | :--- |
| **Read UI screen** | `100–250 KB` raw XML + shell parsing scripts | **`< 4 KB`** compact `e1..eN` inline + guard-verified cache |
| **Tap, type & multi-step input** | `~400–800 ms`/step via `adb input`, ASCII-limited | Typically **`< 50 ms`** on a warm `scrcpy` channel, Unicode & multi-step batches |
| **Privacy & destructive safety** | None — depends on the model not making mistakes | **Fail-closed `strict` guard**, `PALMO_FORCE_STRICT=1`, zero `rm -rf` |
| **Debloat & YAML profiles** | Manual package guesses, no rollback | **UAD-ng + anti-bootloop OEM lists**, `--dry-run`, `undo` & `verify` |
| **Storage analysis (large devices)** | `du`/`find` over FUSE can time out (`> 60 s`) on `Android/` | **`~3–10 s`** hybrid `MediaStore` + `diskstats` + `du` (`< 8 KB` inline) |
| **Transport & multi-device** | Manual serial management | **USB & Wi-Fi ADB** with fail-closed multi-device ambiguity guard |

---

## Required vs. Optional

| Component | Required? | Purpose | How to get it |
| :--- | :--- | :--- | :--- |
| **Node.js `>= 24` LTS** | **Required** | Runs the `palmo` CLI and MCP server | [nodejs.org](https://nodejs.org/) or package manager |
| **`adb` (Android Platform Tools)** | **Required** | Official local ADB bridge (`127.0.0.1:5037`) over USB or Wi-Fi | `winget` / `brew` / `apt` (Step 1 below) |
| **`scrcpy-server` v3.3.4** *(89 KB)* | Optional *(recommended)* | Enables ~10x faster UI input (input typically `< 50 ms` on a warm `scrcpy` binary control channel, excluding periodic display refreshes and guard checks; requires `palmo scrcpy sync` or `PALMO_SCRCPY_SERVER_PATH`); official Apache-2.0 binary verified by pinned SHA-256 and auto-detected | `palmo scrcpy sync` |
| **UAD-ng catalog** | Optional *(required for `debloat`)* | Curated community catalog required by `palmo debloat` for safe system package debloating (stored outside Git) | `palmo uad sync` |
| **`ffmpeg`** | Optional | Faster frame decoding for `scrcpy` screenshots; under `--driver auto`, screenshots fall back automatically to standard Android `screencap` when absent (`--driver scrcpy` requires both `scrcpy-server` and `ffmpeg`) | Install on `PATH` or set `PALMO_FFMPEG_PATH` |
| **`palmo-ui-daemon.dex`** *(~24 KB)* | Optional | Resident `app_process` + `UiAutomation` helper (no APK, no root) for fast UI snapshots and event-driven `wait_settle` even on animated screens where `uiautomator dump` times out; auto-detected in `PALMO_DATA_DIR/bin/` with transparent fallback to `uiautomator dump` | Build with `android-helper/build-dex.ps1` (Windows) or `android-helper/build-dex.sh` (Linux/macOS); see [`android-helper/README.md`](./android-helper/README.md) |

Core diagnostics, app management, settings-only profiles, and standard ADB UI control work with only **Node.js 24+** and **`adb`** (`palmo debloat` requires syncing the UAD-ng catalog via `palmo uad sync`, and the warm low-latency `scrcpy` input channel requires `palmo scrcpy sync` or `PALMO_SCRCPY_SERVER_PATH`). No third-party binaries or GPLv3 datasets are bundled in the repository.

---

## Quick Start

### 1. Install Node.js 24+ and `adb`

- **Windows (PowerShell):**
  ```powershell
  winget install OpenJS.NodeJS.LTS
  winget install Google.PlatformTools
  ```
- **macOS (Homebrew):**
  ```bash
  brew install node@24 android-platform-tools
  ```
  *(Ensure Homebrew's `node@24` `bin` directory is on your `PATH` and verify with `node --version`.)*
- **Linux (Debian / Ubuntu):**
  ```bash
  sudo apt update && sudo apt install -y adb
  # Install Node.js >= 24 LTS via NodeSource, nvm, or your distro package
  ```

### 2. Enable USB or Wireless Debugging on Android

1. Open **Settings → About phone → Software information** (or **About device**) and tap **Build number** 7 times (on Xiaomi/POCO/Redmi, tap **OS version / HyperOS / MIUI version**).
2. Open **Settings → Developer options** and enable **USB debugging** (or **Wireless debugging** on Android 11+).
3. **USB:** connect the cable with the screen unlocked, select **File transfer** if prompted, and confirm **"Always allow from this computer"**.
4. **Wi-Fi (Android 11+, optional):** open **Developer options → Wireless debugging**, tap **Pair device with pairing code**, run `adb pair <ip>:<pair-port> <code>`, and then `adb connect <ip>:<connect-port>` if not auto-discovered via mDNS.
5. **OEM notes:**
   - **Samsung (One UI 6+):** disable **Settings → Security and privacy → Auto Blocker** if enabled, or USB commands and APK installs will be blocked.
   - **Xiaomi / POCO / Redmi:** also enable **USB debugging (Security settings)** to allow UI tap and text injection.
   - **OnePlus / OPPO / Realme (OxygenOS / ColorOS):** enable **Disable permission monitoring** in **Developer options** so ADB installs and settings/UI actions succeed.

### 3. Install and Verify

**Via npm (fastest):**
```bash
npm install -g @thursc/palmo
palmo devices
```
*(Or run without installing globally: `npx -y @thursc/palmo devices`.)*

**Or from source:**
```bash
git clone https://github.com/thursc/palmo.git
cd palmo
npm ci
npm run build
npm link

palmo devices
```

### 4. Optional Extras (1 command each)

```bash
# Fast UI input (typically < 50 ms on a warm scrcpy channel) using official scrcpy-server v3.3.4 (SHA-256 verified, auto-detected):
palmo scrcpy sync

# Required for palmo debloat: community UAD-ng catalog for safe system debloat (dry-run by default):
palmo uad sync
```

---

## CLI Reference

Pass `--json` to CLI commands for structured output (not applicable to `palmo mcp`, which speaks MCP JSON-RPC over `stdio`) and `-d <serial>` (or `--device <serial>`) on device-targeting commands when multiple Android devices are connected (not applicable to `palmo mcp`, `palmo uad sync`, or `palmo scrcpy sync`). Under `--json`, successful responses are written to `stdout` and structured errors (`{ "error": { "code", "message", "retryable" } }`) are written to `stderr`.

### Diagnostics (read-only)
```bash
palmo devices                       # List connected devices (serial, model, OEM, Android version)
palmo info                          # Device summary (model, OEM, Android version, battery, display, storage)
palmo diag                          # Structured diagnostics (battery, wakelocks, RAM, /data)
```

### Apps & URLs
```bash
palmo apps                          # List primary-user apps (--user, --system, --disabled, --query <text>)
palmo apps --user --query maps      # Filter installed packages by case-insensitive substring
palmo install ./app.apk             # Install a local APK onto the device
palmo launch com.example.app        # Launch an app by package name
palmo launch --query maps --then-snapshot  # Fuzzy launch + settled snapshot (--settle-timeout-ms <ms>)
# Launch snapshot options: --mode strict|open --lock-ui --allow-ui --format compact|full --max-nodes <n>
palmo stop com.example.app          # Force-stop an app by package name
palmo open-url https://example.com  # Open an http:// or https:// URL
```

### Safe Debloat & Undo
```bash
palmo uad sync                      # Fetch/update UAD-ng catalog in local cache
palmo debloat                       # Dry-run preview (default) on system packages (-s --user 0)
palmo debloat --apply               # Apply safe disables and print a reversible <historyId>
palmo undo <historyId>              # Revert recorded changes in exact reverse order
```

Optional flags for `debloat`: `--include-advanced`, `--action disable|suspend|uninstall` (`suspend` is a safe, reversible alternative on modern OEMs such as HyperOS / Android 16–17 where `disable-user` is blocked; `uninstall` requires confirmed system-partition APKs), and repeatable `--pkg <package>`.

### Declarative YAML Profiles
Ready-to-use examples live in [`profiles/examples/`](./profiles/examples/) (`personal-safe.yaml`, `kiosk-display.yaml`, `automation-device.yaml`). Put personal profiles in `profiles/local/` (gitignored).

```bash
palmo apply profiles/examples/personal-safe.yaml --dry-run   # Preview diff without changing the device
palmo apply profiles/examples/personal-safe.yaml             # Apply idempotently and record <historyId>
palmo verify profiles/examples/personal-safe.yaml            # Check compliance (exit 0/1)
palmo undo <historyId>                                       # Revert packages, settings, appops, standby buckets, Doze batteryWhitelist
```

> **Note:** Applying a profile mutates only device state (`packages`, `settings`, `appops`, `standbyBuckets`, `batteryWhitelist` (Doze)). Profile fields `guardMode` and `lockUiByDefault` are declarative metadata and are **not** persisted for subsequent commands — pass `--mode` (`guardMode`) and `--lock-ui` (`lockUiByDefault`) explicitly per CLI or MCP UI call.
>
> **Reboot persistence tip:** After disabling, suspending, or uninstalling packages with `palmo apply` or `palmo debloat --apply`, wait ~15 seconds before running `adb reboot` (or reboot from the device's power menu) so Android's `PackageManagerService` flushes `package-restrictions.xml` to disk.

### Safe Storage Analysis & Reversible Quarantine (`/sdcard` Sandbox)
Inspect shared user storage metadata (never reading file contents) and organize or quarantine files reversibly with zero `rm -rf`:

```bash
palmo storage analyze --path /sdcard --limit 20 --min-size-mb 10   # Fast hybrid breakdown (MediaStore + diskstats + top dirs, APKs, trash)
palmo storage analyze --include-android                            # Also scan /sdcard/Android/data and /sdcard/Android/obb (slower on FUSE)
palmo storage list --path /sdcard/Download --limit 50              # Direct entries (metadata only)
palmo storage trash /sdcard/Download/old.apk                       # Dry-run preview (default)
palmo storage trash /sdcard/Download/old.apk --apply               # Move to /sdcard/.palmo-trash/<historyId>/
palmo storage move /sdcard/Download/doc.pdf /sdcard/Documents/doc.pdf --apply  # Organize/rename reversibly
palmo undo <historyId>                                             # Restore quarantined or moved files in reverse order
```

- **Fast FUSE-friendly analysis:** `storage analyze` on `/sdcard` skips slow `/sdcard/Android/data` and `/sdcard/Android/obb` FUSE trees by default (reporting them in `excludedPaths`; opt in with `--include-android` / `includeAndroid: true`), summarizes `/sdcard/Android/media` and `largestFiles` via Android's read-only `MediaStore` index with automatic `find` fallback, and attaches best-effort aggregate totals from `dumpsys diskstats` (`storageSummary`).
- **Path sandbox:** strictly limited to `/sdcard` (and `/storage/emulated/0`, canonicalized to `/sdcard`); rejects traversal (`..`/`.`), symlinks, overwrites, `/sdcard` itself, and `/sdcard/.palmo-trash` mutations.
- **Strict protection (`--mode strict|open`):** `strict` (default) blocks `trash` and `move` on `/sdcard/DCIM` (including `DCIM/Camera`), `/sdcard/Android/data`, `/sdcard/Android/obb`, WhatsApp `Databases`/`Backups`, and any ancestor containing them (respecting `PALMO_FORCE_STRICT=1`).

### UI Control (`strict` guard mode by default)
```bash
palmo scrcpy sync                                            # Optional: cache verified scrcpy-server v3.3.4 (--force to re-download)
palmo snap                                                   # Compact clickable element tree (e1..eN) + stateHash (--compact with --json)
palmo act --actions '[{"type":"tap","ref":"e1"}]' \
  --expected-hash <stateHash> --then-snapshot                # Run a batch (tap/type/swipe/key/wait, scrollToText, tapAndWaitChange, ...)
palmo act --actions-file actions.json --then-snapshot        # Shell-safe batch from UTF-8 JSON file (max 64 KiB; PowerShell/Linux/macOS)
palmo act --actions - --json < actions.json                  # Or read batch JSON from stdin (max 64 KiB; PowerShell: Get-Content -Raw actions.json | palmo act --actions -)
palmo act --actions-file actions.json --then-snapshot --settle-timeout-ms 0  # Disable auto-settle
palmo screenshot --out screen.png                            # On-demand resized PNG screenshot
```

- **Snapshot options:** `snap` and `act` also accept `--since-state-hash`, `--delta`, `--format <compact|full|delta>`, and `--max-nodes` (`act` needs `--then-snapshot` for the delta/format ones). The delta cache is in memory per process, so a new CLI invocation can return the compact tree with `deltaFallback: "cache_miss"`. `--max-dimension` belongs only to `palmo screenshot`.

- **Driver (`--driver auto|adb|scrcpy`):** defaults to `auto`, using `scrcpy` automatically when available (`palmo scrcpy sync`, plus `ffmpeg` for screenshots) and falling back to standard ADB (`input` / `screencap`) otherwise. Passing `--driver scrcpy` explicitly disables fallback and requires `scrcpy-server` (plus `ffmpeg` for `screenshot`).
- **Semantic UI actions & fast launch (MCP):** `ui_act` supports banner-resilient `tapText`, `typeInto` (focus-verified across Android keyboard shifts; without `ref`/`textMatch` it types into the only focused editable field, so `tapText` → `waitSettle` → `typeInto` fits in one turn), `scrollToText` (search beyond the viewport), `tapAndWaitChange` (tap and check that the screen changed), `waitForText`, and `waitSettle` (same-package multi-screen batches in one turn) alongside coordinate/`ref` actions (`tap`/`type`/`swipe`/`key`/`wait`). `app_manage` (`action: "launch"`) accepts a fuzzy `query` (e.g. `"maps"`, cached for 5 min, fail-closed on ambiguity) with `thenSnapshot: true` to launch, warm up `UiDaemon` + `scrcpy` in parallel, settle, and return `device` + snapshot in a single round-trip.
- **Snapshot format, deltas & settle:** CLI `palmo snap --json` preserves the full `UiElement[]` schema by default (pass `--compact` for concise single-line element entries). In MCP, `ui_snapshot` (`mode: "snapshot"`) and `ui_act` (`thenSnapshot: true`) support `format: "compact" | "full"` (default `"compact"`, `< 4 KB` for typical screens), optional `sinceStateHash` + `delta: true` diffs for lower token overhead, and `settleTimeoutMs` (`0..10000 ms`) for event-driven (`UiDaemon` v3 `wait_settle`) or adaptive settling. Auto-settle is on by default with `thenSnapshot: true` (up to 5 s on launch; 2.5 s in `ui_act` after navigation, taps or submit); pass `settleTimeoutMs: 0` to disable it. The `strict` guard coalesces `dumpsys` checks into a single nonce-framed shell command while keeping all fail-closed invariants intact; when `palmo-ui-daemon.dex` is present in `PALMO_DATA_DIR/bin/`, snapshots use the resident `app_process` daemon automatically and fall back to `uiautomator dump` if unavailable.
- **Guard mode (`--mode strict|open`):** defaults to `strict` and is passed per CLI or MCP call (never persisted by `palmo apply`). Use `--mode open` only on dedicated devices without personal accounts. Use `--lock-ui` (`lockUiByDefault`) / `--allow-ui` (`allowUi`) per call when restricting UI access in `strict` mode.

---

## MCP Server (`palmo mcp`) & Agent Skill

`palmo mcp` starts a **`stdio`-only** MCP server (no open HTTP port) exposing **10 tools**:

`device_list`, `device_info`, `device_diag`, `app_manage`, `debloat`, `profile_apply`, `storage_manage`, `undo`, `ui_snapshot`, `ui_act`.

Run `palmo doctor [--json]` to check Node, ADB, device authorization, scrcpy and the daemon SHA-256. Exit 1 means `blocked`. Both `ready` and `degraded` exit 0. Follow `nextSteps` to restore missing helpers.

Use `palmo mcp --print-config <client>` for a read-only preview or `palmo mcp --install <client> [--config-path <path>]` to register `npx -y @thursc/palmo mcp`. Both accept `--json`. Choose `antigravity`, `claude` (Claude Code), `cursor` (JSON) or `codex` (TOML). Installation backs up changed files as `.bak.<timestamp>` before replacement. For ambiguous TOML, merge the preview manually. Plain `palmo mcp` starts stdio.

CLI and MCP share the same action limits and snapshot validation. Use `palmo snap --delta --since-state-hash <hash>` or `ui_snapshot` with `delta: true` and `sinceStateHash`. A hash alone is invalid. Deltas require compact output. For actions, request `--then-snapshot` or `thenSnapshot: true` before setting format or delta. Without an explicit base, action deltas use the expected hash or the last cached tree.

UiDaemon uses prefetch on API 33+, clips bounds, selects relevant windows and exposes `errorText`, `paneTitle` and `heading` when available. A stale `ref` can recover only with a unique compatible match. On `details.reason` of `target_disappeared`, `target_shifted` or `target_occupied`, capture a fresh tree and reassess the target before acting.

### JSON MCP Clients (`mcpServers`)

```json
{
  "mcpServers": {
    "palmo": {
      "command": "npx",
      "args": ["-y", "@thursc/palmo", "mcp"]
    }
  }
}
```

*(If installed globally via `npm install -g @thursc/palmo` or `npm link`, use `"command": "palmo"` and `"args": ["mcp"]`; from source without linking, point `"command": "node"` to `"/path/to/palmo/dist/cli/index.js"`.)*

### YAML MCP Clients (`mcp_servers`)

```yaml
mcp_servers:
  palmo:
    command: "npx"
    args: ["-y", "@thursc/palmo", "mcp"]
```

### Portable Agent Skill

Copy [`skills/palmo/SKILL.md`](./skills/palmo/SKILL.md) into your agent harness skills directory to enforce the 3-tier control workflow (direct ADB first → structured `e1..eN` UI tree → on-demand screenshot) and default safety rules across models.

---

## Multi-Device & Parallel Agents

Palmo works out of the box with multiple Android devices connected simultaneously over USB and Wi-Fi ADB, including parallel CLI or MCP agent sessions:

- **Pin the target serial:** run `device_list` (or `palmo devices`) once and pass `device: "<serial>"` / `--device <serial>` on every call — even with a single device connected — to prevent `AMBIGUOUS_DEVICE` if another device attaches mid-session.
- **Per-session default (`PALMO_DEVICE`):** set `PALMO_DEVICE=<serial>` for a terminal or MCP process; explicit `device` / `--device` always takes precedence, while `device_list` / `palmo devices` always lists all connected devices.
- **Parallel isolation & concurrency limits:** within a single CLI/MCP process, `SerialQueue` serializes mutations per serial without blocking other devices; `scrcpy` sessions, UI snapshot caches, and atomic `.tmp` writes (`history/`, `cache/`, `bin/`) stay isolated across devices and processes. Because `SerialQueue` is in-process (not a cross-process lock), assign one mutating agent/session per device serial.
- **Shared ADB daemon:** all USB and Wi-Fi devices share `127.0.0.1:5037` — never run `adb kill-server` while other sessions may be active.

---

## Security & Privacy Summary

- **Fail-closed `strict` UI guard:** blocks `snap`, `screenshot`, and `act` when a sensitive app ([`policies/sensitive-apps.yaml`](./policies/sensitive-apps.yaml)), `FLAG_SECURE` window, lock screen (`KEYGUARD_ACTIVE`), expanded notification shade (`NOTIFICATION_SHADE_ACTIVE`), or unparseable system output is detected. Blocks `KEYCODE_NOTIFICATION` in `strict` mode, never reads notifications or clipboard, and supports `PALMO_FORCE_STRICT=1` to lock out `open` mode on personal hosts.
- **Anti-drift batch checks (`STALE_UI_STATE`):** validates `expectedStateHash` before execution, tracks window/activity context mid-batch, and aborts on the first real UI drift or target mismatch.
- **Anti-bootloop & reversibility:** blocks critical OEM/AOSP packages ([`policies/oem-protected.yaml`](./policies/oem-protected.yaml)) and UAD `Unsafe` packages, scopes automatic debloat to system packages (`-s --user 0`), and records reversible history in `PALMO_DATA_DIR/history/`.
- **Sandboxed storage quarantine:** restricts `storage` commands to `/sdcard`, never runs `rm -rf`, refuses symlinks and overwrites, protects `DCIM`, `Android/data`, `Android/obb`, and WhatsApp backups/databases in `strict` mode (with `PALMO_FORCE_STRICT=1` enforcement), and records reversible undo history.
- **Strict input validation:** POSIX shell escaping on ADB arguments, `http://`/`https://`-only `open-url`, and pinned SHA-256 verification on `scrcpy-server` downloads.

See [`SECURITY.md`](./SECURITY.md) for the full threat model and vulnerability reporting process.

---

## Environment Variables (all optional)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PALMO_DATA_DIR` | `%LOCALAPPDATA%\palmo` (Windows) · `~/.local/share/palmo` (Linux/macOS) | Local cache (`uad_lists.json`, `scrcpy-server-v3.3.4`, `palmo-ui-daemon.dex`) and `undo` history |
| `PALMO_DEVICE` | *(unset)* | Default target device serial when `--device` / MCP `device` is omitted (overridden by explicit serial; ignored by `palmo devices` / `device_list`) |
| `PALMO_ADB_PATH` | `adb` on `PATH` | Explicit path to the `adb` binary |
| `PALMO_SCRCPY_SERVER_PATH` | Auto-detected at `PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4` | Manual override for a local `scrcpy-server` v3.x binary |
| `PALMO_FFMPEG_PATH` | `ffmpeg` on `PATH` | Manual override for `ffmpeg` used in `scrcpy` frame decoding |
| `PALMO_UI_DAEMON` | `auto` | Controls the optional resident UI daemon (`auto`: use if the `.dex` exists; `on`: enable explicitly; both fall back safely to `uiautomator dump` if it is missing or fails; `off`: disable) |
| `PALMO_PERSISTENT_SHELL` | enabled | Reuses one ADB shell channel for sequential commands; set `off` (or `0` / `false`) to disable |
| `PALMO_UI_DAEMON_PATH` / `PALMO_UI_DAEMON_SHA256` | Auto-detected at `PALMO_DATA_DIR/bin/palmo-ui-daemon.dex` (+ `.sha256` sidecar) | Manual path override and optional pinned SHA-256 verification for `palmo-ui-daemon.dex` |
| `PALMO_FORCE_STRICT` | *(unset)* | Set to `1` or `true` to enforce `strict` guard mode host-side and reject `--mode open` / `guardMode: "open"` |

---

## Development & Testing

All automated tests run in an isolated sandbox using mocks and `os.tmpdir()` — they never connect to real hardware, `:5037`, or the network:

```bash
npm run lint
npm run typecheck
npm run build
npm test
```

## Go Deeper

- [`docs/architecture.md`](./docs/architecture.md) — System layers, ADB/scrcpy transport, privacy guard, storage sandbox, debloat, profiles, and MCP contract
- [`docs/realtime-architecture.md`](./docs/realtime-architecture.md) — Real-time phone-use optimizations, resident `app_process` UI daemon, smart settle and persistent shell
- [`android-helper/README.md`](./android-helper/README.md) — Building (Windows, Linux, macOS) and verifying `palmo-ui-daemon.dex` locally with JDK 17+ and Android `d8`
- [`SECURITY.md`](./SECURITY.md) — Threat model, `strict` mode, `PALMO_FORCE_STRICT=1`, HTTPS exceptions, and vulnerability reporting
- [`skills/palmo/SKILL.md`](./skills/palmo/SKILL.md) — Portable 3-tier agent skill ready for any MCP client
- [`docs/linux-server-24x7.md`](./docs/linux-server-24x7.md) — Optional 24/7 Linux host setup with `systemd` and user/network isolation
- [`AGENTS.md`](./AGENTS.md) — Contributor & coding-agent guidelines, isolated test sandbox, and MIT hygiene rules
- [`llms.txt`](./llms.txt) — Compact machine-readable repository index
- [`LICENSE`](./LICENSE) — MIT license
