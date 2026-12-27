---
name: palmo
description: Local control, diagnostics, safe debloat, sandboxed storage cleanup, YAML profiles, and lightweight UI automation for any Android device via stdio MCP (10 tools) or the palmo CLI, with no root and no paid services.
---

# Palmo v0.7.0 — Android Control & Optimization

Use **Palmo** whenever you need to diagnose, manage apps, optimize, or operate Android phones and tablets over local ADB (`palmo mcp` over `stdio` or the `palmo` CLI).

## 3-Tier Control Rule (Speed & Token Efficiency)

1. **Tier 1 — Direct system commands over ADB (preferred, instant):**
   - `device_list`, `device_info`, `device_diag`: list devices, battery, wakelocks, RAM, display size, and `/data` usage.
   - `app_manage`: `list` (pass `query` to filter package names compactly), `install`, `launch` (accepts `packageName` or fuzzy `query` with `thenSnapshot: true` to launch, wait for focus, and return the initial snapshot in 1 turn), `stop`, `open-url` (`http://` and `https://` only).
   - `debloat`: `sync` (updates external UAD-ng cache), `dry-run` (default), and `apply` (`mode: "disable" | "suspend" | "uninstall"`; prefer `mode: "suspend"` / `--action suspend` as a safe, reversible alternative on modern OEMs such as HyperOS / Android 16–17 where `disable-user` is blocked).
   - `profile_apply` supports `dry-run` (default), idempotent `apply` and `verify`. Set `guardMode` inside the YAML file. The tool does not accept it as an argument or persist it for future UI calls. Use `batteryWhitelist` for packages that need Doze exemptions.
   - `storage_manage`: fast read-only `analyze` (hybrid `MediaStore` + `dumpsys diskstats`, excluding `/sdcard/Android/data|obb` unless `includeAndroid: true`) and `list` under `/sdcard`, plus reversible `trash` (quarantine into `/sdcard/.palmo-trash`, never `rm -rf`) and `move` (`dryRun: true` and `guardMode: "strict"` by default).
   - `undo`: reverts changes recorded in `history/<historyId>.json` in exact reverse order.
2. **Tier 2 — Structured UI tree (when interacting with an app):**
   - **Start from one sentence.** For “Open Maps and search for a bakery”, omit `device` and skip `device_list` with one phone. Call `app_manage({ action: "launch", query: "Maps", thenSnapshot: true })` to resolve the package, warm sessions and get a compact tree.
   - **Batch the next turn.** If the tree shows an editable “Search” field, call `ui_act({ actions: [{ type: "typeInto", textMatch: "Search", text: "bakery", submit: true }], thenSnapshot: true })`. Use the actual labels. **Open and type in one turn:** when tapping “Search” opens and focuses an input, call `ui_act({ actions: [{ type: "tapText", text: "Search" }, { type: "waitSettle" }, { type: "typeInto", text: "bakery", submit: true }], thenSnapshot: true })`. Without `ref` or `textMatch`, `typeInto` targets the only enabled, focused editable field. It types nothing and fails with `ELEMENT_NOT_FOUND` if there is none, or `UI_ACTION_FAILED` if there are several. Then take a fresh snapshot and pass `textMatch` or `ref`. Use `scrollToText` to find off-screen text and `tapAndWaitChange` to check that tapping changed the screen.
   - **Avoid fixed `wait` steps.** Smart auto-settle filters splash/loading screens within a budget of 5 s on launch and 2.5 s after navigation, taps or submit with `thenSnapshot: true`. Set `settleTimeoutMs: 0` only to opt out. Use `waitSettle` between transitions. After `tapText` or submitted `typeInto`, a package change requires a fresh strict guard check and invalidates old refs.
   - **Keep strict mode fail-closed.** Stop on blocked or unverifiable context. Sequential shell commands reuse a channel by default. Set `PALMO_PERSISTENT_SHELL=off` to disable reuse. Inspect state before retrying an interrupted command.
   - **Request changes only.** For a follow-up `ui_snapshot`, pass `delta: true` and `sinceStateHash` with the previous snapshot’s `stateHash`. If the cached snapshot is unavailable or incompatible, use the returned compact snapshot as the new baseline. Apply `refShifts` before reusing refs in a delta. Use `delta: true` with `ui_act` and `thenSnapshot: true`.
   - **Prefer semantic actions over blind waits:** inside `ui_act`, use `tapText` (`{ type: "tapText", text: "..." }`), `typeInto` (`{ type: "typeInto", textMatch: "...", text: "...", submit: true }`), and `waitForText` (`{ type: "waitForText", text: "...", timeoutMs: 3000 }`) instead of manual `wait` steps. These resolve against live UI nodes and stay resilient to animated banners/carousels. On dynamic feeds, prefer `tapText` over `tap(ref)` when the target has visible text or an accessibility description.
   - **Reserve `expectedStateHash` for sensitive or irreversible actions:** pass `ui_snapshot`'s `stateHash` to `ui_act` when confirming purchases, deletions, or state-critical taps; omit it on dynamic feeds/carousels to avoid false `STALE_UI_STATE` retries.
   - Call `ui_snapshot` (`mode: "snapshot"`, default `format: "compact"`; pass `format: "full"` only when raw bounds/attributes are needed) when inspecting the current screen before acting. Ref-only batches reuse the guard-verified snapshot cache; if `STALE_UI_STATE` is returned, re-capture before retrying.
