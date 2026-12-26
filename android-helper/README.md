# Palmo Resident UI Daemon (`palmo-ui-daemon.dex`)

Minimal on-device `UiAutomation` helper launched via `app_process` without APK installation or root:

```text
CLASSPATH=/data/local/tmp/palmo-ui-daemon.dex app_process / dev.palmo.UiDaemon
```

## Compatibility

- Android 11–17 (SDK 30–37), calling `Looper.prepareMainLooper()` before initializing `UiAutomation` on Android 17 / SDK 37
- Zero external Java dependencies
- Connects `UiAutomation` with `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES` so TalkBack and autofill services keep running
- Registers an `AccessibilityEvent` listener (since protocol v2) to support event-driven `wait_settle` without blind polling
- Probes `clearCache()` at runtime (`UiAutomation.clearCache()`, falling back to `AccessibilityInteractionClient.clearCache()` or `none`) so API differences never crash with `NoSuchMethodException`
- Exits cleanly on `{"op":"quit"}` or `stdin` EOF (no zombie process)
- Uses API 33+ batched descendant prefetch (`FLAG_PREFETCH_DESCENDANTS_HYBRID`) with automatic fallback to `getChild(i)` on Android 11–12
- Clips node bounds to the display, window, and scrollable ancestors, dropping fully clipped off-screen nodes when `includeInvisible` is false
- Traverses selective overlay windows (such as permission/system dialogs) in ascending layer order while filtering system bars geometrically
- Redacts `text`, `contentDesc`, and `errorText` to `""` on any node with `isPassword() == true`, and emits optional `errorText`, `paneTitle`, and `heading` only when present
- Reports `truncated: true` whenever the internal traversal ceiling (`4096` nodes / depth `64`) is hit; clamps oversized `maxNodes` requests safely and always echoes `id` when present

## Protocol v3 (NDJSON over stdin/stdout)

Requests:

- `{"op":"ping","id":1}` *(returns `protocolVersion: 3`)*
- `{"op":"window","id":2}`
- `{"op":"tree","id":3,"includeInvisible":false,"maxNodes":200}`
- `{"op":"wait_settle","id":4,"quietMs":250,"timeoutMs":2500,"waitLoading":true,"minInteractiveNodes":1}`
- `{"op":"quit","id":5}`

Protocol v3 adds optional loading checks to the event-driven quiet period. Set `waitLoading` to wait for loading indicators to disappear and `minInteractiveNodes` to require interactive content on sparse screens. The `wait_settle` response reports `settleReason` and the counts `interactiveNodes`, `textNodes`, and `loadingIndicators`.

Responses always include `ok` (`true`/`false`), echoed `id` (when provided), and `elapsedMs`.

## Reproducible build

Prerequisites:

- JDK 17+ (`javac` on `PATH` or `JAVA_HOME`)
- Android SDK with platform API 30 or newer (`android.jar`) and Build-Tools (`d8`). Set `ANDROID_HOME` or `ANDROID_SDK_ROOT`.

Run the commands from the repository root. Both scripts select the highest installed platform and Build-Tools version numerically, compile with `--release 11` and use `d8 --min-api 30` by default.

### Windows

Build and install directly into `PALMO_DATA_DIR/bin/` (defaults to `%LOCALAPPDATA%\palmo\bin\`):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File android-helper\build-dex.ps1
```

Optional parameters: `-JavaHome`, `-AndroidSdk`, `-ApiLevel`, `-MinApi`, `-OutDir`.

### Linux and macOS

Install `sha256sum` or `shasum` and run

```sh
sh android-helper/build-dex.sh
```

The output directory is `$PALMO_DATA_DIR/bin` or, by default, `$HOME/.local/share/palmo/bin`.

### Output

Each script stages both files in the output directory and replaces each file atomically. Wait for the build to finish before starting Palmo because the two replacements are separate.

- `palmo-ui-daemon.dex`
- `palmo-ui-daemon.dex.sha256` (lowercase `<sha256>  palmo-ui-daemon.dex`)

## Runtime Configuration

| Env var | Default | Behavior |
| --- | --- | --- |
| `PALMO_UI_DAEMON` | `auto` | `auto` uses the daemon when `palmo-ui-daemon.dex` exists; `on` enables it explicitly (still falling back to `uiautomator dump` if missing/broken); `off` disables it |
| `PALMO_UI_DAEMON_PATH` | `<PALMO_DATA_DIR>/bin/palmo-ui-daemon.dex` | Override local `.dex` file path |
| `PALMO_UI_DAEMON_SHA256` | sidecar `.sha256` (if present) | Optional pinned 64-char hex SHA-256 checksum enforced before pushing/executing the `.dex` |

Palmo **never** downloads `palmo-ui-daemon.dex` implicitly at runtime.
If the `.dex` is missing, fails SHA-256 verification, times out, or crashes, `captureUiSnapshot` falls back transparently to `uiautomator dump`.
In `strict` mode, pre-flight and post-flight `assertUiAllowed` checks remain mandatory before returning any UI nodes.
