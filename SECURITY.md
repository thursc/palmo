# Security Policy

## Security Model & Trust Boundaries

Palmo runs locally on your workstation or host with zero telemetry or cloud services. Except for two explicit, user-initiated HTTPS sync commands — `palmo uad sync` (downloads the community UAD-ng JSON catalog) and `palmo scrcpy sync` (downloads the official `scrcpy-server` v3.3.4 binary verified against a pinned SHA-256 hash) — all operations run 100% locally via the local Google ADB server (`127.0.0.1:5037`) over local ADB (USB or paired Wireless ADB).

- **No network listener:** `palmo mcp` uses `stdio` JSON-RPC exclusively and never binds an HTTP/WebSocket port.
- **No root and no companion APK:** Palmo operates strictly within standard ADB shell permissions.
- **MCP parameter trust boundary & `PALMO_FORCE_STRICT=1`:** `guardMode: "open"` and `allowUi` are per-call tool arguments. Default `strict` mode prevents accidental inspection of sensitive screens and protects irreplaceable user storage directories, but cannot by itself contain a malicious or prompt-injected agent unless your MCP client requires user approval (recommended for `ui_act`, `app_manage`, `debloat`, `profile_apply`, and `storage_manage`). For personal devices, set `PALMO_FORCE_STRICT=1` in the host/MCP server environment so Palmo unconditionally rejects `open` mode (`FORCE_STRICT_ENFORCED` / `POLICY_BLOCKED`) across UI and storage operations even if an agent attempts to request it.
- **Host-user trust boundary:** when an autonomous agent has unrestricted shell access under the same OS user that runs `adb`, the agent can invoke `adb` directly outside Palmo. If you need OS-level enforcement, isolate `adb` under a dedicated service user (`palmo-svc`) with `nftables` or `systemd` `PrivateNetwork=yes` as documented in [`docs/linux-server-24x7.md`](./docs/linux-server-24x7.md).

### Built-In Safeguards

1. **Fail-closed `strict` UI guard (default):**
   - Blocks `snap`, `screenshot`, and `act` with `POLICY_BLOCKED` whenever a sensitive app ([`policies/sensitive-apps.yaml`](./policies/sensitive-apps.yaml)), a `FLAG_SECURE` window, an active lock screen (`KEYGUARD_ACTIVE`), or an expanded notification shade (`NOTIFICATION_SHADE_ACTIVE`) is detected.
   - Blocks `KEYCODE_NOTIFICATION` (`NOTIFICATION` / `83`) key events in `strict` mode to prevent key-triggered expansion of the notification shade (arbitrary swipe gestures are not blocked upfront by key filtering, but any subsequent UI operation is blocked by `NOTIFICATION_SHADE_ACTIVE` detection as soon as the shade opens).
   - Fails closed if `dumpsys` output cannot be parsed.
   - Never accesses the Android notification service or clipboard, prohibits notification/clipboard shell commands in `strict` mode, and supports `lockUiByDefault` (requiring explicit `--allow-ui` / `allowUi: true`) plus host-side `PALMO_FORCE_STRICT=1`.
   - Applies both pre-flight and post-flight checks around snapshots and screenshots to mitigate TOCTOU races.
2. **UI drift & stale-state protection:**
   - `act` rejects batches before execution when `expectedStateHash` mismatches (`STALE_UI_STATE`).
   - Mid-batch `UiWindowContext` checks and `ref` target compatibility checks abort on the first real app/Activity/window/target change.
3. **Anti-bootloop & reversible mutations:**
   - Blocks critical OEM and AOSP packages ([`policies/oem-protected.yaml`](./policies/oem-protected.yaml)) and UAD-ng `Unsafe` packages in both `debloat` and `apply`.
   - Defaults `debloat` to `--dry-run` and system-only packages (`-s --user 0`), requires positive confirmation (`new suspended state: true` / `false`) for `suspend` / `unsuspend` (`--user 0`), and requires confirmed system-partition APKs for `uninstall` (`-k --user 0`).
   - `debloat --apply` persists undo snapshots incrementally in `PALMO_DATA_DIR/history/<id>.json` right before each package mutation (recording only confirmed/uncertain entries plus the step about to execute, never unstarted packages) and preserves uncertain or contradictory outcomes (such as timeouts, truncated output, or positive `stdout` confirmation paired with a non-zero exit code/`stderr`) for exact reverse replay via `palmo undo <id>`; `profile_apply` (`apply`) likewise persists pre-mutation undo snapshots before executing mutations with reconciliation on partial or uncertain failures.
