import { resolveAppPackageByQuery } from "../../src/core/apps/apps.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AdbDeviceSummary,
  AdbTransport,
  ShellExecResult,
} from "../../src/core/adb/transport.js";
import type { UadCatalog } from "../../src/core/apps/uad.js";
import { HistoryStore, undoHistory } from "../../src/core/history/history.js";
import {
  applyProfile,
  loadProfile,
  parseAppopModeOutput,
  parseAppopStateOutput,
  parseProfile,
  parseSettingGetOutput,
  parseSettingsListOutput,
  parseStandbyBucketOutput,
  verifyProfile,
  type DeviceProfileInput,
} from "../../src/core/profiles/profiles.js";
import { PalmoError } from "../../src/core/types.js";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const EXAMPLES_DIR = path.join(REPO_ROOT, "profiles", "examples");

const tempDirs: string[] = [];

function createTempDir(prefix = "palmo-profile-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedUadCatalogCache(
  dataDir: string,
  entries: Record<string, { list: string; description: string; removal: string }>,
): void {
  const cacheDir = path.join(dataDir, "cache");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(path.join(cacheDir, "uad_lists.json"), JSON.stringify(entries), "utf8");
}

const DEFAULT_TEST_UAD_CATALOG: UadCatalog = {
  path: "/tmp/cache/uad_lists.json",
  packageCount: 3,
  packages: {
    "com.example.enabled": {
      list: "Oem",
      description: "Removable OEM app",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.example.sysbloat": {
      list: "Oem",
      description: "System bloat",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.custom.uad_unsafe": {
      list: "Aosp",
      description: "Unsafe component not in fixed OEM list",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Unsafe",
    },
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/**
 * Unquotes a POSIX-escaped argv string built by `buildShellCommand` so our stateful
 * in-memory mock device executes exact argv tokens cleanly.
 */
function parsePosixArgv(command: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let tokenStarted = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      tokenStarted = true;
      continue;
    }

    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1];
      i += 1;
      tokenStarted = true;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (tokenStarted) {
        args.push(current);
        current = "";
        tokenStarted = false;
      }
      continue;
    }

    current += ch;
    tokenStarted = true;
  }

  if (tokenStarted) {
    args.push(current);
  }
  return args;
}

interface MockDeviceState {
  oem: "google" | "samsung" | "xiaomi";
  installedPackages: Map<string, string>;
  systemRegistry: Map<string, string>;
  disabledPackages: Set<string>;
  settings: {
    global: Map<string, string>;
    secure: Map<string, string>;
    system: Map<string, string>;
  };
  appops: Map<string, { uidMode?: string; packageMode?: string }>;
  standbyBuckets: Map<string, string>;
}

