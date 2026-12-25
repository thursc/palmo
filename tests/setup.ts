// Isolate automated tests from host Palmo environment variables so a developer's
// local shell configuration never leaks into mock-only unit tests.
const ISOLATED_PALMO_ENV_VARS = [
  "PALMO_DEVICE",
  "PALMO_DATA_DIR",
  "PALMO_ADB_PATH",
  "PALMO_SCRCPY_SERVER_PATH",
  "PALMO_FFMPEG_PATH",
  "PALMO_PERSISTENT_DECODER",
  "PALMO_UI_DAEMON",
  "PALMO_UI_DAEMON_PATH",
  "PALMO_UI_DAEMON_SHA256",
  "PALMO_FORCE_STRICT",
] as const;

for (const key of ISOLATED_PALMO_ENV_VARS) {
  delete process.env[key];
}
