English | [Português (Brasil)](./README.pt-BR.md)

# Palmo

Local CLI, `stdio` MCP server (10 tools), and portable agent skill for controlling, diagnosing, and optimizing Android phones and tablets over USB. MIT-licensed, no root required, no companion Android app, model-agnostic, and harness-agnostic.

---

## Required vs. Optional

| Component | Required? | Purpose | How to get it |
| :--- | :--- | :--- | :--- |
| **Node.js `>= 24` LTS** | **Required** | Runs the `palmo` CLI and MCP server | [nodejs.org](https://nodejs.org/) or package manager |
| **`adb` (Android Platform Tools)** | **Required** | Official local ADB bridge (`127.0.0.1:5037`) over USB | `winget` / `brew` / `apt` (Step 1 below) |
| **`scrcpy-server` v3.3.4** *(89 KB)* | Optional *(recommended)* | Enables ~10x faster UI input (`< 50 ms` per action on a warm `scrcpy` binary control channel; requires `palmo scrcpy sync` or `PALMO_SCRCPY_SERVER_PATH`); official Apache-2.0 binary verified by pinned SHA-256 and auto-detected | `palmo scrcpy sync` |
| **UAD-ng catalog** | Optional *(required for `debloat`)* | Curated community catalog required by `palmo debloat` for safe system package debloating (stored outside Git) | `palmo uad sync` |
| **`ffmpeg`** | Optional | Faster frame decoding for `scrcpy` screenshots; under `--driver auto`, screenshots fall back automatically to standard Android `screencap` when absent (`--driver scrcpy` requires both `scrcpy-server` and `ffmpeg`) | Install on `PATH` or set `PALMO_FFMPEG_PATH` |

Core diagnostics, app management, settings-only profiles, and standard ADB UI control work with only **Node.js 24+** and **`adb`** (`palmo debloat` requires syncing the UAD-ng catalog via `palmo uad sync`, and the warm `< 50 ms` `scrcpy` input channel requires `palmo scrcpy sync` or `PALMO_SCRCPY_SERVER_PATH`). No third-party binaries or GPLv3 datasets are bundled in the repository.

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

### 2. Enable USB Debugging on Android

1. Open **Settings → About phone → Software information** (or **About device**) and tap **Build number** 7 times (on Xiaomi/POCO/Redmi, tap **OS version / HyperOS / MIUI version**).
2. Open **Settings → Developer options** and enable **USB debugging**.
3. Connect the device via USB with the screen unlocked, select **File transfer** if prompted, and confirm **"Always allow from this computer"**.
4. **OEM notes:**
   - **Samsung (One UI 6+):** disable **Settings → Security and privacy → Auto Blocker** if enabled, or USB commands and APK installs will be blocked.
   - **Xiaomi / POCO / Redmi:** also enable **USB debugging (Security settings)** to allow UI tap and text injection.
   - **OnePlus / OPPO / Realme (OxygenOS / ColorOS):** enable **Disable permission monitoring** in **Developer options** so ADB installs and settings/UI actions succeed.

### 3. Clone, Build, and Verify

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
# Fast UI control (< 50 ms per action on a warm scrcpy channel) using official scrcpy-server v3.3.4 (SHA-256 verified, auto-detected):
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

Optional flags for `debloat`: `--include-advanced`, `--action disable|uninstall` (`uninstall` requires confirmed system-partition APKs), and repeatable `--pkg <package>`.

### Declarative YAML Profiles
Ready-to-use examples live in [`profiles/examples/`](./profiles/examples/) (`personal-safe.yaml`, `kiosk-display.yaml`, `automation-device.yaml`). Put personal profiles in `profiles/local/` (gitignored).

```bash
palmo apply profiles/examples/personal-safe.yaml --dry-run   # Preview diff without changing the device
palmo apply profiles/examples/personal-safe.yaml             # Apply idempotently and record <historyId>
palmo verify profiles/examples/personal-safe.yaml            # Check compliance (exit 0/1)
palmo undo <historyId>                                       # Revert packages, settings, appops, standby buckets
```

> **Note:** Applying a profile mutates only device state (`packages`, `settings`, `appops`, `standbyBuckets`). Profile fields `guardMode` and `lockUiByDefault` are declarative metadata and are **not** persisted for subsequent commands — pass `--mode` (`guardMode`) and `--lock-ui` (`lockUiByDefault`) explicitly per CLI or MCP UI call.
>
> **Reboot persistence tip:** After disabling or uninstalling packages with `palmo apply` or `palmo debloat --apply`, wait ~15 seconds before running `adb reboot` (or reboot from the device's power menu) so Android's `PackageManagerService` flushes `package-restrictions.xml` to disk.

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
  --expected-hash <stateHash> --then-snapshot                # Run tap/type/swipe/key/wait batch
palmo screenshot --out screen.png                            # On-demand resized PNG screenshot
```

- **Driver (`--driver auto|adb|scrcpy`):** defaults to `auto`, using `scrcpy` automatically when available (`palmo scrcpy sync`, plus `ffmpeg` for screenshots) and falling back to standard ADB (`input` / `screencap`) otherwise. Passing `--driver scrcpy` explicitly disables fallback and requires `scrcpy-server` (plus `ffmpeg` for `screenshot`).
- **Snapshot format:** CLI `palmo snap --json` preserves the full `UiElement[]` schema by default (pass `--compact` for concise single-line element entries). In MCP, `ui_snapshot` (`mode: "snapshot"`) and `ui_act` (`thenSnapshot: true`) support `format: "compact" | "full"` and default to `"compact"` (`< 4 KB` for typical screens) alongside a short-TTL guard-verified snapshot cache that avoids redundant pre-action dumps.
- **Guard mode (`--mode strict|open`):** defaults to `strict` and is passed per CLI or MCP call (never persisted by `palmo apply`). Use `--mode open` only on dedicated devices without personal accounts. Use `--lock-ui` (`lockUiByDefault`) / `--allow-ui` (`allowUi`) per call when restricting UI access in `strict` mode.

---

## MCP Server (`palmo mcp`) & Agent Skill

`palmo mcp` starts a **`stdio`-only** MCP server (no open HTTP port) exposing **10 tools**:

`device_list`, `device_info`, `device_diag`, `app_manage`, `debloat`, `profile_apply`, `storage_manage`, `undo`, `ui_snapshot`, `ui_act`.

### JSON MCP Clients (`mcpServers`)

```json
{
  "mcpServers": {
    "palmo": {
      "command": "palmo",
      "args": ["mcp"]
    }
  }
}
```

*(Without `npm link`, set `"command": "node"` and `"args": ["/path/to/palmo/dist/cli/index.js", "mcp"]`.)*

### YAML MCP Clients (`mcp_servers`)

```yaml
mcp_servers:
  palmo:
    command: "palmo"
    args: ["mcp"]
```

### Portable Agent Skill

Copy [`skills/palmo/SKILL.md`](./skills/palmo/SKILL.md) into your agent harness skills directory to enforce the 3-tier control workflow (direct ADB first → structured `e1..eN` UI tree → on-demand screenshot) and default safety rules across models.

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
| `PALMO_DATA_DIR` | `%LOCALAPPDATA%\palmo` (Windows) · `~/.local/share/palmo` (Linux/macOS) | Local cache (`uad_lists.json`, `scrcpy-server-v3.3.4`) and `undo` history |
| `PALMO_ADB_PATH` | `adb` on `PATH` | Explicit path to the `adb` binary |
| `PALMO_SCRCPY_SERVER_PATH` | Auto-detected at `PALMO_DATA_DIR/bin/scrcpy-server-v3.3.4` | Manual override for a local `scrcpy-server` v3.x binary |
| `PALMO_FFMPEG_PATH` | `ffmpeg` on `PATH` | Manual override for `ffmpeg` used in `scrcpy` frame decoding |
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

### Documentation

- [`docs/architecture.md`](./docs/architecture.md) — system layers, ADB/scrcpy transport, privacy guard, debloat, profiles, and MCP contract.
- [`docs/linux-server-24x7.md`](./docs/linux-server-24x7.md) — optional 24/7 Linux host setup with a dedicated USB Android device and user/network isolation.
- [`SECURITY.md`](./SECURITY.md) — security model and vulnerability disclosure.
- [`LICENSE`](./LICENSE) — MIT license.