function makeStatefulMockDevice(options: {
  serial?: string;
  oem?: "google" | "samsung" | "xiaomi";
  installedPackages?: Record<string, string>;
  disabledPackages?: readonly string[];
  settings?: {
    global?: Record<string, string>;
    secure?: Record<string, string>;
    system?: Record<string, string>;
  };
  appops?: Record<string, { uidMode?: string; packageMode?: string }>;
  standbyBuckets?: Record<string, string>;
  onWriteCommand?: (
    argv: readonly string[],
    rawCmd: string,
    state: MockDeviceState,
  ) => ShellExecResult | undefined;
}): {
  readonly state: MockDeviceState;
  readonly transport: AdbTransport;
  readonly commands: string[];
  readonly writeCommands: string[];
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const serial = options.serial ?? "MOCK-001";
  const oem = options.oem ?? "google";

  const installedPackages = new Map<string, string>(
    Object.entries(options.installedPackages ?? {}),
  );
  const systemRegistry = new Map<string, string>(installedPackages);
  const disabledPackages = new Set<string>(options.disabledPackages ?? []);

  const state: MockDeviceState = {
    oem,
    installedPackages,
    systemRegistry,
    disabledPackages,
    settings: {
      global: new Map(Object.entries(options.settings?.global ?? {})),
      secure: new Map(Object.entries(options.settings?.secure ?? {})),
      system: new Map(Object.entries(options.settings?.system ?? {})),
    },
    appops: new Map(Object.entries(options.appops ?? {})),
    standbyBuckets: new Map(Object.entries(options.standbyBuckets ?? {})),
  };

  const propsMap: Record<string, string> =
    oem === "xiaomi"
      ? {
          "ro.product.manufacturer": "Xiaomi",
          "ro.product.brand": "Redmi",
          "ro.miui.ui.version.name": "V14",
        }
      : oem === "samsung"
        ? {
            "ro.product.manufacturer": "samsung",
            "ro.product.brand": "samsung",
            "ro.miui.ui.version.name": "",
          }
        : {
            "ro.product.manufacturer": "Google",
            "ro.product.brand": "google",
            "ro.miui.ui.version.name": "",
          };

  const devices: readonly AdbDeviceSummary[] = [{ serial, state: "device" }];
  const commands: string[] = [];
  const writeCommands: string[] = [];
  const enqueueSpy = vi.fn(async <T>(_s: string, task: () => Promise<T>) => task());

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    getDeviceProps: vi.fn(async () => propsMap),
    enqueue: enqueueSpy,
    shell: vi.fn(async (_s, command) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      commands.push(cmd);
      const argv = parsePosixArgv(cmd);

      const isWrite =
        (argv[0] === "pm" &&
          (argv[1] === "disable-user" || argv[1] === "enable" || argv[1] === "uninstall")) ||
        (argv[0] === "cmd" && argv[1] === "package" && argv[2] === "install-existing") ||
        (argv[0] === "settings" && (argv[1] === "put" || argv[1] === "delete")) ||
        (argv[0] === "cmd" && argv[1] === "appops" && (argv[2] === "set" || argv[2] === "reset")) ||
        (argv[0] === "am" && argv[1] === "set-standby-bucket");

      if (isWrite) {
        writeCommands.push(cmd);
        const override = options.onWriteCommand?.(argv, cmd, state);
        if (override !== undefined) {
          return override;
        }
      }

      // pm list packages
      if (argv[0] === "pm" && argv[1] === "list" && argv[2] === "packages") {
        const onlyDisabled = argv.includes("-d");
        const lines: string[] = [];
        for (const [pkg, codePath] of state.installedPackages.entries()) {
          if (onlyDisabled && !state.disabledPackages.has(pkg)) {
            continue;
          }
          lines.push(`package:${codePath}=${pkg}`);
        }
        return {
          stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // pm disable-user --user 0 <pkg>
      if (argv[0] === "pm" && argv[1] === "disable-user") {
        const pkg = argv[argv.length - 1] ?? "";
        state.disabledPackages.add(pkg);
        return {
          stdout: `Package ${pkg} new state: disabled-user\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // pm enable --user 0 <pkg>
      if (argv[0] === "pm" && argv[1] === "enable") {
        const pkg = argv[argv.length - 1] ?? "";
        state.disabledPackages.delete(pkg);
        return {
          stdout: `Package ${pkg} new state: enabled\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // pm uninstall -k --user 0 <pkg>
      if (argv[0] === "pm" && argv[1] === "uninstall") {
        const pkg = argv[argv.length - 1] ?? "";
        state.installedPackages.delete(pkg);
        state.disabledPackages.delete(pkg);
        return {
          stdout: "Success\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // cmd package install-existing --user 0 <pkg>
      if (argv[0] === "cmd" && argv[1] === "package" && argv[2] === "install-existing") {
        const pkg = argv[argv.length - 1] ?? "";
        const origPath = state.systemRegistry.get(pkg) ?? `/system/app/${pkg}/${pkg}.apk`;
        state.installedPackages.set(pkg, origPath);
        return {
          stdout: `Package ${pkg} installed for user: 0\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      // settings list / get / put / delete
      if (argv[0] === "settings") {
        const action = argv[1];
        const ns = argv[2] as "global" | "secure" | "system";
        const nsMap = state.settings[ns];

        if (action === "list") {
          const lines = [...nsMap.entries()].map(([k, v]) => `${k}=${v}`);
          return {
            stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (action === "get") {
          const key = argv[3] ?? "";
          const value = nsMap.has(key) ? (nsMap.get(key) ?? "") : "null";
          return {
            stdout: `${value}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (action === "put") {
          const key = argv[3] ?? "";
          const value = argv[4] ?? "";
          nsMap.set(key, value);
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        if (action === "delete") {
          const key = argv[3] ?? "";
          const deleted = nsMap.delete(key) ? 1 : 0;
          return { stdout: `Deleted ${deleted} rows\n`, stderr: "", exitCode: 0, truncated: false };
        }
      }

      // cmd appops get / set
      if (argv[0] === "cmd" && argv[1] === "appops") {
        const action = argv[2];
        const pkg = argv[3] ?? "";
        const op = argv[4] ?? "";
        const mapKey = `${pkg}:${op}`;

        if (action === "get") {
          const entry = state.appops.get(mapKey);
          if (entry === undefined) {
            return { stdout: "No operations.\n", stderr: "", exitCode: 0, truncated: false };
          }
          const lines: string[] = [];
          if (entry.uidMode !== undefined) {
            lines.push(`Uid mode: ${entry.uidMode}`);
          }
          if (entry.packageMode !== undefined) {
            lines.push(`${op}: ${entry.packageMode}; time=+1m ago`);
          }
          return {
            stdout: lines.length > 0 ? `${lines.join("\n")}\n` : "No operations.\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }

        if (action === "set") {
          const mode = argv[5] ?? "";
          const existing = state.appops.get(mapKey) ?? {};
          if (mode === "default") {
            // Setting a package op to "default" clears the package-level override in Android.
            if (existing.uidMode !== undefined) {
              state.appops.set(mapKey, { uidMode: existing.uidMode });
            } else {
              state.appops.delete(mapKey);
            }
          } else {
            state.appops.set(mapKey, { ...existing, packageMode: mode });
          }
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
      }

      // am get-standby-bucket / set-standby-bucket
      if (argv[0] === "am" && argv[1] === "get-standby-bucket") {
        const pkg = argv[2] ?? "";
        const current = state.standbyBuckets.get(pkg) ?? "10";
        return { stdout: `${current}\n`, stderr: "", exitCode: 0, truncated: false };
      }

      if (argv[0] === "am" && argv[1] === "set-standby-bucket") {
        const pkg = argv[2] ?? "";
        const bucket = argv[3] ?? "";
        state.standbyBuckets.set(pkg, bucket);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }

      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    }),
  };

  return { state, transport, commands, writeCommands, enqueueSpy };
}

describe("Doze batteryWhitelist", () => {
  it("requires confirmation for a Doze grant even on exit 0", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport, commands } = makeStatefulMockDevice({});
    await expect(applyProfile(transport, {
      name: "doze", batteryWhitelist: ["com.example.app"],
    }, store, { dryRun: false })).rejects.toMatchObject({
      code: "PROFILE_STEP_FAILED",
      message: expect.stringContaining("did not confirm adding"),
    });
    expect(commands.at(-1)).toContain("'+com.example.app'");
  });

  it("validates package names and uninstall conflicts", () => {
    expect(() => parseProfile({ name: "bad", batteryWhitelist: ["bad;cmd"] })).toThrow();
    expect(() => parseProfile({ name: "bad", batteryWhitelist: ["com.example.a"],
      packages: { uninstallSystem: ["com.example.a"] } })).toThrow(/uninstallSystem/);
  });

  it("reads once, skips all existing scopes and undoes only new grants", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({});
    const rows = ["system-excidle,com.example.a,1", "system,com.example.b,2", "user,com.example.c,3"];
    const calls: string[][] = [];
    vi.mocked(transport.shell).mockImplementation(async (_, command) => {
      const args = typeof command === "string" ? parsePosixArgv(command) : [...command];
      calls.push(args);
      let stdout = rows.join("\n");
      if (args[3] === "+com.example.d") {
        rows.push("user,com.example.d,4");
        stdout = "Added: com.example.d";
      } else if (args[3] === "-com.example.d") {
        rows.pop();
        stdout = "Removed: com.example.d";
      }
      return { stdout, stderr: "", exitCode: 0, truncated: false };
    });
    const profile = parseProfile({ name: "doze", batteryWhitelist:
      ["com.example.a", "com.example.b", "com.example.c", "com.example.d", "com.example.d"] });
    expect(profile.batteryWhitelist).toHaveLength(4);
    const cmd = ["dumpsys", "deviceidle", "whitelist"];
    const preview = await applyProfile(transport, profile, store, { dryRun: true });
    expect(calls).toEqual([cmd]);
    expect(preview.skippedNoop.map(s => s.reason)).toEqual(Array(3).fill("already_set"));
    expect(preview.planned).toMatchObject([{ kind: "battery_whitelist", target: "com.example.d" }]);
    const applied = await applyProfile(transport, profile, store, { dryRun: false });
    expect(calls.at(-1)).toEqual([...cmd, "+com.example.d"]);
    expect((await verifyProfile(transport, profile)).compliant).toBe(true);
    const record = await store.load(applied.historyId!);
    expect(record.entries).toEqual([
      { type: "battery_whitelist", pkg: "com.example.d", previousWhitelisted: false },
    ]);
    expect((await undoHistory(transport, store, applied.historyId!)).revertedCount).toBe(1);
    expect(calls.at(-1)).toEqual([...cmd, "-com.example.d"]);
    expect((await verifyProfile(transport, profile)).driftCount).toBe(1);

    await store.save({
      ...record, id: "restore_doze",
      entries: [{ type: "battery_whitelist", pkg: "com.example.d", previousWhitelisted: true }],
    });
    await undoHistory(transport, store, "restore_doze");
    expect(calls.at(-1)).toEqual([...cmd, "+com.example.d"]);
  });

  it("rejects unreadable Doze state before attempting a grant", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({});
    vi.mocked(transport.shell).mockResolvedValue({
      stdout: "Permission denied", stderr: "", exitCode: 0, truncated: false,
    });
    await expect(applyProfile(transport, {
      name: "doze", batteryWhitelist: ["com.example.d"],
    }, store, { dryRun: false })).rejects.toMatchObject({ code: "ADB_COMMAND_FAILED" });
    expect(transport.shell).toHaveBeenCalledTimes(1);
  });
});

describe("Example profiles in profiles/examples/", () => {
  it("loads and validates all 3 generic example YAML profiles", async () => {
    const kiosk = await loadProfile(path.join(EXAMPLES_DIR, "kiosk-display.yaml"));
    expect(kiosk.name).toBe("kiosk-display");
    expect(kiosk.guardMode).toBe("open");
    expect(kiosk.settings.global).toEqual({
      stay_on_while_plugged_in: "7",
      window_animation_scale: "0",
      transition_animation_scale: "0",
      animator_duration_scale: "0",
      heads_up_notifications_enabled: "0",
    });
    expect(kiosk.settings.system).toEqual({
      screen_off_timeout: "1800000",
    });

    const personal = await loadProfile(path.join(EXAMPLES_DIR, "personal-safe.yaml"));
    expect(personal.name).toBe("personal-safe");
    expect(personal.guardMode).toBe("strict");
    expect(personal.lockUiByDefault).toBe(true);
    expect(personal.settings.global).toEqual({
      window_animation_scale: "0.5",
      transition_animation_scale: "0.5",
      animator_duration_scale: "0.5",
    });

    const automation = await loadProfile(path.join(EXAMPLES_DIR, "automation-device.yaml"));
    expect(automation.name).toBe("automation-device");
    expect(automation.guardMode).toBe("open");
    expect(automation.settings.global).toEqual({
      stay_on_while_plugged_in: "7",
      window_animation_scale: "0",
      transition_animation_scale: "0",
      animator_duration_scale: "0",
    });
  });

  it("applies and verifies kiosk-display.yaml cleanly without requiring UAD catalog", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const profile = await loadProfile(path.join(EXAMPLES_DIR, "kiosk-display.yaml"));
    const { transport } = makeStatefulMockDevice({
      settings: {
        global: { window_animation_scale: "1.0" },
        system: { screen_off_timeout: "60000" },
      },
    });

    const before = await verifyProfile(transport, profile);
    expect(before.compliant).toBe(false);
    expect(before.driftCount).toBe(6);

    const applied = await applyProfile(transport, profile, store);
    expect(applied.dryRun).toBe(false);
    expect(applied.applied).toHaveLength(6);
    expect(applied.historyId).toMatch(/^profile_/);

    const after = await verifyProfile(transport, profile);
    expect(after.compliant).toBe(true);
    expect(after.driftCount).toBe(0);
    expect(after.drifts).toEqual([]);
  });
});

describe("Profile schema and loader validation", () => {
  it("defaults guardMode to strict and deduplicates identical list rules", () => {
    const parsed = parseProfile({
      name: "minimal-profile",
      packages: {
        disable: ["com.example.one", "com.example.one"],
      },
      appops: [
        { packageName: "com.example.app", op: "RUN_IN_BACKGROUND", mode: "ignore" },
        { packageName: "com.example.app", op: "RUN_IN_BACKGROUND", mode: "ignore" },
      ],
      standbyBuckets: [
        { packageName: "com.example.app", bucket: "rare" },
        { packageName: "com.example.app", bucket: "rare" },
      ],
    });

    expect(parsed.guardMode).toBe("strict");
    expect(parsed.packages.disable).toEqual(["com.example.one"]);
    expect(parsed.appops).toHaveLength(1);
    expect(parsed.standbyBuckets).toHaveLength(1);

    // RUN_ANY_IN_BACKGROUND aliases are accepted, canonicalized, and deduplicated by canonical op
    const parsedAliases = parseProfile({
      name: "run-any-aliases",
      appops: [
        { packageName: "com.example.a", op: "run_any_in_background", mode: "ignore" },
        { packageName: "com.example.a", op: "OP_RUN_ANY_IN_BACKGROUND", mode: "ignore" },
        { packageName: "com.example.a", op: "op_run_any_in_background", mode: "ignore" },
        { packageName: "com.example.a", op: "android:run_any_in_background", mode: "ignore" },
        { packageName: "com.example.b", op: "OP_RUN_ANY_IN_BACKGROUND", mode: "default" },
        { packageName: "com.example.b", op: "RUN_ANY_IN_BACKGROUND", mode: "allow" },
      ],
    });
    expect(parsedAliases.appops).toEqual([
      { packageName: "com.example.a", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" },
      { packageName: "com.example.b", op: "RUN_ANY_IN_BACKGROUND", mode: "default" },
    ]);
  });

  it("throws PROFILE_NOT_FOUND for missing files and INVALID_PROFILE for malformed, invalid, or conflicting YAML", async () => {
    const dir = createTempDir();
    await expect(loadProfile(path.join(dir, "does-not-exist.yaml"))).rejects.toMatchObject({
      code: "PROFILE_NOT_FOUND",
      retryable: false,
    });

    const invalidCases: Record<string, string> = {
      "malformed.yaml": "name: [unterminated\n",
      "empty.yaml": "# comment only\n",
      "unknown-field.yaml": "name: bad\nextraField: true\n",
      "bad-guard.yaml": "name: bad\nguardMode: permissive\n",
      "bad-pkg.yaml": "name: bad\npackages:\n  disable:\n    - 'com.bad;rm -rf /'\n",
      "bad-setting-key.yaml": "name: bad\nsettings:\n  global:\n    'bad key': '1'\n",
      "non-string-setting.yaml": "name: bad\nsettings:\n  global:\n    window_animation_scale: 0\n",
      "bad-appop-op.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: run_in_background\n    mode: ignore\n",
      "bad-appop-mode.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: WAKE_LOCK\n    mode: block\n",
      "bad-bucket.yaml":
        "name: bad\nstandbyBuckets:\n  - packageName: com.example.a\n    bucket: never\n",
      "pkg-conflict.yaml":
        "name: bad\npackages:\n  disable:\n    - com.example.dup\n  uninstallSystem:\n    - com.example.dup\n",
      "uninstall-appop-conflict.yaml":
        "name: bad\npackages:\n  uninstallSystem:\n    - com.example.rm\nappops:\n  - packageName: com.example.rm\n    op: WAKE_LOCK\n    mode: ignore\n",
      "uninstall-bucket-conflict.yaml":
        "name: bad\npackages:\n  uninstallSystem:\n    - com.example.rm\nstandbyBuckets:\n  - packageName: com.example.rm\n    bucket: restricted\n",
      "appop-conflict.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: WAKE_LOCK\n    mode: allow\n  - packageName: com.example.a\n    op: WAKE_LOCK\n    mode: ignore\n",
      "run-any-alias-conflict.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: OP_RUN_ANY_IN_BACKGROUND\n    mode: allow\n  - packageName: com.example.a\n    op: RUN_ANY_IN_BACKGROUND\n    mode: ignore\n",
      "run-any-android-alias-conflict.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: android:run_any_in_background\n    mode: default\n  - packageName: com.example.a\n    op: run_any_in_background\n    mode: ignore\n",
      "run-any-whitespace-alias.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: ' run_any_in_background '\n    mode: ignore\n",
      "run-any-double-prefix-alias.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: android:op_run_any_in_background\n    mode: ignore\n",
      "run-any-unicode-dotless-i-alias.yaml":
        "name: bad\nappops:\n  - packageName: com.example.a\n    op: run_any_\u0131n_background\n    mode: ignore\n",
      "bucket-conflict.yaml":
        "name: bad\nstandbyBuckets:\n  - packageName: com.example.a\n    bucket: active\n  - packageName: com.example.a\n    bucket: rare\n",
      "duplicate-yaml-key.yaml":
        "name: bad\nsettings:\n  global:\n    window_animation_scale: '0'\n    window_animation_scale: '1'\n",
      "proto-setting-key.yaml":
        "name: bad\nsettings:\n  global:\n    constructor: 'x'\n",
    };

    for (const [filename, content] of Object.entries(invalidCases)) {
      const filePath = path.join(dir, filename);
      writeFileSync(filePath, content, "utf8");
      await expect(loadProfile(filePath), `case ${filename}`).rejects.toMatchObject({
        code: "INVALID_PROFILE",
        retryable: false,
      });
    }
  });
});

describe("Live output parsers (settings, appops, standby-bucket)", () => {
  it("parses settings list and individual settings get values accurately", () => {
    const out = [
      "stay_on_while_plugged_in=7",
      "literal_null=null",
      "empty_key=",
      "complex=a=b=c",
      "multiline=line1",
      "line2 continuation",
      "com.vendor:oem_flag=1",
      "_internal_flag=ok",
      "",
    ].join("\n");

    const map = parseSettingsListOutput(out, "global");
    expect(map.has("absent_key")).toBe(false);
    expect(map.get("stay_on_while_plugged_in")).toBe("7");
    expect(map.get("literal_null")).toBe("null");
    expect(map.get("empty_key")).toBe("");
    expect(map.get("complex")).toBe("a=b=c");
    expect(map.get("multiline")).toBe("line1\nline2 continuation");
    expect(map.get("com.vendor:oem_flag")).toBe("1");
    expect(map.get("_internal_flag")).toBe("ok");

    expect(parseSettingGetOutput("a\nb=c\n")).toBe("a\nb=c");
    expect(parseSettingGetOutput("null\r\n")).toBe("null");
    expect(parseSettingGetOutput("\n")).toBe("");

    expect(parseSettingsListOutput("", "global").size).toBe(0);
    expect(() => parseSettingsListOutput("Error: Unknown namespace\n", "global")).toThrowError(
      PalmoError,
    );
    expect(() => parseSettingsListOutput("-unexpected_flag=1\n", "global")).toThrowError(
      PalmoError,
    );
  });

  it("parses OEM hash keys, Android 17 comma layoutDescriptor keys, and multiline JSON values in settings list", () => {
    const oemAndA17Out = [
      "0#BLUETOOTHHEADSETPLUGIN=-1",
      "0#com.vendor.bt#Pid=4242",
      ":leading_colon=1",
      "/leading/slash=2",
      "@leading_at=3",
      "layoutDescriptor:vendor:1,product:1,languageTag:en-US,userId:0,subtypeHandle:com.example.ime/com.example.ime.Ime:subtype:0=qwerty",
      "json_blob={",
      '  "{com.example=1}"',
      "}",
      "window_animation_scale=1.0",
      "",
    ].join("\n");

    const map = parseSettingsListOutput(oemAndA17Out, "global");
    expect(map.get("0#BLUETOOTHHEADSETPLUGIN")).toBe("-1");
    expect(map.get("0#com.vendor.bt#Pid")).toBe("4242");
    expect(map.get(":leading_colon")).toBe("1");
    expect(map.get("/leading/slash")).toBe("2");
    expect(map.get("@leading_at")).toBe("3");
    expect(
      map.get(
        "layoutDescriptor:vendor:1,product:1,languageTag:en-US,userId:0,subtypeHandle:com.example.ime/com.example.ime.Ime:subtype:0",
      ),
    ).toBe("qwerty");
    expect(map.get("json_blob")).toBe('{\n  "{com.example=1}"\n}');
    expect(map.get("window_animation_scale")).toBe("1.0");

    // Preserve previous prefix characters (: / @) even on the very first line
    expect(parseSettingsListOutput(":first=ok\n", "global").get(":first")).toBe("ok");
    expect(parseSettingsListOutput("/first=ok\n", "global").get("/first")).toBe("ok");
    expect(parseSettingsListOutput("@first=ok\n", "global").get("@first")).toBe("ok");

    // Reject unrequested '+' and keys exceeding 512 chars on first line
    expect(() => parseSettingsListOutput("bad+key=1\n", "global")).toThrowError(PalmoError);
    const key512 = "k".repeat(512);
    const key513 = "k".repeat(513);
    expect(parseSettingsListOutput(`${key512}=ok\n`, "global").get(key512)).toBe("ok");
    expect(() => parseSettingsListOutput(`${key513}=nope\n`, "global")).toThrowError(PalmoError);
  });

  it("separates effectiveMode and packageMode across cmd appops get variants", () => {
    expect(parseAppopStateOutput("No operations.\n", "RUN_IN_BACKGROUND", "com.a.b")).toEqual({
      effectiveMode: "default",
      packageMode: "default",
    });
    // Uid mode only: effective is "allow", but package has NO override ("default")
    expect(parseAppopStateOutput("Uid mode: allow\n", "RUN_IN_BACKGROUND", "com.a.b")).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: RUN_IN_BACKGROUND: foreground\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "foreground",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: allow\nRUN_IN_BACKGROUND: default; time=+2m ago\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    // Package-level mode overrides Uid mode
    expect(
      parseAppopStateOutput(
        "Uid mode: allow\nRUN_IN_BACKGROUND: ignore; time=+5m ago; duration=+10ms\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "ignore",
    });
    expect(
      parseAppopModeOutput("WAKE_LOCK: deny; rejectTime=+3s ago\n", "WAKE_LOCK", "com.a.b"),
    ).toBe("deny");

    // Android 17: "No operations." followed by "Default mode: <mode>"
    expect(
      parseAppopStateOutput(
        "No operations.\nDefault mode: allow\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "No operations.\nDefault mode: ignore\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: RUN_IN_BACKGROUND: default\nDefault mode: allow\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: ignore\nDefault mode: allow\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "RUN_IN_BACKGROUND: default; time=+1m ago\nDefault mode: allow\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "RUN_IN_BACKGROUND: ignore\nDefault mode: allow\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "ignore",
    });

    expect(() =>
      parseAppopStateOutput(
        "No operations.\nDefault mode: bogus\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toThrowError(PalmoError);
    expect(() =>
      parseAppopStateOutput(
        "No operations.\nUnexpected trailing line\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toThrowError(PalmoError);
    expect(() =>
      parseAppopStateOutput(
        "No operations.\nUid mode: ignore\nDefault mode: bogus\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toThrowError(PalmoError);
    expect(() =>
      parseAppopStateOutput(
        "No operations.\nWAKE_LOCK: allow\nUnexpected\n",
        "WAKE_LOCK",
        "com.a.b",
      ),
    ).toThrowError(PalmoError);
    expect(() =>
      parseAppopStateOutput(
        "No operations.\nDefault mode: allow\nDefault mode: ignore\n",
        "RUN_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toThrowError(PalmoError);
    expect(() =>
      parseAppopStateOutput("Default mode: allow\n", "RUN_IN_BACKGROUND", "com.a.b"),
    ).toThrowError(PalmoError);

    expect(() =>
      parseAppopModeOutput("No UID for com.missing.app in user 0\n", "WAKE_LOCK", "com.missing.app"),
    ).toThrowError(PalmoError);
    expect(() => parseAppopModeOutput("", "WAKE_LOCK", "com.a.b")).toThrowError(PalmoError);
  });

  it("handles RUN_ANY_IN_BACKGROUND AOSP MODE_DEFAULT semantics in parseAppopStateOutput", () => {
    // Absent entry uses AOSP MODE_ALLOWED (allow) on both Android 9-16 and Android 17
    expect(
      parseAppopStateOutput("No operations.\n", "RUN_ANY_IN_BACKGROUND", "com.a.b"),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "No operations.\nDefault mode: allow\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "allow",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "No operations.\nDefault mode: ignore\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "default",
    });

    // Persisted MODE_DEFAULT (3) != MODE_ALLOWED (0) is treated as restricted by AppStateTrackerImpl
    expect(
      parseAppopStateOutput(
        "RUN_ANY_IN_BACKGROUND: default; time=+1m ago\nDefault mode: allow\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "default",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: default\nDefault mode: allow\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "default",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: RUN_ANY_IN_BACKGROUND: default\nDefault mode: allow\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "default",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: allow\nRUN_ANY_IN_BACKGROUND: default; time=+2m ago\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "default",
      packageMode: "default",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: ignore\nRUN_ANY_IN_BACKGROUND: default; time=+2m ago\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "default",
    });

    // AOSP UID mode takes precedence over package mode for RUN_ANY_IN_BACKGROUND
    expect(
      parseAppopStateOutput(
        "Uid mode: ignore\nRUN_ANY_IN_BACKGROUND: allow; time=+2m ago\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "allow",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: default\nRUN_ANY_IN_BACKGROUND: allow; time=+2m ago\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "default",
      packageMode: "allow",
    });
    expect(
      parseAppopStateOutput(
        "Uid mode: default\nRUN_ANY_IN_BACKGROUND: ignore; time=+2m ago\n",
        "RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "ignore",
    });

    // OP_ prefix variant matches unprefixed cmd appops get output
    expect(
      parseAppopStateOutput(
        "RUN_ANY_IN_BACKGROUND: ignore; time=+1m ago\n",
        "OP_RUN_ANY_IN_BACKGROUND",
        "com.a.b",
      ),
    ).toEqual({
      effectiveMode: "ignore",
      packageMode: "ignore",
    });
  });

  it("normalizes am get-standby-bucket numeric codes and names", () => {
    expect(parseStandbyBucketOutput("5\n", "com.a.b")).toBe("active");
    expect(parseStandbyBucketOutput("10\n", "com.a.b")).toBe("active");
    expect(parseStandbyBucketOutput("20\n", "com.a.b")).toBe("working_set");
    expect(parseStandbyBucketOutput("30\n", "com.a.b")).toBe("frequent");
    expect(parseStandbyBucketOutput("40\n", "com.a.b")).toBe("rare");
    expect(parseStandbyBucketOutput("45\n", "com.a.b")).toBe("restricted");
    expect(parseStandbyBucketOutput("50\n", "com.a.b")).toBe("never");
    expect(parseStandbyBucketOutput("working_set\n", "com.a.b")).toBe("working_set");
    expect(parseStandbyBucketOutput("STANDBY_BUCKET_RARE\n", "com.a.b")).toBe("rare");
    expect(parseStandbyBucketOutput("com.a.b: 20\n", "com.a.b")).toBe("working_set");

    expect(() => parseStandbyBucketOutput("com.other.pkg: 20\n", "com.a.b")).toThrowError(
      PalmoError,
    );
    expect(() => parseStandbyBucketOutput("999\n", "com.a.b")).toThrowError(PalmoError);
    expect(() => parseStandbyBucketOutput("Error: Unknown package\n", "com.a.b")).toThrowError(
      PalmoError,
    );
  });
});

describe("applyProfile, verifyProfile, idempotency, and full undoHistory cycle", () => {
  const FULL_PROFILE: DeviceProfileInput = {
    name: "full-profile-cycle-test",
    guardMode: "open",
    packages: {
      disable: [
        "com.example.enabled",
        "com.example.already_disabled",
        "com.example.not_installed",
      ],
      uninstallSystem: [
        "com.example.sysbloat",
        "com.example.already_absent",
      ],
    },
    settings: {
      global: {
        fresh_unset_key: "7",
        already_matching_key: "0",
        literal_null_key: "1",
        set_to_literal_null: "null",
        multiline_eq_key: "replaced",
        b: "real_b_now",
      },
      secure: {
        custom_special: "it's $(safe); echo ok",
      },
      system: {
        screen_off_timeout: "1800000",
      },
    },
    appops: [
      { packageName: "com.example.bgapp", op: "RUN_IN_BACKGROUND", mode: "ignore" },
      { packageName: "com.example.bgapp", op: "SYSTEM_ALERT_WINDOW", mode: "deny" },
      { packageName: "com.example.bgapp", op: "WAKE_LOCK", mode: "deny" },
      { packageName: "com.example.bgapp", op: "POST_NOTIFICATION", mode: "ignore" },
      { packageName: "com.example.bgapp", op: "READ_CLIPBOARD", mode: "default" },
    ],
    standbyBuckets: [
      { packageName: "com.example.bgapp", bucket: "restricted" },
      { packageName: "com.example.activeapp", bucket: "active" },
    ],
  };

  it("performs dry-run with zero writes, preserves multiline a\\nb=c settings, applies diffs idempotently, and reverts everything via undoHistory", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { state, transport, commands, writeCommands, enqueueSpy } = makeStatefulMockDevice({
      installedPackages: {
        "com.example.enabled": "/system/app/Enabled/Enabled.apk",
        "com.example.already_disabled": "/system/app/Disabled/Disabled.apk",
        "com.example.sysbloat": "/product/app/SysBloat/SysBloat.apk",
        "com.example.bgapp": "/data/app/~~a==/com.example.bgapp/base.apk",
        "com.example.activeapp": "/data/app/~~b==/com.example.activeapp/base.apk",
      },
      disabledPackages: ["com.example.already_disabled"],
      settings: {
        global: {
          already_matching_key: "0",
          literal_null_key: "null",
          // Multiline value containing "b=c" while "b" itself does NOT exist in DB!
          multiline_eq_key: "a\nb=c",
        },
        secure: {
          custom_special: "orig'val",
        },
        system: {
          screen_off_timeout: "60000",
        },
      },
      appops: {
        // Only Uid mode set -> package had NO override ("default")
        "com.example.bgapp:RUN_IN_BACKGROUND": { uidMode: "allow" },
        // Package-level override exists ("foreground") -> undo must restore "foreground"
        "com.example.bgapp:SYSTEM_ALERT_WINDOW": { uidMode: "allow", packageMode: "foreground" },
        // WAKE_LOCK absent -> "No operations." -> "default"
        // POST_NOTIFICATION already matches "ignore" -> no-op
        "com.example.bgapp:POST_NOTIFICATION": { uidMode: "allow", packageMode: "ignore" },
        // READ_CLIPBOARD has only Uid mode (packageMode is already "default") -> desired "default" is no-op
        "com.example.bgapp:READ_CLIPBOARD": { uidMode: "allow" },
      },
      standbyBuckets: {
        "com.example.bgapp": "20", // working_set -> will change to restricted
        "com.example.activeapp": "5", // 5 normalizes to active -> already matches!
      },
    });

    // 1. Verify before apply reports exact drifts (13 changes)
    const beforeVerify = await verifyProfile(transport, FULL_PROFILE);
    expect(beforeVerify.compliant).toBe(false);
    expect(beforeVerify.driftCount).toBe(13);
    expect(writeCommands).toEqual([]);

    // 2. Dry-run sends ZERO write commands and saves ZERO history
    const dryRunRes = await applyProfile(transport, FULL_PROFILE, store, {
      dryRun: true,
      uadCatalog: DEFAULT_TEST_UAD_CATALOG,
    });
    expect(dryRunRes.dryRun).toBe(true);
    expect(dryRunRes.historyId).toBeNull();
    expect(dryRunRes.applied).toEqual([]);
    expect(dryRunRes.planned).toHaveLength(13);
    expect(dryRunRes.skippedNoop.map((s) => `${s.kind}:${s.target}:${s.reason}`)).toEqual([
      "package_disable:com.example.already_disabled:already_disabled",
      "package_disable:com.example.not_installed:not_installed",
      "package_uninstall_system:com.example.already_absent:already_absent",
      "setting_put:global:already_matching_key:already_set",
      "appop_set:com.example.bgapp:POST_NOTIFICATION:already_set",
      "appop_set:com.example.bgapp:READ_CLIPBOARD:already_set",
      "standby_bucket:com.example.activeapp:already_set",
    ]);
    expect(writeCommands).toEqual([]);
    expect(await store.list()).toEqual([]);

    // 3. First real apply executes inside enqueue and records exact previous states
    const firstApply = await applyProfile(transport, FULL_PROFILE, store, {
      dryRun: false,
      uadCatalog: DEFAULT_TEST_UAD_CATALOG,
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(firstApply.dryRun).toBe(false);
    expect(firstApply.applied).toHaveLength(13);
    expect(firstApply.skippedNoop).toHaveLength(7);
    expect(firstApply.historyId).toMatch(/^profile_/);
    expect(writeCommands).toHaveLength(13);

    // 4. Verify after apply is 100% compliant
    const afterVerify = await verifyProfile(transport, FULL_PROFILE);
    expect(afterVerify.compliant).toBe(true);
    expect(afterVerify.driftCount).toBe(0);
    expect(afterVerify.drifts).toEqual([]);

    // 5. Second apply is strictly idempotent: 0 mutations, no new history written
    writeCommands.length = 0;
    const secondApply = await applyProfile(transport, FULL_PROFILE, store, {
      dryRun: false,
      uadCatalog: DEFAULT_TEST_UAD_CATALOG,
    });
    expect(secondApply.planned).toEqual([]);
    expect(secondApply.applied).toEqual([]);
    expect(secondApply.historyId).toBeNull();
    expect(secondApply.skippedNoop).toHaveLength(20);
    expect(writeCommands).toEqual([]);
    expect(await store.list()).toHaveLength(1);

    // 6. Full undo restores EVERY change accurately
    commands.length = 0;
    writeCommands.length = 0;
    const undoRes = await undoHistory(transport, store, firstApply.historyId!);
    expect(undoRes.revertedCount).toBe(13);
    expect(undoRes.skippedCount).toBe(0);

    // Must never issue broad appops reset
    for (const cmd of commands) {
      expect(cmd).not.toContain("reset");
    }

    // Verify exact restored device state
    expect(state.disabledPackages.has("com.example.enabled")).toBe(false);
    expect(state.disabledPackages.has("com.example.already_disabled")).toBe(true);
    expect(state.installedPackages.has("com.example.sysbloat")).toBe(true);

    // fresh_unset_key, set_to_literal_null, and b did NOT exist before apply -> deleted on undo!
    expect(state.settings.global.has("fresh_unset_key")).toBe(false);
    expect(state.settings.global.has("set_to_literal_null")).toBe(false);
    expect(state.settings.global.has("b")).toBe(false);
    // Multiline setting "a\nb=c" is preserved integrally!
    expect(state.settings.global.get("multiline_eq_key")).toBe("a\nb=c");
    // literal_null_key existed with literal "null" -> restored to literal "null"!
    expect(state.settings.global.has("literal_null_key")).toBe(true);
    expect(state.settings.global.get("literal_null_key")).toBe("null");
    expect(state.settings.global.get("already_matching_key")).toBe("0");
    expect(state.settings.secure.get("custom_special")).toBe("orig'val");
    expect(state.settings.system.get("screen_off_timeout")).toBe("60000");

    // AppOps restored surgically:
    // - RUN_IN_BACKGROUND had only Uid mode (no package override) -> reverted via "default", leaving packageMode undefined!
    expect(state.appops.get("com.example.bgapp:RUN_IN_BACKGROUND")).toEqual({ uidMode: "allow" });
    // - SYSTEM_ALERT_WINDOW had explicit packageMode "foreground" -> restored to "foreground"!
    expect(state.appops.get("com.example.bgapp:SYSTEM_ALERT_WINDOW")).toEqual({
      uidMode: "allow",
      packageMode: "foreground",
    });
    // - WAKE_LOCK had no operations -> reverted via "default", removed cleanly!
    expect(state.appops.has("com.example.bgapp:WAKE_LOCK")).toBe(false);
    expect(state.appops.get("com.example.bgapp:POST_NOTIFICATION")?.packageMode).toBe("ignore");
    expect(state.appops.get("com.example.bgapp:READ_CLIPBOARD")).toEqual({ uidMode: "allow" });

    // Standby bucket restored to normalized previous bucket ("working_set")
    expect(state.standbyBuckets.get("com.example.bgapp")).toBe("working_set");
    expect(state.standbyBuckets.get("com.example.activeapp")).toBe("5");
  });
});

describe("Security invariants, UAD Unsafe, pre-write history, & partial failure", () => {
  it("always blocks anti-bootloop protected packages (common and OEM-specific) in both dry-run and apply", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });

    const { transport: samsungTransport, writeCommands: samsungWrites } = makeStatefulMockDevice({
      oem: "samsung",
      installedPackages: {
        "com.samsung.android.lool": "/system/priv-app/Lool/Lool.apk",
        "com.example.safe": "/product/app/Safe/Safe.apk",
      },
    });

    const samsungProfile: DeviceProfileInput = {
      name: "bad-samsung",
      packages: {
        disable: ["com.example.safe", "com.samsung.android.lool"],
      },
      settings: {
        global: { window_animation_scale: "0" },
      },
    };

    await expect(
      applyProfile(samsungTransport, samsungProfile, store, {
        dryRun: true,
        uadCatalog: DEFAULT_TEST_UAD_CATALOG,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    await expect(
      applyProfile(samsungTransport, samsungProfile, store, {
        dryRun: false,
        uadCatalog: DEFAULT_TEST_UAD_CATALOG,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(samsungWrites).toEqual([]);

    const { transport: xiaomiTransport, writeCommands: xiaomiWrites } = makeStatefulMockDevice({
      oem: "xiaomi",
      installedPackages: {
        "com.miui.securitycenter": "/system_ext/priv-app/Sec/Sec.apk",
      },
    });

    await expect(
      applyProfile(
        xiaomiTransport,
        {
          name: "bad-xiaomi",
          packages: { uninstallSystem: ["com.miui.securitycenter"] },
        },
        store,
        { dryRun: false, uadCatalog: DEFAULT_TEST_UAD_CATALOG },
      ),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(xiaomiWrites).toEqual([]);

    // Common AOSP critical package is blocked even if not installed
    await expect(
      applyProfile(
        xiaomiTransport,
        {
          name: "bad-aosp",
          packages: { disable: ["com.android.systemui"] },
        },
        store,
        { dryRun: true, uadCatalog: DEFAULT_TEST_UAD_CATALOG },
      ),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
  });

  it("blocks UAD-ng Unsafe packages (from cached uad_lists.json) and fails closed if UAD catalog is missing on package mutations", async () => {
    const dataDir = createTempDir();
    const store = new HistoryStore({ dataDir });
    const { transport, writeCommands } = makeStatefulMockDevice({
      installedPackages: {
        "com.custom.uad_unsafe": "/system/priv-app/CustomUnsafe/CustomUnsafe.apk",
        "com.example.enabled": "/product/app/Enabled/Enabled.apk",
      },
    });

    // Fail-closed when cache/uad_lists.json is missing for package-mutating profiles
    await expect(
      applyProfile(
        transport,
        { name: "needs-uad", packages: { disable: ["com.example.enabled"] } },
        store,
        { dryRun: false },
      ),
    ).rejects.toMatchObject({ code: "UAD_CATALOG_MISSING", retryable: false });
    expect(writeCommands).toEqual([]);

    // Once UAD catalog is cached in dataDir, Unsafe package NOT in fixed OEM list is blocked
    seedUadCatalogCache(dataDir, {
      "com.custom.uad_unsafe": {
        list: "Aosp",
        description: "Critical component in UAD-ng",
        removal: "Unsafe",
      },
      "com.example.enabled": {
        list: "Oem",
        description: "Safe to disable",
        removal: "Recommended",
      },
    });

    await expect(
      applyProfile(
        transport,
        { name: "unsafe-disable", packages: { disable: ["com.custom.uad_unsafe"] } },
        store,
        { dryRun: true },
      ),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });

    await expect(
      applyProfile(
        transport,
        { name: "unsafe-uninstall", packages: { uninstallSystem: ["com.custom.uad_unsafe"] } },
        store,
        { dryRun: false },
      ),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(writeCommands).toEqual([]);
  });

  it("rejects uninstallSystem for user apps (/data/app/) and allows all 4 system partitions", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });

    const { transport: userAppTransport, writeCommands: userWrites } = makeStatefulMockDevice({
      installedPackages: {
        "com.example.userapp": "/data/app/~~xyz==/com.example.userapp/base.apk",
      },
    });

    const userProfile: DeviceProfileInput = {
      name: "bad-user-uninstall",
      packages: { uninstallSystem: ["com.example.userapp"] },
    };

    await expect(
      applyProfile(userAppTransport, userProfile, store, {
        dryRun: true,
        uadCatalog: DEFAULT_TEST_UAD_CATALOG,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    await expect(
      applyProfile(userAppTransport, userProfile, store, {
        dryRun: false,
        uadCatalog: DEFAULT_TEST_UAD_CATALOG,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(userWrites).toEqual([]);

    const { transport: sysTransport } = makeStatefulMockDevice({
      installedPackages: {
        "com.oem.a": "/system/app/A/A.apk",
        "com.oem.b": "/product/app/B/B.apk",
        "com.oem.c": "/vendor/app/C/C.apk",
        "com.oem.d": "/system_ext/priv-app/D/D.apk",
      },
    });

    const res = await applyProfile(
      sysTransport,
      {
        name: "all-sys-partitions",
        packages: {
          uninstallSystem: ["com.oem.a", "com.oem.b", "com.oem.c", "com.oem.d"],
        },
      },
      store,
      { dryRun: false, uadCatalog: DEFAULT_TEST_UAD_CATALOG },
    );
    expect(res.applied).toHaveLength(4);
    expect(res.historyId).toMatch(/^profile_/);
  });

  it("rejects unexpected extra lines alongside package confirmation output", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({
      installedPackages: {
        "com.example.sysbloat": "/system/app/SysBloat/SysBloat.apk",
      },
      onWriteCommand: () => ({
        stdout: "Warning: partial state\nSuccess\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      applyProfile(
        transport,
        {
          name: "strict-confirm",
          packages: { uninstallSystem: ["com.example.sysbloat"] },
        },
        store,
        { dryRun: false, uadCatalog: DEFAULT_TEST_UAD_CATALOG },
      ),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });
  });

  it("persists history BEFORE any ADB write so disk-full on save sends ZERO write commands", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    vi.spyOn(store, "save").mockRejectedValueOnce(
      new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: "ENOSPC: no space left on device",
        retryable: false,
      }),
    );

    const { transport, writeCommands } = makeStatefulMockDevice({});

    await expect(
      applyProfile(
        transport,
        {
          name: "disk-full-before-write",
          settings: { global: { stay_on_while_plugged_in: "7" } },
        },
        store,
        { dryRun: false },
      ),
    ).rejects.toMatchObject({ code: "HISTORY_IO_ERROR", retryable: false });

    expect(writeCommands).toEqual([]);
  });

  it("reconciles pre-saved history on partial failure and keeps pre-apply backup intact if reconciliation fails", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    let writeCount = 0;

    const { state, transport } = makeStatefulMockDevice({
      settings: {
        global: {
          step_one: "old1",
        },
      },
      onWriteCommand: (argv) => {
        writeCount += 1;
        if (argv[0] === "settings" && argv[1] === "put" && argv[3] === "step_three") {
          return {
            stdout: "",
            stderr: "Error: simulated write failure on step_three\n",
            exitCode: 1,
            truncated: false,
          };
        }
        return undefined;
      },
    });

    let caught: unknown;
    try {
      await applyProfile(
        transport,
        {
          name: "partial-failure",
          settings: {
            global: {
              step_one: "new1",
              step_two: "new2",
              step_three: "new3",
              step_four: "new4",
            },
          },
        },
        store,
        { dryRun: false },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(PalmoError);
    const palmoErr = caught as PalmoError;
    expect(palmoErr.code).toBe("PROFILE_STEP_FAILED");
    expect(writeCount).toBe(3);

    // Pre-saved history was atomically reconciled down to the 2 confirmed mutations
    const records = await store.list();
    expect(records).toHaveLength(1);
    const partialRecord = records[0]!;
    expect(partialRecord.entries).toHaveLength(2);
    expect(palmoErr.message).toContain(partialRecord.id);

    // Undo cleanly reverts step_two (delete) and step_one (restore "old1")
    const undoRes = await undoHistory(transport, store, partialRecord.id);
    expect(undoRes.revertedCount).toBe(2);
    expect(state.settings.global.get("step_one")).toBe("old1");
    expect(state.settings.global.has("step_two")).toBe(false);

    // Now test disk full during reconciliation: pre-apply backup remains intact on disk!
    const store2 = new HistoryStore({ dataDir: createTempDir() });
    vi.spyOn(store2, "update").mockRejectedValueOnce(
      new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: "ENOSPC during update",
        retryable: false,
      }),
    );
    const { state: state2, transport: transport2 } = makeStatefulMockDevice({
      settings: { global: { step_one: "orig1" } },
      onWriteCommand: (argv) => {
        if (argv[0] === "settings" && argv[1] === "put" && argv[3] === "step_two") {
          return { stdout: "", stderr: "Error: boom\n", exitCode: 1, truncated: false };
        }
        return undefined;
      },
    });

    let caught2: unknown;
    try {
      await applyProfile(
        transport2,
        {
          name: "reconcile-disk-full",
          settings: { global: { step_one: "changed1", step_two: "changed2" } },
        },
        store2,
        { dryRun: false },
      );
    } catch (error) {
      caught2 = error;
    }

    expect(caught2).toBeInstanceOf(PalmoError);
    const savedBackups = await store2.list();
    expect(savedBackups).toHaveLength(1);
    const backup = savedBackups[0]!;
    expect((caught2 as PalmoError).message).toContain(backup.id);

    // Pre-apply backup on disk still safely reverts step_one!
    await undoHistory(transport2, store2, backup.id);
    expect(state2.settings.global.get("step_one")).toBe("orig1");
    expect(state2.settings.global.has("step_two")).toBe(false);
  });

  it("removes pre-saved history when the very first mutation fails with proven non-zero exit", async () => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({
      onWriteCommand: () => ({
        stdout: "",
        stderr: "SecurityException: denied\n",
        exitCode: 1,
        truncated: false,
      }),
    });

    await expect(
      applyProfile(
        transport,
        {
          name: "first-step-fail",
          settings: { global: { stay_on_while_plugged_in: "7" } },
        },
        store,
        { dryRun: false },
      ),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });

    expect(await store.list()).toEqual([]);
  });

  it.each([false, true])("invalidates resolution on first profile disable (throws=%s)", async fails => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const pkg = "com.example.enabled";
    const { transport } = makeStatefulMockDevice({
      installedPackages: { [pkg]: "/system/app/Enabled/Enabled.apk" },
      onWriteCommand: () => {
        if (fails) throw new Error("first disable failed");
        return undefined;
      },
    });
    const resolve = () => resolveAppPackageByQuery(transport, undefined, pkg);
    await resolve();
    expect((await resolve()).cached).toBe(true);
    const result = applyProfile(transport, { name: "disable", packages: { disable: [pkg] } }, store,
      { dryRun: false, uadCatalog: DEFAULT_TEST_UAD_CATALOG });
    if (fails) await expect(result).rejects.toThrow("first disable failed");
    else await result;
    expect((await resolve()).cached).toBe(false);
  });

  it.each([
    ["signal exit", { stdout: "", stderr: "", exitCode: 137 }],
    ["crash banner", { stdout: "", stderr: "Killed\n", exitCode: 1 }],
    [
      "positive confirmation with non-zero exit",
      { stdout: "Package com.example.enabled new state: disabled-user\n", stderr: "", exitCode: 1 },
    ],
  ])("keeps undo history when a mutation fails ambiguously (%s)", async (_label, outcome) => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({
      installedPackages: { "com.example.enabled": "/system/app/Enabled/Enabled.apk" },
      onWriteCommand: () => ({ ...outcome, truncated: false }),
    });

    await expect(
      applyProfile(
        transport,
        { name: "ambiguous-fail", packages: { disable: ["com.example.enabled"] } },
        store,
        { dryRun: false, uadCatalog: DEFAULT_TEST_UAD_CATALOG },
      ),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED" });

    const records = await store.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.entries).toEqual([
      { type: "package_disable", pkg: "com.example.enabled", previousState: "enabled" },
    ]);
  });

  it.each([
    {
      label: "setting_put explicit Success with exitCode 1",
      profile: { name: "sp-success", settings: { global: { stay_on_while_plugged_in: "7" } } },
      outcome: { stdout: "Success\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "setting_put New value confirmation with exitCode 1",
      profile: { name: "sp-newval", settings: { global: { stay_on_while_plugged_in: "7" } } },
      outcome: { stdout: "New value: 7\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "setting_put Error + Success contradictory lines with exitCode 1",
      profile: { name: "sp-mixed", settings: { global: { stay_on_while_plugged_in: "7" } } },
      outcome: { stdout: "Error: post-hook failed\nSuccess\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "setting_put unrecognized non-error stdout with exitCode 1",
      profile: { name: "sp-oem", settings: { global: { stay_on_while_plugged_in: "7" } } },
      outcome: { stdout: "Value persisted by OEM provider\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "setting_put explicit Error stdout with exitCode 1",
      profile: { name: "sp-err", settings: { global: { stay_on_while_plugged_in: "7" } } },
      outcome: { stdout: "Error: invalid key\n", stderr: "", exitCode: 1 },
      keepHistory: false,
    },
    {
      label: "appop_set mode confirmation with exitCode 1",
      profile: {
        name: "ao-mode",
        appops: [{ packageName: "com.example.bgapp", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" as const }],
      },
      outcome: { stdout: "New mode: ignore\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "appop_set unrecognized non-error stdout with exitCode 1",
      profile: {
        name: "ao-oem",
        appops: [{ packageName: "com.example.bgapp", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" as const }],
      },
      outcome: { stdout: "Applied override\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "appop_set Unknown operation stdout with exitCode 1",
      profile: {
        name: "ao-err",
        appops: [{ packageName: "com.example.bgapp", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" as const }],
      },
      outcome: { stdout: "Unknown operation RUN_ANY_IN_BACKGROUND\n", stderr: "", exitCode: 1 },
      keepHistory: false,
    },
    {
      label: "standby_bucket confirmation with exitCode 1",
      profile: {
        name: "sb-confirm",
        standbyBuckets: [{ packageName: "com.example.bgapp", bucket: "rare" as const }],
      },
      outcome: { stdout: "Standby bucket set to rare\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "standby_bucket unrecognized non-error stdout with exitCode 1",
      profile: {
        name: "sb-oem",
        standbyBuckets: [{ packageName: "com.example.bgapp", bucket: "rare" as const }],
      },
      outcome: { stdout: "Bucket updated\n", stderr: "", exitCode: 1 },
      keepHistory: true,
    },
    {
      label: "standby_bucket Unknown bucket stdout with exitCode 1",
      profile: {
        name: "sb-err",
        standbyBuckets: [{ packageName: "com.example.bgapp", bucket: "rare" as const }],
      },
      outcome: { stdout: "Unknown bucket rare\n", stderr: "", exitCode: 1 },
      keepHistory: false,
    },
  ])("handles positive/ambiguous vs proven-failure stdout for $label", async ({ profile, outcome, keepHistory }) => {
    const store = new HistoryStore({ dataDir: createTempDir() });
    const { transport } = makeStatefulMockDevice({
      appops: { "com.example.bgapp": { RUN_ANY_IN_BACKGROUND: "allow" } },
      standbyBuckets: { "com.example.bgapp": "active" },
      onWriteCommand: () => ({ ...outcome, truncated: false }),
    });

    await expect(
      applyProfile(transport, profile, store, { dryRun: false }),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });

    const records = await store.list();
    if (keepHistory) {
      expect(records).toHaveLength(1);
    } else {
      expect(records).toEqual([]);
    }
  });

  it("preserves uncertain in-flight step on timeout after simulated mutation (both first-step and partial failure)", async () => {
    // 1. Timeout on the very first step AFTER the device actually mutated the setting
    const store1 = new HistoryStore({ dataDir: createTempDir() });
    let timedOutOnce1 = false;
    const { state: state1, transport: transport1 } = makeStatefulMockDevice({
      settings: { global: { stay_on_while_plugged_in: "0" } },
      onWriteCommand: (argv, _raw, mockState) => {
        if (
          !timedOutOnce1 &&
          argv[0] === "settings" &&
          argv[1] === "put" &&
          argv[3] === "stay_on_while_plugged_in"
        ) {
          timedOutOnce1 = true;
          // Simulate Android applying the write right before ADB times out
          mockState.settings.global.set("stay_on_while_plugged_in", argv[4]!);
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: "Shell command timed out after 15000ms.",
            retryable: true,
          });
        }
        return undefined;
      },
    });

    let err1: unknown;
    try {
      await applyProfile(
        transport1,
        {
          name: "first-step-timeout",
          settings: { global: { stay_on_while_plugged_in: "7" } },
        },
        store1,
        { dryRun: false },
      );
    } catch (error) {
      err1 = error;
    }

    expect(err1).toBeInstanceOf(PalmoError);
    expect((err1 as PalmoError).code).toBe("ADB_TIMEOUT");
    // Device WAS mutated despite the timeout
    expect(state1.settings.global.get("stay_on_while_plugged_in")).toBe("7");

    // Pre-saved history MUST be preserved (NOT removed!) so undo restores "0"
    const records1 = await store1.list();
    expect(records1).toHaveLength(1);
    const rec1 = records1[0]!;
    expect(rec1.entries).toHaveLength(1);
    expect((err1 as PalmoError).message).toContain(rec1.id);

    await undoHistory(transport1, store1, rec1.id);
    expect(state1.settings.global.get("stay_on_while_plugged_in")).toBe("0");

    // 2. Partial failure: step 1 confirmed, step 2 mutates then times out, step 3 never runs
    const store2 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state2, transport: transport2 } = makeStatefulMockDevice({
      settings: { global: { step_one: "old1" } },
      onWriteCommand: (argv, _raw, mockState) => {
        if (argv[0] === "settings" && argv[1] === "put" && argv[3] === "step_two") {
          mockState.settings.global.set("step_two", argv[4]!);
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: "Shell command timed out on step_two.",
            retryable: true,
          });
        }
        return undefined;
      },
    });

    let err2: unknown;
    try {
      await applyProfile(
        transport2,
        {
          name: "partial-step-timeout",
          settings: {
            global: {
              step_one: "new1",
              step_two: "new2",
              step_three: "new3",
            },
          },
        },
        store2,
        { dryRun: false },
      );
    } catch (error) {
      err2 = error;
    }

    expect(err2).toBeInstanceOf(PalmoError);
    expect((err2 as PalmoError).code).toBe("ADB_TIMEOUT");
    expect(state2.settings.global.get("step_one")).toBe("new1");
    expect(state2.settings.global.get("step_two")).toBe("new2");
    expect(state2.settings.global.has("step_three")).toBe(false);

    // Reconciled history keeps step_one (confirmed) + step_two (uncertain), excluding step_three
    const records2 = await store2.list();
    expect(records2).toHaveLength(1);
    const rec2 = records2[0]!;
    expect(rec2.entries).toHaveLength(2);
    expect((err2 as PalmoError).message).toContain(rec2.id);

    // Undo reverts BOTH step_two (delete) and step_one (restore "old1")!
    await undoHistory(transport2, store2, rec2.id);
    expect(state2.settings.global.get("step_one")).toBe("old1");
    expect(state2.settings.global.has("step_two")).toBe(false);
    expect(state2.settings.global.has("step_three")).toBe(false);
  });

  it("disambiguates multiline 'sample\\nb=null' when b is absent vs present and fails closed on corrupted lists", async () => {
    // Case 1: a="sample\nb=null" and b does NOT exist -> undo must DELETE b (never create b="null")
    const store1 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state1, transport: transport1 } = makeStatefulMockDevice({
      settings: {
        global: {
          a: "sample\nb=null",
        },
      },
    });

    const profileB: DeviceProfileInput = {
      name: "disambiguate-b",
      settings: { global: { b: "1" } },
    };

    const verifyBefore = await verifyProfile(transport1, profileB);
    expect(verifyBefore.compliant).toBe(false);
    expect(verifyBefore.drifts[0]?.actual).toBeNull();

    const apply1 = await applyProfile(transport1, profileB, store1, { dryRun: false });
    expect(apply1.applied).toHaveLength(1);
    expect(apply1.historyId).toMatch(/^profile_/);
    const rec1 = await store1.load(apply1.historyId!);
    expect(rec1.entries).toEqual([
      {
        type: "setting_put",
        namespace: "global",
        key: "b",
        existed: false,
        previousValue: null,
      },
    ]);

    await undoHistory(transport1, store1, apply1.historyId!);
    expect(state1.settings.global.has("b")).toBe(false);
    expect(state1.settings.global.get("a")).toBe("sample\nb=null");

    // Case 2: multi-hop a="sample\nc=1\nb=null" where both c and b are absent
    const store2 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state2, transport: transport2 } = makeStatefulMockDevice({
      settings: {
        global: {
          a: "sample\nc=1\nb=null",
        },
      },
    });
    const apply2 = await applyProfile(transport2, profileB, store2, { dryRun: false });
    await undoHistory(transport2, store2, apply2.historyId!);
    expect(state2.settings.global.has("b")).toBe(false);

    // Case 3: a="sample\nb=null" AND b ALSO genuinely exists with literal "null"
    const store3 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state3, transport: transport3 } = makeStatefulMockDevice({
      settings: {
        global: {
          a: "sample\nb=null",
          b: "null",
        },
      },
    });
    const apply3 = await applyProfile(transport3, profileB, store3, { dryRun: false });
    const rec3 = await store3.load(apply3.historyId!);
    expect(rec3.entries).toEqual([
      {
        type: "setting_put",
        namespace: "global",
        key: "b",
        existed: true,
        previousValue: "null",
      },
    ]);
    await undoHistory(transport3, store3, apply3.historyId!);
    expect(state3.settings.global.get("b")).toBe("null");

    // Case 3b: spoofed candidate origin — a="sample\nc=1", b="null" (real!), c="1\nb=null"
    // The first "c=1" belongs to "a", so the first "b=null" is real and MUST be restored on undo!
    const store3b = new HistoryStore({ dataDir: createTempDir() });
    const { state: state3b, transport: transport3b } = makeStatefulMockDevice({
      settings: {
        global: {
          a: "sample\nc=1",
          b: "null",
          c: "1\nb=null",
        },
      },
    });
    const apply3b = await applyProfile(transport3b, profileB, store3b, { dryRun: false });
    const rec3b = await store3b.load(apply3b.historyId!);
    expect(rec3b.entries).toEqual([
      {
        type: "setting_put",
        namespace: "global",
        key: "b",
        existed: true,
        previousValue: "null",
      },
    ]);
    await undoHistory(transport3b, store3b, apply3b.historyId!);
    expect(state3b.settings.global.has("b")).toBe(true);
    expect(state3b.settings.global.get("b")).toBe("null");

    // Case 3c: double-spoofed absent b — a="sample\nc=1\nb=null", c="1\nb=null", b absent -> undo deletes b!
    const store3c = new HistoryStore({ dataDir: createTempDir() });
    const { state: state3c, transport: transport3c } = makeStatefulMockDevice({
      settings: {
        global: {
          a: "sample\nc=1\nb=null",
          c: "1\nb=null",
        },
      },
    });
    const apply3c = await applyProfile(transport3c, profileB, store3c, { dryRun: false });
    const rec3c = await store3c.load(apply3c.historyId!);
    expect(rec3c.entries).toEqual([
      {
        type: "setting_put",
        namespace: "global",
        key: "b",
        existed: false,
        previousValue: null,
      },
    ]);
    await undoHistory(transport3c, store3c, apply3c.historyId!);
    expect(state3c.settings.global.has("b")).toBe(false);

    // Case 3d: null disambiguation preceded by an OEM '#' multiline setting key
    const store3d = new HistoryStore({ dataDir: createTempDir() });
    const { state: state3d, transport: transport3d } = makeStatefulMockDevice({
      settings: {
        global: {
          "0#BLUETOOTHHEADSETPLUGIN": "-1",
          "0#oem_multiline": "first\nb=null",
        },
      },
    });
    const apply3d = await applyProfile(transport3d, profileB, store3d, { dryRun: false });
    const rec3d = await store3d.load(apply3d.historyId!);
    expect(rec3d.entries).toEqual([
      {
        type: "setting_put",
        namespace: "global",
        key: "b",
        existed: false,
        previousValue: null,
      },
    ]);
    await undoHistory(transport3d, store3d, apply3d.historyId!);
    expect(state3d.settings.global.has("b")).toBe(false);

    // Case 4: unresolvable / corrupted list fails closed with 0 writes
    const store4 = new HistoryStore({ dataDir: createTempDir() });
    const writeCommands4: string[] = [];
    const corruptedTransport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "CORRUPT-1", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_s, task) => task()),
      shell: vi.fn(async (_s, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd === "'settings' 'list' 'global'") {
          return {
            stdout: "a=sample\norphan_key=1\nb=null\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd === "'settings' 'get' 'global' 'a'") {
          return { stdout: "sample\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (
          cmd === "'settings' 'get' 'global' 'b'" ||
          cmd === "'settings' 'get' 'global' 'orphan_key'"
        ) {
          return { stdout: "null\n", stderr: "", exitCode: 0, truncated: false };
        }
        writeCommands4.push(cmd);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    await expect(
      applyProfile(corruptedTransport, profileB, store4, { dryRun: false }),
    ).rejects.toMatchObject({ code: "ADB_COMMAND_FAILED", retryable: false });
    expect(writeCommands4).toEqual([]);
  });

  it("applies, verifies, and safely reverts RUN_ANY_IN_BACKGROUND without ever writing MODE_DEFAULT", async () => {
    // 1. Applying ignore on fresh Android 17 output ("No operations.\nDefault mode: allow")
    //    records previousMode "allow", stays idempotent, and undo emits "allow" (never "default").
    const store1 = new HistoryStore({ dataDir: createTempDir() });
    let currentOutput = "No operations.\nDefault mode: allow\n";
    const commands1: string[] = [];
    const transport1: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "A17-1", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_s, task) => task()),
      shell: vi.fn(async (_s, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        commands1.push(cmd);
        if (cmd === "'cmd' 'appops' 'get' 'com.example.app' 'RUN_ANY_IN_BACKGROUND'") {
          return { stdout: currentOutput, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd === "'cmd' 'appops' 'set' 'com.example.app' 'RUN_ANY_IN_BACKGROUND' 'ignore'") {
          currentOutput = "RUN_ANY_IN_BACKGROUND: ignore; time=+1s ago\nDefault mode: allow\n";
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd === "'cmd' 'appops' 'set' 'com.example.app' 'RUN_ANY_IN_BACKGROUND' 'allow'") {
          currentOutput = "RUN_ANY_IN_BACKGROUND: allow; time=+1s ago\nDefault mode: allow\n";
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    const restrictProfile: DeviceProfileInput = {
      name: "restrict-run-any",
      appops: [{ packageName: "com.example.app", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" }],
    };

    const applyRes = await applyProfile(transport1, restrictProfile, store1, { dryRun: false });
    expect(applyRes.applied).toHaveLength(1);
    expect(applyRes.historyId).not.toBeNull();
    const saved = await store1.load(applyRes.historyId!);
    expect(saved.entries).toEqual([
      {
        type: "appop_set",
        pkg: "com.example.app",
        op: "RUN_ANY_IN_BACKGROUND",
        previousMode: "allow",
      },
    ]);

    expect((await verifyProfile(transport1, restrictProfile)).compliant).toBe(true);
    const secondApply = await applyProfile(transport1, restrictProfile, store1, { dryRun: false });
    expect(secondApply.applied).toEqual([]);
    expect(secondApply.historyId).toBeNull();

    commands1.length = 0;
    const undoRes = await undoHistory(transport1, store1, applyRes.historyId!);
    expect(undoRes.revertedCount).toBe(1);
    expect(commands1).toEqual([
      "'cmd' 'appops' 'set' 'com.example.app' 'RUN_ANY_IN_BACKGROUND' 'allow'",
    ]);

    // 2. Profile declaring mode: "default" for RUN_ANY_IN_BACKGROUND emits "allow",
    //    stays compliant & idempotent afterwards, and undo restores prior "ignore".
    const store2 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state2, transport: transport2, writeCommands: writes2 } = makeStatefulMockDevice({
      appops: {
        "com.example.bgapp:RUN_ANY_IN_BACKGROUND": { packageMode: "ignore" },
        "com.example.bgapp:WAKE_LOCK": { packageMode: "ignore" },
      },
    });
    const resetDefaultProfile: DeviceProfileInput = {
      name: "reset-defaults",
      appops: [
        { packageName: "com.example.bgapp", op: "RUN_ANY_IN_BACKGROUND", mode: "default" },
        { packageName: "com.example.bgapp", op: "WAKE_LOCK", mode: "default" },
      ],
    };

    const applyDefaultRes = await applyProfile(transport2, resetDefaultProfile, store2, {
      dryRun: false,
    });
    expect(applyDefaultRes.applied).toHaveLength(2);
    expect(writes2).toEqual([
      "'cmd' 'appops' 'set' 'com.example.bgapp' 'RUN_ANY_IN_BACKGROUND' 'allow'",
      "'cmd' 'appops' 'set' 'com.example.bgapp' 'WAKE_LOCK' 'default'",
    ]);
    expect(state2.appops.get("com.example.bgapp:RUN_ANY_IN_BACKGROUND")).toEqual({
      packageMode: "allow",
    });
    expect(state2.appops.has("com.example.bgapp:WAKE_LOCK")).toBe(false);

    // Compliant & idempotent on re-verify / re-apply
    expect((await verifyProfile(transport2, resetDefaultProfile)).compliant).toBe(true);
    writes2.length = 0;
    const reapplyDefaultRes = await applyProfile(transport2, resetDefaultProfile, store2, {
      dryRun: false,
    });
    expect(reapplyDefaultRes.applied).toEqual([]);
    expect(reapplyDefaultRes.historyId).toBeNull();
    expect(writes2).toEqual([]);

    // Undo restores both back to "ignore"
    await undoHistory(transport2, store2, applyDefaultRes.historyId!);
    expect(state2.appops.get("com.example.bgapp:RUN_ANY_IN_BACKGROUND")).toEqual({
      packageMode: "ignore",
    });
    expect(state2.appops.get("com.example.bgapp:WAKE_LOCK")).toEqual({
      packageMode: "ignore",
    });

    // 3. Broken persisted MODE_DEFAULT state on device is detected as drift and healed to "allow"
    const store3 = new HistoryStore({ dataDir: createTempDir() });
    let brokenOutput = "RUN_ANY_IN_BACKGROUND: default; time=+5m ago\nDefault mode: allow\n";
    const writes3: string[] = [];
    const expectedGet3 = "'cmd' 'appops' 'get' 'com.example.broken' 'RUN_ANY_IN_BACKGROUND'";
    const expectedSet3 = "'cmd' 'appops' 'set' 'com.example.broken' 'RUN_ANY_IN_BACKGROUND' 'allow'";
    const transport3: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "A17-3", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_s, task) => task()),
      shell: vi.fn(async (_s, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd === expectedGet3) {
          return { stdout: brokenOutput, stderr: "", exitCode: 0, truncated: false };
        }
        writes3.push(cmd);
        if (cmd === expectedSet3) {
          brokenOutput = "No operations.\nDefault mode: allow\n";
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        throw new Error(`Unexpected command in heal test: ${cmd}`);
      }),
    };

    const healProfile: DeviceProfileInput = {
      name: "heal-mode-default",
      appops: [
        { packageName: "com.example.broken", op: "OP_RUN_ANY_IN_BACKGROUND", mode: "default" },
      ],
    };
    const healAllowProfile: DeviceProfileInput = {
      name: "heal-mode-allow",
      appops: [{ packageName: "com.example.broken", op: "RUN_ANY_IN_BACKGROUND", mode: "allow" }],
    };

    const driftBefore = await verifyProfile(transport3, healProfile);
    expect(driftBefore.compliant).toBe(false);
    expect(driftBefore.drifts).toMatchObject([
      {
        kind: "appop_set",
        target: "com.example.broken:RUN_ANY_IN_BACKGROUND",
        actual: "default",
        expected: "allow",
      },
    ]);
    expect((await verifyProfile(transport3, healAllowProfile)).compliant).toBe(false);

    const healRes = await applyProfile(transport3, healProfile, store3, { dryRun: false });
    expect(writes3).toEqual([expectedSet3]);
    expect((await store3.load(healRes.historyId!)).entries).toEqual([
      {
        type: "appop_set",
        pkg: "com.example.broken",
        op: "RUN_ANY_IN_BACKGROUND",
        previousMode: "allow",
      },
    ]);
    expect((await verifyProfile(transport3, healProfile)).compliant).toBe(true);
    expect((await verifyProfile(transport3, healAllowProfile)).compliant).toBe(true);

    // 4. UID-level restriction takes precedence over package mode in AOSP:
    //    - verifyProfile flags drift even when packageMode is "allow"
    //    - applyProfile fails closed with PROFILE_STEP_FAILED (0 writes) instead of uselessly re-applying
    //    - with Uid mode: default and no package override, applying "ignore" records previousMode "allow"
    //      (derived from packageMode, never copying uidMode into package history)
    const store4 = new HistoryStore({ dataDir: createTempDir() });
    const writes4: string[] = [];
    const uidRestrictedTransport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "A17-4", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_s, task) => task()),
      shell: vi.fn(async (_s, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd === "'cmd' 'appops' 'get' 'com.example.uidblocked' 'RUN_ANY_IN_BACKGROUND'") {
          return {
            stdout: "Uid mode: ignore\nRUN_ANY_IN_BACKGROUND: allow; time=+1m ago\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd === "'cmd' 'appops' 'get' 'com.example.uidonly' 'RUN_ANY_IN_BACKGROUND'") {
          return {
            stdout: "Uid mode: ignore\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        writes4.push(cmd);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    const allowUidBlockedProfile: DeviceProfileInput = {
      name: "allow-uid-blocked",
      appops: [
        { packageName: "com.example.uidblocked", op: "RUN_ANY_IN_BACKGROUND", mode: "allow" },
      ],
    };
    const verifyUidBlocked = await verifyProfile(uidRestrictedTransport, allowUidBlockedProfile);
    expect(verifyUidBlocked.compliant).toBe(false);
    expect(verifyUidBlocked.drifts).toMatchObject([
      {
        kind: "appop_set",
        target: "com.example.uidblocked:RUN_ANY_IN_BACKGROUND",
        actual: "ignore",
        expected: "allow",
      },
    ]);
    expect(verifyUidBlocked.drifts[0]?.message).toContain("UID-level");

    await expect(
      applyProfile(uidRestrictedTransport, allowUidBlockedProfile, store4, { dryRun: true }),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });
    await expect(
      applyProfile(uidRestrictedTransport, allowUidBlockedProfile, store4, { dryRun: false }),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });
    expect(writes4).toEqual([]);
    expect(await store4.list()).toEqual([]);

    // Same for UID-only "ignore" when profile requests "deny": cannot override UID mode via package set
    const denyUidOnlyProfile: DeviceProfileInput = {
      name: "deny-uid-only",
      appops: [{ packageName: "com.example.uidonly", op: "RUN_ANY_IN_BACKGROUND", mode: "deny" }],
    };
    await expect(
      applyProfile(uidRestrictedTransport, denyUidOnlyProfile, store4, { dryRun: false }),
    ).rejects.toMatchObject({ code: "PROFILE_STEP_FAILED", retryable: false });
    expect(writes4).toEqual([]);

    // When Uid mode is "default" (falls through to package mode) and package has no override,
    // applying "ignore" succeeds and records previousMode from packageMode ("allow"), never "default" or uidMode.
    const store5 = new HistoryStore({ dataDir: createTempDir() });
    const { state: state5, transport: transport5, writeCommands: writes5 } = makeStatefulMockDevice(
      {
        appops: {
          "com.example.uiddef:RUN_ANY_IN_BACKGROUND": { uidMode: "default" },
        },
      },
    );
    const uidDefProfile: DeviceProfileInput = {
      name: "uid-default-restrict",
      appops: [
        { packageName: "com.example.uiddef", op: "RUN_ANY_IN_BACKGROUND", mode: "ignore" },
      ],
    };
    const uidDefApply = await applyProfile(transport5, uidDefProfile, store5, { dryRun: false });
    expect(writes5).toEqual([
      "'cmd' 'appops' 'set' 'com.example.uiddef' 'RUN_ANY_IN_BACKGROUND' 'ignore'",
    ]);
    expect((await store5.load(uidDefApply.historyId!)).entries).toEqual([
      {
        type: "appop_set",
        pkg: "com.example.uiddef",
        op: "RUN_ANY_IN_BACKGROUND",
        previousMode: "allow",
      },
    ]);
    expect((await verifyProfile(transport5, uidDefProfile)).compliant).toBe(true);
    await undoHistory(transport5, store5, uidDefApply.historyId!);
    expect(state5.appops.get("com.example.uiddef:RUN_ANY_IN_BACKGROUND")).toEqual({
      uidMode: "default",
      packageMode: "allow",
    });
  });
});