4. **Sandboxed shared storage & reversible quarantine:**
   - All storage operations are strictly confined to Android shared user storage (`/sdcard` or `/storage/emulated/0`, canonicalized to `/sdcard`), rejecting empty paths, NUL/control characters, backslashes, dot-segment traversal (`.` / `..`), non-`/sdcard` paths, and mutations targeting `/sdcard` itself or `/sdcard/.palmo-trash`.
   - Palmo never runs permanent deletion (`rm -rf`) on user storage; `storage trash` moves items into `/sdcard/.palmo-trash/<historyId>/<index>_<name>` with `dryRun: true` by default and incremental pre-mutation `HistoryStore` persistence, while `undo` restores items in reverse order without overwriting existing files and removes only emptied `/sdcard/.palmo-trash/<historyId>` folders via `rmdir`.
   - Refuses symlinks (direct or ancestor) and destination overwrites on both mutations and `undo`, and never reads file contents during `analyze` or `list`.
   - In `strict` mode (default), blocks `trash` and `move` on `/sdcard/DCIM` (including `DCIM/Camera`), `/sdcard/Android/data`, `/sdcard/Android/obb`, WhatsApp `Databases`/`Backups`, and any ancestor directory containing them. Protected-path, quarantine, and overlap checks compare Unicode-folded keys (NFD, casefold, default-ignorable code points removed) so alternate spellings cannot bypass them, with host-side `PALMO_FORCE_STRICT=1` enforcement rejecting `open` mode (`FORCE_STRICT_ENFORCED` / `POLICY_BLOCKED`).
5. **Input hygiene & supply-chain integrity:**
   - Validates Android package names, `settings` namespaces/keys, and `http://`/`https://`-only URLs (`open-url` blocks `tel:`, `sms:`, `ussd:`, and `intent://`).
   - Applies strict POSIX escaping to ADB shell arguments.
   - `palmo scrcpy sync` downloads `scrcpy-server-v3.3.4` strictly over `https://` with a streaming size limit, pinned SHA-256 verification before writing, and atomic file replacement.
6. **Optional resident UI daemon (`palmo-ui-daemon.dex`):**
   - Built locally from `android-helper/` sources; Palmo never downloads it. It is pushed to `/data/local/tmp/palmo-ui-daemon.dex` and runs via `app_process` with ADB shell permissions.
   - Before use, the local file must be a non-empty regular file of at most 4 MiB, opened with `O_NOFOLLOW` where the platform provides it (not on Windows). The auto-detected cache path also rejects symlinks.
   - SHA-256 is enforced against `PALMO_UI_DAEMON_SHA256` when set, otherwise against the `palmo-ui-daemon.dex.sha256` sidecar when present. Without either, no checksum is pinned, so set the variable on hosts where `PALMO_DATA_DIR` may be writable by others. The sidecar only detects corruption or partial replacement, not an attacker who can rewrite both files.
   - Password node text and content descriptions are redacted on-device and again in Node.js. A missing or failing daemon falls back to `uiautomator dump`; `strict` pre-flight and post-flight checks still apply.

### Local Data Hygiene

Local caches (`uad_lists.json`, `scrcpy-server-v3.3.4`, `palmo-ui-daemon.dex`) and undo history are stored in `PALMO_DATA_DIR` outside the repository. Never commit `profiles/local/`, device serials, screenshots, or raw device dumps.

---

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub Security Advisories:

https://github.com/thursc/palmo/security/advisories/new

Do **not** open a public GitHub issue for undisclosed security vulnerabilities. When reporting, include:

- A clear description of the vulnerability and affected component (`src/core/guard/`, `src/core/adb/`, `src/mcp/`, etc.).
- Steps to reproduce or a minimal proof of concept (using mocks rather than real personal device data).
- The potential security impact and any suggested remediation.