3. **Tier 3 — On-demand screenshot (last resort):**
   - Use `ui_snapshot` with `mode: "screenshot"` only when the screen exposes no usable accessibility nodes or for final visual confirmation.

## Mandatory Safety Rules

- **Dry-run before mutating:** always run `debloat` (`action: "dry-run"`), `profile_apply` (`action: "dry-run"`), or `storage_manage` (`trash`/`move` with `dryRun: true`, default) first and obtain explicit user approval before applying; never delete files permanently (`rm -rf`).
- **Respect `POLICY_BLOCKED`:** the default guard mode is `guardMode: "strict"`. **Never** attempt to bypass blocks on banking/2FA apps, `FLAG_SECURE` windows, the lock screen, an expanded notification shade, `lockUiByDefault`, or protected `/sdcard` directories (`DCIM`, `Android/data`, `Android/obb`, WhatsApp backups/databases); host setups may also lock `strict` mode via `PALMO_FORCE_STRICT=1`.
- **Reversibility (`undo`):** keep the `historyId` returned by `debloat`, `profile_apply`, or `storage_manage` and call `undo` (`{ "historyId": "<id>" }`) to revert packages, `settings`, `appops`, `standbyBuckets`, `batteryWhitelist` (Doze), and quarantined/moved `/sdcard` files.
- **Reboot persistence:** after mutating packages with `debloat` (`apply`) or `profile_apply`, wait ~15 seconds before running `adb reboot` (or reboot from the device UI) so Android's `PackageManagerService` flushes package state to disk.
- **Safe URLs only:** `app_manage` with `action: "open-url"` accepts only `http://` and `https://` (never `tel:`, `sms:`, `ussd:`, or `intent://`).
- **Device selection.** Use `device_list` only in a known multi-device environment or after `AMBIGUOUS_DEVICE`. With multiple devices and no explicit or default target, Palmo stops before launching. Select the intended device and pin `device: "<serial>"` on every call (`--device <serial>` in the CLI or `PALMO_DEVICE=<serial>` per session). **Never** run `adb kill-server` when other devices or parallel sessions may be active.

## MCP Wiring (`stdio`-only)

Run `palmo doctor [--json]` for readiness. Preview `palmo mcp --print-config <client>` before `palmo mcp --install <client>` (antigravity, claude, codex or cursor).
CLI and MCP share snapshot validation. UiDaemon uses API 33+ prefetch, clips bounds, selects windows and reports `errorText`, `paneTitle` and `heading`. Refs recover only on a unique compatible match. Refresh on `details.reason` values `target_disappeared`, `target_shifted` or `target_occupied`.
Install globally (`npm install -g @thursc/palmo`), invoke directly with `npx -y @thursc/palmo mcp`, or build locally from source (`npm run build` / `npm link`).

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

### YAML MCP Clients (`mcp_servers`)

```yaml
mcp_servers:
  palmo:
    command: "npx"
    args: ["-y", "@thursc/palmo", "mcp"]
```

### Explicit `stdio` Transport (JSON)

```json
{
  "mcp": {
    "palmo": {
      "transport": "stdio",
      "command": "palmo",
      "args": ["mcp"]
    }
  }
}
```

Without MCP active, the exact same workflows run directly from the CLI with structured JSON output:

```bash
palmo devices --json
palmo diag --device <serial> --json
palmo apps --device <serial> --user --query maps --json
palmo launch --device <serial> --query maps --then-snapshot --json
# Launch snapshot options: --mode strict|open --lock-ui --allow-ui --format compact|full --max-nodes <n>
palmo debloat --device <serial> --dry-run --json
palmo storage analyze --device <serial> --json
palmo snap --device <serial> --compact --json
palmo act --device <serial> --actions-file actions.json --json   # or pipe JSON via --actions - (max 64 KiB)
palmo scrcpy sync --json   # optional: caches verified scrcpy-server v3.3.4 (auto-detected)
```
