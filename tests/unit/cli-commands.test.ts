import * as uiSnapshot from "../../src/core/ui/snapshot.js";
import { withGuardDumps } from "../helpers/guard-mock.js";
import { createHash } from "node:crypto";
import {
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";
import * as uiActions from "../../src/core/ui/actions.js";

import {
  MAX_ACT_ACTIONS_BYTES,
  readActionsFileUtf8,
  readStdinUtf8,
  runCli,
  type ActionsFileFsOps,
} from "../../src/cli/index.js";
import type { AdbDeviceSummary, AdbTransport } from "../../src/core/adb/transport.js";
import { HistoryStore } from "../../src/core/history/history.js";
import { resolveScrcpyServerCachePath } from "../../src/core/paths.js";
import { PalmoError } from "../../src/core/types.js";
import { encodePng, parsePngDimensions } from "../../src/core/ui/screenshot.js";
import {
  SCRCPY_SERVER_URL,
  ScrcpySessionManager,
  type FastUiSession,
} from "../../src/core/ui/scrcpy.js";

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeFixtureTransport(options: {
  devices?: readonly AdbDeviceSummary[];
  failListWith?: Error;
}): { readonly transport: AdbTransport; readonly closeSpy: ReturnType<typeof vi.fn> } {
  const closeSpy = vi.fn(async () => undefined);
  const devices = options.devices ?? [{ serial: "PIX-001", state: "device", model: "Pixel_9" }];

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => {
      if (options.failListWith !== undefined) {
        throw options.failListWith;
      }
      return devices;
    }),
    getDeviceProps: vi.fn(async (serial) => {
      if (serial === "SAM-002") {
        return {
          "ro.product.model": "SM-A556E",
          "ro.product.manufacturer": "samsung",
          "ro.product.brand": "samsung",
          "ro.build.version.release": "15",
          "ro.build.version.sdk": "35",
          "ro.miui.ui.version.name": "",
        };
      }
      return {
        "ro.product.model": "Pixel 9",
        "ro.product.manufacturer": "Google",
        "ro.product.brand": "google",
        "ro.build.version.release": "16",
        "ro.build.version.sdk": "36",
        "ro.miui.ui.version.name": "",
      };
    }),
    shell: vi.fn(async (_serial, command) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      switch (cmd) {
        case "dumpsys battery":
          return {
            stdout: "  USB powered: true\n  status: 2\n  level: 77\n  scale: 100\n  temperature: 301\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        case "wm size":
          return {
            stdout: "Physical size: 1080x2424\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        case "df -k /data":
          return {
            stdout:
              "Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-1 104857600 41943040 62914560 40% /data\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        case "dumpsys power":
          return {
            stdout:
              "  mWakefulness=Awake\nWake Locks: size=1\n  PARTIAL_WAKE_LOCK 'AudioMix' ACQ=-15s (uid=1041 pid=500)\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        case "cat /proc/meminfo":
          return {
            stdout: "MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 4194304 kB\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        default:
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
    }),
    enqueue: vi.fn(async (_serial, task) => task()),
    close: closeSpy,
  };

  return { transport, closeSpy };
}

describe("CLI commands (devices, info, diag)", () => {
  it("runs palmo devices in human and JSON modes and closes transport", async () => {
    const { transport, closeSpy } = makeFixtureTransport({
      devices: [
        { serial: "PIX-001", state: "device" },
        { serial: "OFF-999", state: "offline" },
      ],
    });

    const textRes = await runCli(["devices"], { createTransport: () => transport });
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("PIX-001");
    expect(textRes.stdout).toContain("oem=google");
    expect(textRes.stdout).toContain("OFF-999");
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const jsonRes = await runCli(["devices", "--json"], { createTransport: () => transport });
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout) as { devices: Array<{ serial: string; oem: string }> };
    expect(parsed.devices).toHaveLength(2);
    expect(parsed.devices[0]?.serial).toBe("PIX-001");
    expect(parsed.devices[0]?.oem).toBe("google");
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("runs palmo info with -d, --device, and --device= forms in text and JSON modes", async () => {
    const { transport } = makeFixtureTransport({
      devices: [
        { serial: "PIX-001", state: "device" },
        { serial: "SAM-002", state: "device" },
      ],
    });

    const resShort = await runCli(["info", "-d", "SAM-002", "--json"], {
      createTransport: () => transport,
    });
    expect(resShort.exitCode).toBe(0);
    const info = JSON.parse(resShort.stdout) as { serial: string; oem: string; battery: { level: number } };
    expect(info.serial).toBe("SAM-002");
    expect(info.oem).toBe("samsung");
    expect(info.battery.level).toBe(77);

    const resEquals = await runCli(["info", "--device=PIX-001"], {
      createTransport: () => transport,
    });
    expect(resEquals.exitCode).toBe(0);
    expect(resEquals.stdout).toContain("PIX-001");
    expect(resEquals.stdout).toContain("1080x2424");
  });

  it("runs palmo diag in text and JSON modes with clean structured metrics", async () => {
    const { transport } = makeFixtureTransport({});

    const textRes = await runCli(["diag"], { createTransport: () => transport });
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain("AudioMix");
    expect(textRes.stdout).toContain("4096/8192 MB");
    expect(textRes.stdout).toContain("/data:");

    const jsonRes = await runCli(["diag", "--json"], { createTransport: () => transport });
    expect(jsonRes.exitCode).toBe(0);
    const diag = JSON.parse(jsonRes.stdout) as {
      serial: string;
      power: { activeWakelockCount: number };
      memory: { totalMb: number };
      storage: { usedPercent: number };
    };
    expect(diag.serial).toBe("PIX-001");
    expect(diag.power.activeWakelockCount).toBe(1);
    expect(diag.memory.totalMb).toBe(8192);
    expect(diag.storage.usedPercent).toBe(40);
  });

  it("emits { error: PalmoErrorEnvelope } valid JSON on stderr when --json is set and always closes transport", async () => {
    const { transport, closeSpy } = makeFixtureTransport({
      failListWith: new PalmoError({
        code: "ADB_UNAVAILABLE",
        message: "ADB server not reachable on 127.0.0.1:5037.",
        retryable: true,
      }),
    });

    const jsonErr = await runCli(["diag", "--json"], { createTransport: () => transport });
    expect(jsonErr.exitCode).toBe(1);
    expect(jsonErr.stdout).toBe("");
    expect(JSON.parse(jsonErr.stderr)).toEqual({
      error: {
        code: "ADB_UNAVAILABLE",
        message: "ADB server not reachable on 127.0.0.1:5037.",
        retryable: true,
      },
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const textErr = await runCli(["diag"], { createTransport: () => transport });
    expect(textErr.exitCode).toBe(1);
    expect(textErr.stdout).toBe("");
    expect(textErr.stderr).toContain("Error [ADB_UNAVAILABLE]:");
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("supports filtering palmo devices with --device / -d using an injected mock transport", async () => {
    const { transport, closeSpy } = makeFixtureTransport({
      devices: [
        { serial: "PIX-001", state: "device" },
        { serial: "SAM-002", state: "device" },
      ],
    });

    const filtered = await runCli(["devices", "--device", "SAM-002", "--json"], {
      createTransport: () => transport,
    });
    expect(filtered.exitCode).toBe(0);
    expect(filtered.stderr).toBe("");
    const parsed = JSON.parse(filtered.stdout) as {
      devices: Array<{ serial: string; oem: string }>;
    };
    expect(parsed.devices).toHaveLength(1);
    expect(parsed.devices[0]?.serial).toBe("SAM-002");
    expect(parsed.devices[0]?.oem).toBe("samsung");

    const unmatched = await runCli(["devices", "-d", "MISSING", "--json"], {
      createTransport: () => transport,
    });
    expect(unmatched.exitCode).toBe(0);
    expect(JSON.parse(unmatched.stdout)).toEqual({ devices: [] });
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("returns structured JSON errors for invalid CLI options when --json is passed", async () => {
    const missingSerial = await runCli(["info", "-d", "--json"]);
    expect(missingSerial.exitCode).toBe(1);
    expect(missingSerial.stdout).toBe("");
    expect(JSON.parse(missingSerial.stderr)).toMatchObject({
      error: {
        code: "INVALID_ARGUMENTS",
        retryable: false,
      },
    });

    const duplicateDevice = await runCli([
      "info",
      "--device",
      "PIX-001",
      "-d",
      "SAM-002",
      "--json",
    ]);
    expect(duplicateDevice.exitCode).toBe(1);
    expect(JSON.parse(duplicateDevice.stderr)).toMatchObject({
      error: {
        code: "INVALID_ARGUMENTS",
        retryable: false,
      },
    });
  });

  it("reports AMBIGUOUS_DEVICE in JSON when multiple devices exist without --device", async () => {
    const { transport } = makeFixtureTransport({
      devices: [
        { serial: "DEV-1", state: "device" },
        { serial: "DEV-2", state: "device" },
      ],
    });

    const res = await runCli(["info", "--json"], { createTransport: () => transport });
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toBe("");
    expect(JSON.parse(res.stderr)).toMatchObject({
      error: {
        code: "AMBIGUOUS_DEVICE",
        retryable: false,
      },
    });
  });

  it("runs palmo apps, install, launch, stop, and open-url via CLI in text and JSON modes", async () => {
    const dataDir = createTempDataDir();
    const apkPath = path.join(dataDir, "demo.apk");
    writeFileSync(apkPath, Buffer.from("PK\x03\x04test-apk"));

    const shellSpy = vi.fn(async (_serial: string, command: string | readonly string[]) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      if (cmd === "'pm' 'list' 'packages' '-f' '-3' '--user' '0'") {
        return {
          stdout: "package:/data/app/~~a==/com.example.user/base.apk=com.example.user\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'resolve-activity'")) {
        return {
          stdout: "priority=0\ncom.example.user/.MainActivity\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'am' 'start'")) {
        return {
          stdout: "Starting: Intent { }\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });
    const installApkSpy = vi.fn(async () => ({
      stdout: "Success\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const closeSpy = vi.fn(async () => undefined);
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "PIX-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: shellSpy,
      enqueue: vi.fn(async (_serial, task) => task()),
      installApk: installApkSpy,
      close: closeSpy,
    };

    const appsRes = await runCli(["apps", "--user", "--json"], {
      createTransport: () => transport,
    });
    expect(appsRes.exitCode).toBe(0);
    expect(JSON.parse(appsRes.stdout)).toMatchObject({
      serial: "PIX-001",
      filter: "user",
      count: 1,
    });

    const appsQueryRes = await runCli(["apps", "--user", "--query", "USER", "--json"], {
      createTransport: () => transport,
    });
    expect(appsQueryRes.exitCode).toBe(0);
    expect(JSON.parse(appsQueryRes.stdout)).toMatchObject({
      serial: "PIX-001",
      filter: "user",
      query: "USER",
      count: 1,
    });

    const appsQueryMissText = await runCli(["apps", "--user", "--query=nomatch"], {
      createTransport: () => transport,
    });
    expect(appsQueryMissText.exitCode).toBe(0);
    expect(appsQueryMissText.stdout).toContain('query="nomatch"');
    expect(appsQueryMissText.stdout).toContain("No packages found");

    const badQueryCmd = await runCli(["devices", "--query", "foo", "--json"], {
      createTransport: () => transport,
    });
    expect(badQueryCmd.exitCode).toBe(1);
    expect(JSON.parse(badQueryCmd.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });

    const installRes = await runCli(["install", apkPath, "--json"], {
      createTransport: () => transport,
    });
    expect(installRes.exitCode).toBe(0);
    expect(JSON.parse(installRes.stdout)).toMatchObject({
      serial: "PIX-001",
      installed: true,
    });
    expect(installApkSpy).toHaveBeenCalledTimes(1);

    const launchRes = await runCli(["launch", "com.example.user"], {
      createTransport: () => transport,
    });
    expect(launchRes.exitCode).toBe(0);
    expect(launchRes.stdout).toContain("com.example.user/.MainActivity");

    const stopRes = await runCli(["stop", "com.example.user", "--json"], {
      createTransport: () => transport,
    });
    expect(stopRes.exitCode).toBe(0);
    expect(JSON.parse(stopRes.stdout)).toMatchObject({
      packageName: "com.example.user",
      stopped: true,
    });

    const openOk = await runCli(["open-url", "https://example.com/ok", "--json"], {
      createTransport: () => transport,
    });
    expect(openOk.exitCode).toBe(0);
    expect(JSON.parse(openOk.stdout)).toMatchObject({
      url: "https://example.com/ok",
      opened: true,
    });

    const openBlocked = await runCli(["open-url", "tel:123456", "--json"], {
      createTransport: () => transport,
    });
    expect(openBlocked.exitCode).toBe(1);
    expect(JSON.parse(openBlocked.stderr)).toMatchObject({
      error: { code: "UNSAFE_URL", retryable: false },
    });
    expect(closeSpy).toHaveBeenCalledTimes(8);
  });

  it("runs palmo uad sync and palmo debloat (dry-run default -> apply -> undo) end-to-end", async () => {
    const dataDir = createTempDataDir();
    const uadPayload = {
      "com.oem.bloat": {
        list: "Oem",
        description: "Removable OEM bloat",
        removal: "Recommended",
      },
      "com.oem.advanced": {
        list: "Oem",
        description: "Advanced OEM app",
        removal: "Advanced",
      },
      "com.samsung.android.lool": {
        list: "Oem",
        description: "Device Care misclassified",
        removal: "Recommended",
      },
    };
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(uadPayload), { status: 200 }),
    ) as unknown as typeof fetch;

    const createTransportSpy = vi.fn(() => {
      throw new Error("uad sync must not create an ADB transport");
    });

    // Missing catalog fails cleanly before touching ADB
    const missingCatalog = await runCli(["debloat", "--json"], {
      dataDir,
      createTransport: createTransportSpy,
    });
    expect(missingCatalog.exitCode).toBe(1);
    expect(JSON.parse(missingCatalog.stderr)).toMatchObject({
      error: { code: "UAD_CATALOG_MISSING", retryable: false },
    });

    // uad sync downloads via injected fetchImpl without creating transport
    const syncRes = await runCli(["uad", "sync", "--json"], {
      dataDir,
      fetchImpl,
      createTransport: createTransportSpy,
    });
    expect(syncRes.exitCode).toBe(0);
    expect(JSON.parse(syncRes.stdout)).toMatchObject({
      packageCount: 3,
      tierCounts: { Recommended: 2, Advanced: 1, Expert: 0, Unsafe: 0 },
    });
    expect(createTransportSpy).not.toHaveBeenCalled();

    const executedShellCmds: string[] = [];
    const closeSpy = vi.fn(async () => undefined);
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "SAM-002", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({
        "ro.product.manufacturer": "samsung",
        "ro.product.brand": "samsung",
        "ro.miui.ui.version.name": "",
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      shell: vi.fn(async (_serial, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        executedShellCmds.push(cmd);
        if (
          cmd === "'pm' 'list' 'packages' '-f' '-s' '--user' '0'" ||
          cmd === "'pm' 'list' 'packages' '-f' '--user' '0'"
        ) {
          return {
            stdout: [
              "package:/system/app/Bloat/Bloat.apk=com.oem.bloat",
              "package:/product/app/Adv/Adv.apk=com.oem.advanced",
              "package:/system/priv-app/Lool/Lool.apk=com.samsung.android.lool",
            ].join("\n") + "\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd === "'pm' 'list' 'packages' '-f' '-d' '--user' '0'") {
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.startsWith("'pm' 'uninstall'")) {
          return { stdout: "Success\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
      close: closeSpy,
    };

    // Default debloat = dry-run (zero write commands)
    const dryRunRes = await runCli(["debloat", "--json"], {
      dataDir,
      createTransport: () => transport,
    });
    expect(dryRunRes.exitCode).toBe(0);
    const dryRunJson = JSON.parse(dryRunRes.stdout) as {
      dryRun: boolean;
      historyId: string | null;
      planned: Array<{ packageName: string }>;
      blocked: Array<{ packageName: string; reason: string }>;
    };
    expect(dryRunJson.dryRun).toBe(true);
    expect(dryRunJson.historyId).toBeNull();
    expect(dryRunJson.planned.map((p) => p.packageName)).toEqual(["com.oem.bloat"]);
    expect(dryRunJson.blocked).toContainEqual(
      expect.objectContaining({
        packageName: "com.samsung.android.lool",
        reason: "OEM_PROTECTED",
      }),
    );
    expect(executedShellCmds.some((c) => c.includes("disable-user") || c.includes("uninstall"))).toBe(
      false,
    );

    // Apply with --include-advanced --action uninstall --pkg repeatable
    executedShellCmds.length = 0;
    const applyRes = await runCli(
      [
        "debloat",
        "--apply",
        "--include-advanced",
        "--action",
        "uninstall",
        "--pkg",
        "com.oem.bloat",
        "--pkg=com.oem.advanced",
        "--json",
      ],
      {
        dataDir,
        createTransport: () => transport,
      },
    );
    expect(applyRes.exitCode).toBe(0);
    const applyJson = JSON.parse(applyRes.stdout) as {
      dryRun: boolean;
      historyId: string;
      applied: Array<{ packageName: string }>;
    };
    expect(applyJson.dryRun).toBe(false);
    expect(applyJson.historyId).toMatch(/^debloat_/);
    expect(applyJson.applied.map((a) => a.packageName)).toEqual([
      "com.oem.bloat",
      "com.oem.advanced",
    ]);

    // Revert via palmo undo <historyId>
    executedShellCmds.length = 0;
    const undoRes = await runCli(["undo", applyJson.historyId, "--json"], {
      dataDir,
      createTransport: () => transport,
    });
    expect(undoRes.exitCode).toBe(0);
    expect(JSON.parse(undoRes.stdout)).toMatchObject({
      id: applyJson.historyId,
      revertedCount: 2,
    });
    expect(executedShellCmds).toEqual([
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.oem.advanced'",
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.oem.bloat'",
    ]);
    expect(closeSpy).toHaveBeenCalledTimes(3);
  });

  it("runs palmo debloat --action suspend (dry-run -> apply -> undo) end-to-end", async () => {
    const dataDir = createTempDataDir();
    const uadPayload = {
      "com.oem.bloat": {
        list: "Oem",
        description: "Removable OEM bloat",
        removal: "Recommended",
      },
      "com.oem.suspended": {
        list: "Oem",
        description: "Already suspended OEM bloat",
        removal: "Recommended",
      },
    };
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify(uadPayload), { status: 200 }),
    ) as unknown as typeof fetch;

    const syncRes = await runCli(["uad", "sync", "--json"], { dataDir, fetchImpl });
    expect(syncRes.exitCode).toBe(0);

    const executedShellCmds: string[] = [];
    const suspendedSet = new Set<string>(["com.oem.suspended"]);
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "XIA-009", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({
        "ro.product.manufacturer": "Xiaomi",
        "ro.product.brand": "POCO",
        "ro.miui.ui.version.name": "V816",
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      shell: vi.fn(async (_serial, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        executedShellCmds.push(cmd);
        if (cmd === "'pm' 'list' 'packages' '-f' '-s' '--user' '0'") {
          return {
            stdout: [
              "package:/system/app/Bloat/Bloat.apk=com.oem.bloat",
              "package:/system/app/Susp/Susp.apk=com.oem.suspended",
            ].join("\n") + "\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'dumpsys' 'package' ")) {
          const pkg = /'([^']+)'$/.exec(cmd)?.[1] ?? "";
          return {
            stdout: `Packages:\n  Package [${pkg}] (1):\n    User 0: installed=true suspended=${String(suspendedSet.has(pkg))}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'pm' 'suspend' '--user' '0' ")) {
          const pkg = /'([^']+)'$/.exec(cmd)?.[1] ?? "";
          suspendedSet.add(pkg);
          return {
            stdout: `Package ${pkg} new suspended state: true\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'pm' 'unsuspend' '--user' '0' ")) {
          const pkg = /'([^']+)'$/.exec(cmd)?.[1] ?? "";
          suspendedSet.delete(pkg);
          return {
            stdout: `Package ${pkg} new suspended state: false\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    const dryRes = await runCli(["debloat", "--action", "suspend", "--json"], {
      dataDir,
      createTransport: () => transport,
    });
    expect(dryRes.exitCode).toBe(0);
    expect(JSON.parse(dryRes.stdout)).toMatchObject({
      dryRun: true,
      action: "suspend",
      historyId: null,
      planned: [expect.objectContaining({ packageName: "com.oem.bloat", action: "suspend" })],
      skipped: [expect.objectContaining({ packageName: "com.oem.suspended", reason: "ALREADY_SUSPENDED" })],
    });
    expect(executedShellCmds.some((c) => c.includes("'pm' 'suspend'"))).toBe(false);

    executedShellCmds.length = 0;
    const applyRes = await runCli(["debloat", "--apply", "--action=suspend", "--json"], {
      dataDir,
      createTransport: () => transport,
    });
    expect(applyRes.exitCode).toBe(0);
    const applyJson = JSON.parse(applyRes.stdout) as {
      dryRun: boolean;
      action: string;
      historyId: string;
      applied: Array<{ packageName: string }>;
    };
    expect(applyJson.dryRun).toBe(false);
    expect(applyJson.action).toBe("suspend");
    expect(applyJson.historyId).toMatch(/^debloat_/);
    expect(applyJson.applied.map((a) => a.packageName)).toEqual(["com.oem.bloat"]);
    expect(suspendedSet.has("com.oem.bloat")).toBe(true);

    executedShellCmds.length = 0;
    const undoRes = await runCli(["undo", applyJson.historyId, "--json"], {
      dataDir,
      createTransport: () => transport,
    });
    expect(undoRes.exitCode).toBe(0);
    expect(JSON.parse(undoRes.stdout)).toMatchObject({
      id: applyJson.historyId,
      revertedCount: 1,
    });
    expect(executedShellCmds).toEqual(["'pm' 'unsuspend' '--user' '0' 'com.oem.bloat'"]);
    expect(suspendedSet.has("com.oem.bloat")).toBe(false);
  });

  it("rejects invalid argument combinations for apps, uad, and debloat commands", async () => {
    const invalidInvocations: readonly (readonly string[])[] = [
      ["apps", "--user", "--system", "--json"],
      ["apps", "--apply", "--json"],
      ["debloat", "--dry-run", "--apply", "--json"],
      ["debloat", "--action", "purge", "--json"],
      ["debloat", "--pkg", "--json"],
      ["uad", "--json"],
      ["uad", "unknown", "--json"],
      ["uad", "sync", "-d", "PIX-001", "--json"],
      ["install", "--json"],
      ["launch", "--json"],
      ["stop", "--json"],
      ["open-url", "--json"],
    ];

    for (const args of invalidInvocations) {
      const res = await runCli(args);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }
  });

  it("runs palmo undo <id> in text and JSON modes against a temp dataDir", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });
    await store.save({
      id: "op_cli_text",
      createdAt: "2026-12-18T14:00:00.000Z",
      serial: "PIX-001",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.demo", previousState: "enabled" },
      ],
    });
    await store.save({
      id: "op_cli_json",
      createdAt: "2026-12-18T14:01:00.000Z",
      serial: "SAM-002",
      source: "profile:tablet",
      entries: [
        {
          type: "setting_put",
          namespace: "global",
          key: "stay_on_while_plugged_in",
          existed: false,
          previousValue: null,
        },
      ],
    });

    const { transport, closeSpy } = makeFixtureTransport({
      devices: [
        { serial: "PIX-001", state: "device" },
        { serial: "SAM-002", state: "device" },
      ],
    });

    const textRes = await runCli(["undo", "op_cli_text", "-d", "PIX-001"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("op_cli_text");
    expect(textRes.stdout).toContain("1 reverted, 0 skipped");
    expect(closeSpy).toHaveBeenCalledTimes(1);

    const jsonRes = await runCli(["undo", "op_cli_json", "--device=SAM-002", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(jsonRes.exitCode).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout) as {
      id: string;
      serial: string;
      revertedCount: number;
    };
    expect(parsed.id).toBe("op_cli_json");
    expect(parsed.serial).toBe("SAM-002");
    expect(parsed.revertedCount).toBe(1);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects missing undo id, traversal ids, and DEVICE_MISMATCH with structured JSON errors", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });
    await store.save({
      id: "op_mismatch",
      createdAt: "2026-12-18T14:00:00.000Z",
      serial: "PIX-001",
      source: "test",
      entries: [],
    });

    const { transport, closeSpy } = makeFixtureTransport({
      devices: [{ serial: "SAM-002", state: "device" }],
    });

    const missingId = await runCli(["undo", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(missingId.exitCode).toBe(1);
    expect(JSON.parse(missingId.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });

    const traversal = await runCli(["undo", "../evil", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(traversal.exitCode).toBe(1);
    expect(JSON.parse(traversal.stderr)).toMatchObject({
      error: { code: "INVALID_HISTORY_ID", retryable: false },
    });

    const mismatch = await runCli(["undo", "op_mismatch", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(mismatch.exitCode).toBe(1);
    expect(JSON.parse(mismatch.stderr)).toMatchObject({
      error: { code: "DEVICE_MISMATCH", retryable: false },
    });
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("runs palmo apply [--dry-run], palmo verify (exit 1 drift -> exit 0 compliant), and palmo undo end-to-end", async () => {
    const dataDir = createTempDataDir();
    const profilePath = path.join(dataDir, "tablet.yaml");
    writeFileSync(
      profilePath,
      [
        "name: cli-tablet-test",
        "guardMode: open",
        "settings:",
        "  global:",
        '    stay_on_while_plugged_in: "7"',
        '    window_animation_scale: "0"',
        "  system:",
        '    screen_off_timeout: "1800000"',
        "",
      ].join("\n"),
      "utf8",
    );

    const globalSettings = new Map<string, string>([["window_animation_scale", "1.0"]]);
    const systemSettings = new Map<string, string>([["screen_off_timeout", "60000"]]);
    const writeCommands: string[] = [];
    const closeSpy = vi.fn(async () => undefined);

    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "TAB-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: closeSpy,
      shell: vi.fn(async (_serial, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd === "'settings' 'list' 'global'") {
          return {
            stdout: [...globalSettings.entries()].map(([k, v]) => `${k}=${v}`).join("\n") + "\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd === "'settings' 'list' 'system'") {
          return {
            stdout: [...systemSettings.entries()].map(([k, v]) => `${k}=${v}`).join("\n") + "\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        const getMatch = /^'settings' 'get' '(global|system)' '([^']+)'$/.exec(cmd);
        if (getMatch !== null) {
          const map = getMatch[1] === "global" ? globalSettings : systemSettings;
          const val = map.get(getMatch[2]!);
          return {
            stdout: `${val ?? "null"}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        const putMatch = /^'settings' 'put' '(global|system)' '([^']+)' '([^']*)'$/.exec(cmd);
        if (putMatch !== null) {
          writeCommands.push(cmd);
          const map = putMatch[1] === "global" ? globalSettings : systemSettings;
          map.set(putMatch[2]!, putMatch[3]!);
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        const delMatch = /^'settings' 'delete' '(global|system)' '([^']+)'$/.exec(cmd);
        if (delMatch !== null) {
          writeCommands.push(cmd);
          const map = delMatch[1] === "global" ? globalSettings : systemSettings;
          map.delete(delMatch[2]!);
          return { stdout: "Deleted 1 rows\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    // Help mentions apply and verify
    const helpRes = await runCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("apply <file.yaml>");
    expect(helpRes.stdout).toContain("verify <file.yaml>");

    // 1. Verify before apply -> exitCode 1 (drift), JSON on stdout, empty stderr
    const driftJson = await runCli(["verify", profilePath, "-d", "TAB-001", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(driftJson.exitCode).toBe(1);
    expect(driftJson.stderr).toBe("");
    expect(JSON.parse(driftJson.stdout)).toMatchObject({
      serial: "TAB-001",
      profileName: "cli-tablet-test",
      compliant: false,
      driftCount: 3,
    });

    const driftText = await runCli(["verify", profilePath], {
      createTransport: () => transport,
      dataDir,
    });
    expect(driftText.exitCode).toBe(1);
    expect(driftText.stderr).toBe("");
    expect(driftText.stdout).toContain("DRIFT (3 drifts)");

    // 2. Apply with --dry-run -> exitCode 0, zero writes, no historyId
    const dryRunRes = await runCli(["apply", profilePath, "--dry-run", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(dryRunRes.exitCode).toBe(0);
    expect(dryRunRes.stderr).toBe("");
    expect(JSON.parse(dryRunRes.stdout)).toMatchObject({
      serial: "TAB-001",
      profileName: "cli-tablet-test",
      dryRun: true,
      historyId: null,
      applied: [],
    });
    expect(writeCommands).toEqual([]);

    // 3. Apply real -> exitCode 0, applies 3 changes, returns historyId
    const applyRes = await runCli(["apply", profilePath, "--device=TAB-001", "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(applyRes.exitCode).toBe(0);
    expect(applyRes.stderr).toBe("");
    const appliedJson = JSON.parse(applyRes.stdout) as {
      dryRun: boolean;
      historyId: string;
      applied: unknown[];
    };
    expect(appliedJson.dryRun).toBe(false);
    expect(appliedJson.applied).toHaveLength(3);
    expect(appliedJson.historyId).toMatch(/^profile_/);

    // 4. Verify after apply -> exitCode 0 (compliant)
    const compliantRes = await runCli(["verify", profilePath, "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(compliantRes.exitCode).toBe(0);
    expect(compliantRes.stderr).toBe("");
    expect(JSON.parse(compliantRes.stdout)).toMatchObject({
      compliant: true,
      driftCount: 0,
      drifts: [],
    });

    // 5. Second apply (text mode) -> idempotent, zero writes, already compliant
    writeCommands.length = 0;
    const secondApply = await runCli(["apply", profilePath], {
      createTransport: () => transport,
      dataDir,
    });
    expect(secondApply.exitCode).toBe(0);
    expect(secondApply.stdout).toContain("already compliant");
    expect(writeCommands).toEqual([]);

    // 6. Undo via CLI reverts all 3 settings (deletes stay_on_while_plugged_in, restores others)
    const undoRes = await runCli(["undo", appliedJson.historyId, "--json"], {
      createTransport: () => transport,
      dataDir,
    });
    expect(undoRes.exitCode).toBe(0);
    expect(JSON.parse(undoRes.stdout)).toMatchObject({ revertedCount: 3 });
    expect(globalSettings.has("stay_on_while_plugged_in")).toBe(false);
    expect(globalSettings.get("window_animation_scale")).toBe("1.0");
    expect(systemSettings.get("screen_off_timeout")).toBe("60000");
    expect(closeSpy).toHaveBeenCalledTimes(7);
  });

  it("validates CLI errors for apply and verify without touching ADB on bad profile files", async () => {
    const dataDir = createTempDataDir();
    const invalidFile = path.join(dataDir, "invalid.yaml");
    writeFileSync(invalidFile, "name: bad\nunknownKey: 1\n", "utf8");

    const createTransportSpy = vi.fn(() => {
      throw new Error("should not create transport when profile load fails");
    });

    const missingFile = await runCli(["apply", path.join(dataDir, "missing.yaml"), "--json"], {
      createTransport: createTransportSpy,
      dataDir,
    });
    expect(missingFile.exitCode).toBe(1);
    expect(JSON.parse(missingFile.stderr)).toMatchObject({
      error: { code: "PROFILE_NOT_FOUND", retryable: false },
    });

    const badSchema = await runCli(["verify", invalidFile, "--json"], {
      createTransport: createTransportSpy,
      dataDir,
    });
    expect(badSchema.exitCode).toBe(1);
    expect(JSON.parse(badSchema.stderr)).toMatchObject({
      error: { code: "INVALID_PROFILE", retryable: false },
    });
    expect(createTransportSpy).not.toHaveBeenCalled();

    const invalidArgs: readonly (readonly string[])[] = [
      ["apply", "--json"],
      ["verify", "--json"],
      ["verify", invalidFile, "--dry-run", "--json"],
      ["apply", invalidFile, "--apply", "--json"],
      ["apps", "--dry-run", "--json"],
    ];

    for (const args of invalidArgs) {
      const res = await runCli(args);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }
  });
});

describe("CLI commands (snap, screenshot, act)", () => {
  const SAFE_ACTIVITIES = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{123 #10 type=standard A=10123:com.example.notes}
      mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
      * Hist #0: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

  const SAFE_WINDOWS = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

  const SECURE_WINDOWS = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=FLAG_SECURE}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

  const SAMPLE_UI_XML = `<hierarchy rotation="0">
    <node text="Sign in" resource-id="com.example.notes:id/login" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,200][500,320]" />
    <node text="" resource-id="com.example.notes:id/search" class="android.widget.EditText" content-desc="Search" clickable="true" enabled="true" bounds="[40,40][800,140]" />
  </hierarchy>`;

  function makePng(width = 1080, height = 2400): Uint8Array {
    const pixels = new Uint8Array(width * height * 4);
    pixels.fill(0x80);
    return encodePng(width, height, 4, pixels);
  }

  it("advertises snap, screenshot, act, and UI options in --help", async () => {
    const helpRes = await runCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("snap");
    expect(helpRes.stdout).toContain("screenshot");
    expect(helpRes.stdout).toContain("act");
    expect(helpRes.stdout).toContain("--mode <strict|open>");
    expect(helpRes.stdout).toContain("--driver <auto|adb|scrcpy>");
    expect(helpRes.stdout).toContain("--lock-ui");
    expect(helpRes.stdout).toContain("--allow-ui");
    expect(helpRes.stdout).toContain("--expected-hash");
    expect(helpRes.stdout).toContain("--then-snapshot");
    expect(helpRes.stdout).toContain("--settle-timeout-ms <ms>");
    expect(helpRes.stdout).toContain("auto-settle");
    expect(helpRes.stdout).toContain("scrollToText");
    expect(helpRes.stdout).toContain("tapAndWaitChange");
    expect(helpRes.stdout).toContain("waitSettle");
    expect(helpRes.stdout).toContain("--compact");
    expect(helpRes.stdout).toContain("--actions <json|->");
    expect(helpRes.stdout).toContain("--actions-file <path>");
    expect(helpRes.stdout).toContain("--query");
    for (const flag of ["--since-state-hash", "--delta", "--format", "--max-nodes", "--max-dimension",
      "PALMO_DEVICE", "PALMO_FORCE_STRICT", "PALMO_UI_DAEMON", "PALMO_UI_DAEMON_PATH",
      "PALMO_UI_DAEMON_SHA256", "PALMO_PERSISTENT_SHELL", "PALMO_DATA_DIR", "PALMO_ADB_PATH",
      "PALMO_SCRCPY_SERVER_PATH", "PALMO_FFMPEG_PATH"]) {
      expect(helpRes.stdout).toContain(flag);
    }
  });

  function snapshotDeps() {
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "UI-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: vi.fn(withGuardDumps(async cmd => {
        let stdout = "";
        if (cmd.includes("dumpsys activity activities")) stdout = SAFE_ACTIVITIES;
        if (cmd.includes("dumpsys window windows")) stdout = SAFE_WINDOWS;
        if (cmd.includes("'cat'")) stdout = SAMPLE_UI_XML;
        if (cmd.includes("'list' 'packages'")) stdout = "package:/data/app/notes/base.apk=com.example.notes\n";
        if (cmd.includes("resolve-activity")) stdout = "com.example.notes/.MainActivity\n";
        if (cmd.includes("'am' 'start'")) stdout = "Starting: Intent { }\n";
        return { stdout, stderr: "", exitCode: 0, truncated: false };
      })),
      shellBinary: vi.fn(async () => ({
        stdout: makePng(20, 40), stderr: "", exitCode: 0, truncated: false,
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: vi.fn(async () => undefined),
    };
    return {
      createTransport: () => transport, dataDir: createTempDataDir(), env: {},
      snapshotCache: new uiSnapshot.UiSnapshotCache(),
    };
  }

  it.each([
    ["launch", "com.example.notes", "--compact"],
    ["act", "--actions", '[{"type":"wait","ms":1}]', "--compact"],
  ])("rejects %s --compact without a snapshot in text mode", async (...args) => {
    const result = await runCli(args, snapshotDeps());
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("INVALID_ARGUMENTS");
  });

  it("keeps snap --compact textual unless JSON is requested", async () => {
    const deps = snapshotDeps();
    const text = await runCli(["snap", "--compact"], deps);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Snapshot: UI-001");
    const json = await runCli(["snap", "--compact", "--json"], deps);
    expect(JSON.parse(json.stdout).format).toBe("compact");
  });

  it("resolves launch queries and settles on the launched package with strict privacy", async () => {
    const capture = vi.spyOn(uiSnapshot, "captureSettledUiSnapshot");
    try {
      const deps = snapshotDeps();
      const query = await runCli(["launch", "--query", "notes", "--then-snapshot", "--settle-timeout-ms=0", "--json"], deps);
      expect(query.exitCode, query.stderr).toBe(0);
      expect(JSON.parse(query.stdout)).toMatchObject({
        packageName: "com.example.notes", matchedQuery: "notes",
        snapshot: { format: "compact", serial: "UI-001", elementCount: 2 },
      });
      const byPackage = await runCli(["launch", "com.example.notes", "--then-snapshot"], deps);
      expect(byPackage.exitCode, byPackage.stderr).toBe(0);
      expect(byPackage.stdout).toContain("Snapshot: UI-001");
      expect(capture.mock.calls.map(call => call[2]?.settleTimeoutMs)).toEqual([0, 5000]);
      expect(capture.mock.calls[0]?.[2]).toMatchObject({
        expectedPackage: "com.example.notes", guardOptions: { mode: "strict" },
      });
      const full = await runCli(["launch", "com.example.notes", "--then-snapshot", "--mode=open",
        "--lock-ui", "--allow-ui", "--max-nodes=1", "--format=full", "--settle-timeout-ms=0"], deps);
      expect(full.exitCode, full.stderr).toBe(0);
      expect(JSON.parse(full.stdout).snapshot.elements).toHaveLength(1);
      expect(capture.mock.calls.at(-1)?.[2]).toMatchObject({
        maxNodes: 1, guardOptions: { mode: "open", lockUiByDefault: true, allowUi: true },
      });
      for (const flag of ["--compact", "--format=compact"]) {
        const compact = await runCli(["launch", "com.example.notes", "--then-snapshot", flag, "--json",
          "--settle-timeout-ms=0"], deps);
        expect(compact.exitCode, compact.stderr).toBe(0);
        expect(JSON.parse(compact.stdout).snapshot.format).toBe("compact");
      }
    } finally {
      capture.mockRestore();
    }
  });

  it("limits snap and act trees, formats full/compact and compares cached hashes", async () => {
    const deps = snapshotDeps();
    const full = await runCli(["snap", "--max-nodes", "1", "--format=full"], deps);
    expect(full.exitCode, full.stderr).toBe(0);
    const base = JSON.parse(full.stdout);
    expect(base).toMatchObject({ elementCount: 1, elements: [{ ref: "e1" }] });
    const diff = await runCli(["snap", "--max-nodes=1", "--delta", "--since-state-hash", base.stateHash], deps);
    expect(JSON.parse(diff.stdout)).toMatchObject({ format: "delta", baseStateHash: base.stateHash });
    const act = ["act", "--actions", '[{"type":"waitSettle","timeoutMs":0}]', "--then-snapshot", "--max-nodes=1"];
    const changed = await runCli([...act, "--format", "delta", "--since-state-hash=" + base.stateHash], deps);
    expect(changed.exitCode, changed.stderr).toBe(0);
    expect(JSON.parse(changed.stdout).snapshot).toMatchObject({
      format: "delta", baseStateHash: base.stateHash, totalElements: 1,
    });
    const compact = await runCli([...act, "--format=compact"], deps);
    expect(JSON.parse(compact.stdout).snapshot).toMatchObject({ format: "compact", elementCount: 1 });
    const miss = await runCli(["snap", "--delta", "--since-state-hash", base.stateHash], snapshotDeps());
    expect(JSON.parse(miss.stdout)).toMatchObject({ format: "compact", deltaFallback: "cache_miss" });
  });

  it("limits screenshot dimensions without upscaling", async () => {
    for (const [flag, width, height] of [[["--max-dimension", "10"], 5, 10], [["--max-dimension=16384"], 20, 40]] as const) {
      const shot = await runCli(["screenshot", ...flag, "--json"], snapshotDeps());
      expect(shot.exitCode, shot.stderr).toBe(0);
      expect(JSON.parse(shot.stdout)).toMatchObject({ width, height });
    }
  });

  it("runs palmo snap, screenshot (--out and --json base64), and act (--expected-hash --then-snapshot) with strict/open/lock flags", async () => {
    const dir = createTempDataDir();
    const outPng = path.join(dir, "capture.png");
    const pngBytes = makePng();
    const inputCmds: string[] = [];
    const closeSpy = vi.fn(async () => undefined);

    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "UI-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: vi.fn(withGuardDumps(async (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_UI_XML, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'input'")) {
          inputCmds.push(cmd);
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      shellBinary: vi.fn(async () => ({
        stdout: pngBytes,
        stderr: "",
        exitCode: 0,
        truncated: false,
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: closeSpy,
    };

    // 1. snap --lock-ui blocked in strict mode; --lock-ui --allow-ui succeeds
    const lockedRes = await runCli(["snap", "--lock-ui", "--json"], {
      createTransport: () => transport,
    });
    expect(lockedRes.exitCode).toBe(1);
    expect(JSON.parse(lockedRes.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });

    const snapJsonRes = await runCli(["snap", "-d", "UI-001", "--lock-ui", "--allow-ui", "--json"], {
      createTransport: () => transport,
    });
    expect(snapJsonRes.exitCode).toBe(0);
    const snap = JSON.parse(snapJsonRes.stdout) as {
      serial: string;
      stateHash: string;
      elementCount: number;
      elements: Array<{ ref: string }>;
    };
    expect(snap.serial).toBe("UI-001");
    expect(snap.elementCount).toBe(2);
    expect(snap.elements.map((e) => e.ref)).toEqual(["e1", "e2"]);

    const snapTextRes = await runCli(["snap", "--mode", "open"], {
      createTransport: () => transport,
    });
    expect(snapTextRes.exitCode).toBe(0);
    expect(snapTextRes.stdout).toContain(`hash=${snap.stateHash}`);
    expect(snapTextRes.stdout).toContain("e1");

    const snapCompactJsonRes = await runCli(["snap", "--mode", "open", "--compact", "--json"], {
      createTransport: () => transport,
    });
    expect(snapCompactJsonRes.exitCode).toBe(0);
    const compactSnap = JSON.parse(snapCompactJsonRes.stdout) as {
      format: string;
      stateHash: string;
      elements: string[];
    };
    expect(compactSnap.format).toBe("compact");
    expect(compactSnap.stateHash).toBe(snap.stateHash);
    expect(compactSnap.elements[0]).toMatch(/^e1\s+/);

    const badCompactRes = await runCli(["devices", "--compact", "--json"], {
      createTransport: () => transport,
    });
    expect(badCompactRes.exitCode).toBe(1);
    expect(JSON.parse(badCompactRes.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });

    // 2. screenshot --out saves resized PNG without base64 in JSON; screenshot --json without --out includes resized base64
    const shotFileRes = await runCli(["screenshot", "--out", outPng, "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: {},
    });
    expect(shotFileRes.exitCode).toBe(0);
    const shotFileJson = JSON.parse(shotFileRes.stdout) as {
      outputPath: string;
      width: number;
      height: number;
      originalWidth: number;
      originalHeight: number;
      resized: boolean;
      base64?: string;
    };
    expect(shotFileJson.outputPath).toBe(path.resolve(outPng));
    expect(shotFileJson.resized).toBe(true);
    expect(shotFileJson.originalWidth).toBe(1080);
    expect(shotFileJson.originalHeight).toBe(2400);
    expect(shotFileJson.width).toBe(576);
    expect(shotFileJson.height).toBe(1280);
    expect(shotFileJson.base64).toBeUndefined();
    expect(existsSync(outPng)).toBe(true);
    expect(parsePngDimensions(new Uint8Array(readFileSync(outPng)))).toEqual({
      width: 576,
      height: 1280,
    });

    const shotMemRes = await runCli(["screenshot", "--mode=open", "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: {},
    });
    expect(shotMemRes.exitCode).toBe(0);
    const shotMemJson = JSON.parse(shotMemRes.stdout) as {
      outputPath: string | null;
      width: number;
      height: number;
      resized: boolean;
      base64: string;
    };
    expect(shotMemJson.outputPath).toBeNull();
    expect(shotMemJson.resized).toBe(true);
    expect(shotMemJson.width).toBe(576);
    expect(shotMemJson.height).toBe(1280);
    expect(
      parsePngDimensions(new Uint8Array(Buffer.from(shotMemJson.base64, "base64"))),
    ).toEqual({ width: 576, height: 1280 });

    const settled = await runCli(
      ["act", "--actions", '[{"type":"waitSettle","timeoutMs":0}]'],
      { createTransport: () => transport, dataDir: dir, env: {} },
    );
    expect(settled.exitCode).toBe(0);
    expect(settled.stdout).toMatch(/1\. \[waitSettle\] \d+ms/);

    // 3. act with matching --expected-hash and --then-snapshot succeeds
    const actionsJson = JSON.stringify([
      { type: "tap", ref: "e1" },
      { type: "type", text: "hello world" },
      { type: "key", key: "ENTER" },
    ]);
    const actRes = await runCli(
      [
        "act",
        "--actions",
        actionsJson,
        "--expected-hash",
        snap.stateHash,
        "--then-snapshot",
        "--json",
      ],
      { createTransport: () => transport, dataDir: dir, env: {} },
    );
    expect(actRes.exitCode).toBe(0);
    const actJson = JSON.parse(actRes.stdout) as {
      executedCount: number;
      steps: Array<{ type: string; command?: string }>;
      snapshot?: { stateHash: string };
    };
    expect(actJson.executedCount).toBe(3);
    expect(actJson.snapshot?.stateHash).toBe(snap.stateHash);
    expect(actJson.steps[1]?.command).toBe("'input' 'text' <redacted>");
    expect(actRes.stdout).not.toContain("hello world");
    expect(inputCmds).toEqual([
      "'input' 'tap' '300' '260'",
      "'input' 'text' 'hello%sworld'",
      "'input' 'keyevent' 'ENTER'",
    ]);

    // 4. act with stale --expected-hash fails with STALE_UI_STATE
    const staleRes = await runCli(
      ["act", `--actions=${actionsJson}`, "--expected-hash=deadbeef00000000", "--json"],
      { createTransport: () => transport, dataDir: dir, env: {} },
    );
    expect(staleRes.exitCode).toBe(1);
    expect(JSON.parse(staleRes.stderr)).toMatchObject({
      error: { code: "STALE_UI_STATE", retryable: true },
    });
    expect(closeSpy).toHaveBeenCalledTimes(9);

    const runActions = vi.spyOn(uiActions, "runUiActions");
    try {
      for (const flags of [["--settle-timeout-ms", "0"], ["--settle-timeout-ms=10000"]]) {
        const res = await runCli(
          ["act", "--actions", '[{"type":"waitSettle","timeoutMs":0}]', "--then-snapshot", ...flags],
          { createTransport: () => transport, dataDir: dir, env: {} },
        );
        expect(res.exitCode).toBe(0);
      }
      expect(runActions.mock.calls.map(call => call[2].settleTimeoutMs)).toEqual([0, 10_000]);
    } finally {
      runActions.mockRestore();
    }

    // 5. PALMO_FORCE_STRICT=1 blocks --mode open on snap, screenshot, and act while allowing strict mode
    const forceEnv = { PALMO_FORCE_STRICT: "1" };
    const forcedSnap = await runCli(["snap", "--mode", "open", "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: forceEnv,
    });
    expect(forcedSnap.exitCode).toBe(1);
    expect(JSON.parse(forcedSnap.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });
    expect(forcedSnap.stderr).toContain("FORCE_STRICT_ENFORCED");

    const forcedShot = await runCli(["screenshot", "--mode", "open", "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: forceEnv,
    });
    expect(forcedShot.exitCode).toBe(1);
    expect(JSON.parse(forcedShot.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });
    expect(forcedShot.stderr).toContain("FORCE_STRICT_ENFORCED");

    const forcedAct = await runCli(
      ["act", "--mode", "open", "--actions", '[{"type":"key","key":"HOME"}]', "--json"],
      { createTransport: () => transport, dataDir: dir, env: forceEnv },
    );
    expect(forcedAct.exitCode).toBe(1);
    expect(JSON.parse(forcedAct.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });
    expect(forcedAct.stderr).toContain("FORCE_STRICT_ENFORCED");

    const allowedStrictSnap = await runCli(["snap", "--mode", "strict", "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: forceEnv,
    });
    expect(allowedStrictSnap.exitCode).toBe(0);
  });

  it("blocks screenshot post-flight TOCTOU in CLI without creating output file and rejects invalid CLI UI flags before creating transport", async () => {
    const dir = createTempDataDir();
    const blockedPng = path.join(dir, "blocked-by-toctou.png");
    let windowCalls = 0;

    const toctouTransport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "UI-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: vi.fn(async (_serial, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd.includes("activities")) {
          return { stdout: SAFE_ACTIVITIES, stderr: "", exitCode: 0, truncated: false };
        }
        windowCalls += 1;
        return {
          stdout: windowCalls === 1 ? SAFE_WINDOWS : SECURE_WINDOWS,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }),
      shellBinary: vi.fn(async () => ({
        stdout: makePng(),
        stderr: "",
        exitCode: 0,
        truncated: false,
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
    };

    const toctouRes = await runCli(["screenshot", `--out=${blockedPng}`, "--json"], {
      createTransport: () => toctouTransport,
      dataDir: dir,
      env: {},
    });
    expect(toctouRes.exitCode).toBe(1);
    expect(JSON.parse(toctouRes.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });
    expect(existsSync(blockedPng)).toBe(false);

    const createTransportSpy = vi.fn(() => {
      throw new Error("should not touch transport on invalid UI CLI arguments");
    });

    const invalidUiArgs: readonly (readonly string[])[] = [
      ["act", "--json"],
      ["act", "--actions", "{bad-json", "--json"],
      ["act", "--actions", "[]", "--json"],
      ["act", "--actions", '[{"type":"tap"}]', "--json"],
      ["snap", "--mode", "invalid", "--json"],
      ["launch", "com.example.notes", "--query=notes", "--json"],
      ["launch", "--query=", "--json"],
      ["launch", "--query=notes", "--settle-timeout-ms=1", "--json"],
      ...["--mode=open", "--lock-ui", "--allow-ui", "--max-nodes=2", "--format=full", "--compact"].map(
        flag => ["launch", "com.example.notes", flag, "--json"],
      ),
      ["act", "--actions", '[{"type":"waitSettle"}]', "--compact", "--json"],
      ["launch", "--query=notes", "--then-snapshot", "--settle-timeout-ms=10001", "--json"],
      ["launch", "com.example.notes", "--then-snapshot", "--settle-timeout-ms=1", "--settle-timeout-ms=2", "--json"],
      ["snap", "--format=xml", "--json"],
      ["snap", "--format=delta", "--json"],
      ["snap", "--delta", "--json"],
      ["snap", "--since-state-hash=abc", "--json"],
      ["snap", "--max-nodes=4097", "--json"],
      ["snap", "--delta", "--format=full", "--since-state-hash=abc", "--json"],
      ["mcp", "--install", "cursor", "--print-config", "codex", "--json"],
      ["mcp", "--print-config", "unknown", "--json"],
      ["mcp", "--print-config", "codex", "--config-path", "unused", "--json"],
      ["snap", "--since-state-hash=", "--json"],
      ["snap", "--since-state-hash=abc", "--format=full", "--json"],
      ["snap", "--max-dimension=1", "--json"],
      ["act", "--actions", '[{"type":"waitSettle"}]', "--max-dimension=1", "--json"],
      ["act", "--actions", '[{"type":"waitSettle"}]', "--format=compact", "--json"],
      ["screenshot", "--max-nodes=2", "--json"],
      ["screenshot", "--max-dimension=16385", "--json"],
      ...["0", "1.5", "abc", "-1", "9007199254740992"].flatMap(value => [
        ["screenshot", "--max-dimension=" + value, "--json"],
        ["snap", "--max-nodes=" + value, "--json"],
      ]),
      ["snap", "--out", "a.png", "--json"],
      ["snap", "--actions", "[]", "--json"],
      ["info", "--mode", "open", "--json"],
      ["info", "--lock-ui", "--json"],
      ["screenshot", "--then-snapshot", "--json"],
      ["snap", "--settle-timeout-ms", "0", "--json"],
      ["act", "--actions", '[{"type":"wait","ms":1}]', "--settle-timeout-ms=0", "--json"],
      ...[["--delta", "--since-state-hash=abc"], ["--format=delta", "--since-state-hash=abc"],
        ["--since-state-hash=abc"]].map(flags => ["launch", "com.example.notes", "--then-snapshot", ...flags, "--json"]),
      ...["", "-1", "1.5", "10001", "abc"].map(value =>
        ["act", "--actions", '[{"type":"waitSettle"}]', "--settle-timeout-ms=" + value, "--json"]),
    ];

    for (const args of invalidUiArgs) {
      const res = await runCli(args, { createTransport: createTransportSpy });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }
    expect(createTransportSpy).not.toHaveBeenCalled();
  });

  it("supports palmo act with --actions - (stdin) and --actions-file <path>, enforcing size, symlink, and exclusivity rules", async () => {
    const dir = createTempDataDir();
    const inputCmds: string[] = [];

    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "UI-001", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: vi.fn(withGuardDumps(async (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_UI_XML, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'input'")) {
          inputCmds.push(cmd);
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: vi.fn(async () => undefined),
    };

    const sampleActions = JSON.stringify([
      { type: "tap", x: 120, y: 240 },
      { type: "key", key: "ENTER" },
    ]);

    // 1. --actions - (stdin) success
    const readStdinSpy = vi.fn(async (maxBytes: number) => {
      expect(maxBytes).toBe(64 * 1024);
      return sampleActions;
    });
    const stdinOkRes = await runCli(["act", "--actions", "-", "--json"], {
      createTransport: () => transport,
      readStdin: readStdinSpy,
      dataDir: dir,
      env: {},
    });
    expect(stdinOkRes.exitCode).toBe(0);
    expect(readStdinSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(stdinOkRes.stdout)).toMatchObject({ executedCount: 2 });
    expect(inputCmds).toEqual(["'input' 'tap' '120' '240'", "'input' 'keyevent' 'ENTER'"]);

    // 1b. --actions=- (equals form) also reads stdin
    const stdinEqRes = await runCli(["act", "--actions=-", "--json"], {
      createTransport: () => transport,
      readStdin: async () => '[{"type":"key","key":"HOME"}]',
      dataDir: dir,
      env: {},
    });
    expect(stdinEqRes.exitCode).toBe(0);
    expect(JSON.parse(stdinEqRes.stdout)).toMatchObject({ executedCount: 1 });

    // 2. --actions-file <path> and --actions-file=<path> success (regular file in os.tmpdir)
    inputCmds.length = 0;
    const actionsFile = path.join(dir, "actions.json");
    writeFileSync(actionsFile, sampleActions, "utf8");
    const fileOkRes = await runCli(["act", "--actions-file", actionsFile, "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: {},
    });
    expect(fileOkRes.exitCode).toBe(0);
    expect(JSON.parse(fileOkRes.stdout)).toMatchObject({ executedCount: 2 });
    expect(inputCmds).toEqual(["'input' 'tap' '120' '240'", "'input' 'keyevent' 'ENTER'"]);

    inputCmds.length = 0;
    const fileEqOkRes = await runCli(["act", `--actions-file=${actionsFile}`, "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: {},
    });
    expect(fileEqOkRes.exitCode).toBe(0);
    expect(JSON.parse(fileEqOkRes.stdout)).toMatchObject({ executedCount: 2 });
    expect(inputCmds).toEqual(["'input' 'tap' '120' '240'", "'input' 'keyevent' 'ENTER'"]);

    // 2b. Exact 65536-byte valid JSON succeeds in both --actions - and --actions-file
    const baseValidAction = '[{"type":"key","key":"ENTER"}]';
    const exactMaxValidJson = `[${" ".repeat(MAX_ACT_ACTIONS_BYTES - baseValidAction.length)}${baseValidAction.slice(1)}`;
    const overMaxValidJson = `[${" ".repeat(MAX_ACT_ACTIONS_BYTES + 1 - baseValidAction.length)}${baseValidAction.slice(1)}`;
    expect(Buffer.byteLength(exactMaxValidJson, "utf8")).toBe(65_536);
    expect(Buffer.byteLength(overMaxValidJson, "utf8")).toBe(65_537);

    const exactFile = path.join(dir, "exact-64k.json");
    writeFileSync(exactFile, exactMaxValidJson, "utf8");
    const exactFileRes = await runCli(["act", "--actions-file", exactFile, "--json"], {
      createTransport: () => transport,
      dataDir: dir,
      env: {},
    });
    expect(exactFileRes.exitCode).toBe(0);
    expect(JSON.parse(exactFileRes.stdout)).toMatchObject({ executedCount: 1 });

    const exactStdinStream = new PassThrough();
    exactStdinStream.end(Buffer.from(exactMaxValidJson, "utf8"));
    const exactStdinRes = await runCli(["act", "--actions", "-", "--json"], {
      createTransport: () => transport,
      readStdin: (maxBytes) => readStdinUtf8(maxBytes, exactStdinStream),
      dataDir: dir,
      env: {},
    });
    expect(exactStdinRes.exitCode).toBe(0);
    expect(JSON.parse(exactStdinRes.stdout)).toMatchObject({ executedCount: 1 });

    const createTransportSpy = vi.fn(() => {
      throw new Error("should not touch transport on invalid --actions / --actions-file input");
    });

    // Malformed JSON errors never echo payload fragments (may contain typed secrets)
    const leakRes = await runCli(["act", "--actions", "-", "--json"], {
      createTransport: createTransportSpy,
      readStdin: async () => '[{"type":"type","text":hunter2}]',
    });
    expect(leakRes.exitCode).toBe(1);
    expect(leakRes.stderr).toContain("Invalid JSON in");
    expect(leakRes.stderr).not.toContain("hunter2");

    // 3. --actions - error cases: empty, whitespace, invalid JSON, valid JSON at 65537 bytes
    for (const badPayload of ["", "   \r\n\t  ", "{not-json"]) {
      const res = await runCli(["act", "--actions", "-", "--json"], {
        createTransport: createTransportSpy,
        readStdin: async () => badPayload,
      });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }

    const overMaxInjectedRes = await runCli(["act", "--actions", "-", "--json"], {
      createTransport: createTransportSpy,
      readStdin: async () => overMaxValidJson,
    });
    expect(overMaxInjectedRes.exitCode).toBe(1);
    expect(JSON.parse(overMaxInjectedRes.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });
    expect(overMaxInjectedRes.stderr).toContain("65536-byte limit");

    const overMaxRealStream = new PassThrough();
    overMaxRealStream.end(Buffer.from(overMaxValidJson, "utf8"));
    const overMaxRealStdinRes = await runCli(["act", "--actions", "-", "--json"], {
      createTransport: createTransportSpy,
      readStdin: (maxBytes) => readStdinUtf8(maxBytes, overMaxRealStream),
    });
    expect(overMaxRealStdinRes.exitCode).toBe(1);
    expect(JSON.parse(overMaxRealStdinRes.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });
    expect(overMaxRealStdinRes.stderr).toContain("65536-byte limit");

    // 4. --actions-file error cases: missing, directory, empty, invalid UTF-8, valid JSON at 65537 bytes, non-directory parent
    const missingFile = path.join(dir, "does-not-exist.json");
    const subDir = path.join(dir, "subdir");
    mkdirSync(subDir);
    const subDirFile = path.join(subDir, "actions.json");
    writeFileSync(subDirFile, sampleActions, "utf8");
    const emptyFile = path.join(dir, "empty.json");
    writeFileSync(emptyFile, "  \n ", "utf8");
    const bigValidFile = path.join(dir, "too-large-valid.json");
    writeFileSync(bigValidFile, overMaxValidJson, "utf8");
    const invalidUtf8File = path.join(dir, "invalid-utf8.json");
    writeFileSync(
      invalidUtf8File,
      Buffer.concat([
        Buffer.from('[{"type":"type","text":"', "utf8"),
        Buffer.from([0xff]),
        Buffer.from('"}]', "utf8"),
      ]),
    );
    const nonDirParentFile = path.join(actionsFile, "child.json");

    for (const badPath of [missingFile, subDir, emptyFile, nonDirParentFile]) {
      const res = await runCli(["act", "--actions-file", badPath, "--json"], {
        createTransport: createTransportSpy,
      });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }

    const bigFileRes = await runCli(["act", "--actions-file", bigValidFile, "--json"], {
      createTransport: createTransportSpy,
    });
    expect(bigFileRes.exitCode).toBe(1);
    expect(JSON.parse(bigFileRes.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });
    expect(bigFileRes.stderr).toContain("65536-byte limit");

    const invalidUtf8FileRes = await runCli(["act", "--actions-file", invalidUtf8File, "--json"], {
      createTransport: createTransportSpy,
    });
    expect(invalidUtf8FileRes.exitCode).toBe(1);
    expect(JSON.parse(invalidUtf8FileRes.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });
    expect(invalidUtf8FileRes.stderr).toContain("Invalid UTF-8");

    // 5. --actions-file leaf symlink AND intermediate symlink/junction ancestor rejection
    const symlinkPath = path.join(dir, "actions-link.json");
    try {
      symlinkSync(actionsFile, symlinkPath, "file");
      const linkRes = await runCli(["act", `--actions-file=${symlinkPath}`, "--json"], {
        createTransport: createTransportSpy,
      });
      expect(linkRes.exitCode).toBe(1);
      expect(JSON.parse(linkRes.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
      expect(linkRes.stderr).toContain("symlink");
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
      if (code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }

    // Intermediate symlink/junction directory: <dirLink>/actions.json MUST be rejected
    const dirLinkPath = path.join(dir, "actions-dir-link");
    let createdDirLink = false;
    try {
      symlinkSync(subDir, dirLinkPath, process.platform === "win32" ? "junction" : "dir");
      createdDirLink = true;
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? String(error.code)
          : "";
      if (code !== "EPERM" && code !== "EACCES") {
        throw error;
      }
    }
    if (createdDirLink) {
      const leafLinkRes = await runCli(["act", `--actions-file=${dirLinkPath}`, "--json"], {
        createTransport: createTransportSpy,
      });
      expect(leafLinkRes.exitCode).toBe(1);
      expect(JSON.parse(leafLinkRes.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
      expect(leafLinkRes.stderr).toContain("symlink");

      const ancestorLinkRes = await runCli(
        ["act", "--actions-file", path.join(dirLinkPath, "actions.json"), "--json"],
        { createTransport: createTransportSpy },
      );
      expect(ancestorLinkRes.exitCode).toBe(1);
      expect(JSON.parse(ancestorLinkRes.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
      expect(ancestorLinkRes.stderr).toContain("symlink ancestor");
    }

    // 6. Mutual exclusion, duplicates, missing/empty values, --actions-file outside act, missing both
    const invalidCombos: readonly (readonly string[])[] = [
      ["act", "--actions", sampleActions, "--actions-file", actionsFile, "--json"],
      ["act", "--actions", "-", "--actions-file", actionsFile, "--json"],
      ["act", "--actions", sampleActions, "--actions", sampleActions, "--json"],
      ["act", "--actions-file", actionsFile, "--actions-file", actionsFile, "--json"],
      ["act", "--actions", "", "--json"],
      ["act", "--actions=", "--json"],
      ["act", "--actions-file", "", "--json"],
      ["act", "--actions-file=", "--json"],
      ["act", "--actions-file", "--json"],
      ["snap", "--actions-file", actionsFile, "--json"],
      ["devices", `--actions-file=${actionsFile}`, "--json"],
    ];
    for (const args of invalidCombos) {
      const res = await runCli(args, { createTransport: createTransportSpy });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }

    const missingBothRes = await runCli(["act", "--json"], {
      createTransport: createTransportSpy,
    });
    expect(missingBothRes.exitCode).toBe(1);
    const missingBothErr = JSON.parse(missingBothRes.stderr) as {
      error: { code: string; message: string; retryable: boolean };
    };
    expect(missingBothErr.error.code).toBe("INVALID_ARGUMENTS");
    expect(missingBothErr.error.message).toContain("--actions <json|->");
    expect(missingBothErr.error.message).toContain("--actions-file <path>");

    expect(createTransportSpy).not.toHaveBeenCalled();
  });

  it("exercises readStdinUtf8 directly for multi-chunk UTF-8, TTY, errors, premature close, invalid UTF-8, and overflow cleanup", async () => {
    // 1. Multi-chunk stream with a multi-byte UTF-8 character ("é" = 0xC3 0xA9) split across chunks
    const multiChunk = new PassThrough();
    const readPromise = readStdinUtf8(MAX_ACT_ACTIONS_BYTES, multiChunk);
    multiChunk.write(Buffer.concat([Buffer.from('[{"type":"type","text":"caf', "utf8"), Buffer.from([0xc3])]));
    multiChunk.end(Buffer.concat([Buffer.from([0xa9]), Buffer.from('"}]', "utf8")]));
    await expect(readPromise).resolves.toBe('[{"type":"type","text":"café"}]');

    // 2. TTY stream rejected immediately
    const ttyStream = Object.assign(new PassThrough(), { isTTY: true });
    await expect(readStdinUtf8(MAX_ACT_ACTIONS_BYTES, ttyStream)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });

    // 3. Stream error event rejected with INVALID_ARGUMENTS
    const errStream = new PassThrough();
    const errPromise = readStdinUtf8(MAX_ACT_ACTIONS_BYTES, errStream);
    errStream.destroy(new Error("broken pipe"));
    await expect(errPromise).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });

    // 4. Premature close without end rejects deterministically (does not hang)
    const closedStream = new PassThrough();
    const closedPromise = readStdinUtf8(MAX_ACT_ACTIONS_BYTES, closedStream);
    closedStream.destroy();
    await expect(closedPromise).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });

    // 5. Invalid UTF-8 bytes rejected (never silently replaced with U+FFFD)
    const badUtf8Stream = new PassThrough();
    badUtf8Stream.end(Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(readStdinUtf8(MAX_ACT_ACTIONS_BYTES, badUtf8Stream)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });

    // 6. Overflow cleans up listeners, pauses/destroys stream, and reports byte limit
    const overflowStream = new PassThrough();
    const pauseSpy = vi.spyOn(overflowStream, "pause");
    const destroySpy = vi.spyOn(overflowStream, "destroy");
    const overflowPromise = readStdinUtf8(16, overflowStream);
    overflowStream.write(Buffer.from("0123456789", "utf8"));
    overflowStream.write(Buffer.from("0123456789", "utf8"));
    await expect(overflowPromise).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
    expect(pauseSpy).toHaveBeenCalled();
    expect(destroySpy).toHaveBeenCalled();
    expect(overflowStream.destroyed).toBe(true);
    expect(overflowStream.listenerCount("data")).toBe(0);
    expect(overflowStream.listenerCount("end")).toBe(0);
    expect(overflowStream.listenerCount("close")).toBe(0);
    expect(overflowStream.listenerCount("error")).toBe(0);
  });

  it("hardens readActionsFileUtf8 against EACCES, O_NONBLOCK/O_NOFOLLOW flags, unverifiable/changed inodes, TOCTOU growth, and close errors", async () => {
    const dir = createTempDataDir();
    const targetPath = path.join(dir, "mock-actions.json");

    function makeBigIntStat(opts: {
      isFile?: boolean;
      isDir?: boolean;
      isSym?: boolean;
      dev?: bigint;
      ino?: bigint;
      size?: bigint;
    }): BigIntStats {
      return {
        isFile: () => opts.isFile ?? false,
        isDirectory: () => opts.isDir ?? false,
        isSymbolicLink: () => opts.isSym ?? false,
        dev: opts.dev ?? 100n,
        ino: opts.ino ?? 200n,
        size: opts.size ?? 16n,
      } as unknown as BigIntStats;
    }

    const baseLstat = async (p: string): Promise<BigIntStats> =>
      path.resolve(p) === path.resolve(targetPath)
        ? makeBigIntStat({ isFile: true, dev: 10n, ino: 999n, size: 16n })
        : makeBigIntStat({ isDir: true, dev: 10n, ino: 500n });

    // 1. Verifies open() flags include O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0) and rejects EACCES
    const expectedFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
    const openEaccesSpy = vi.fn(async () => {
      const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    });
    const eaccesOps: ActionsFileFsOps = {
      lstat: baseLstat,
      readlink: async () => "",
      open: openEaccesSpy,
    };
    await expect(readActionsFileUtf8(targetPath, 64, eaccesOps)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
    expect(openEaccesSpy).toHaveBeenCalledWith(path.resolve(targetPath), expectedFlags);

    // 2. Rejects unverifiable inode (ino === 0n)
    const zeroInoOps: ActionsFileFsOps = {
      lstat: async (p) =>
        path.resolve(p) === path.resolve(targetPath)
          ? makeBigIntStat({ isFile: true, dev: 10n, ino: 0n, size: 16n })
          : makeBigIntStat({ isDir: true, dev: 10n, ino: 500n }),
      readlink: async () => "",
      open: vi.fn(),
    };
    await expect(readActionsFileUtf8(targetPath, 64, zeroInoOps)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });

    // 3. Rejects inode mismatch between lstat and fh.stat (TOCTOU swap) and closes handle
    const swapCloseSpy = vi.fn(async () => undefined);
    const swapOps: ActionsFileFsOps = {
      lstat: baseLstat,
      readlink: async () => "",
      open: async () => ({
        stat: async () => makeBigIntStat({ isFile: true, dev: 10n, ino: 1000n, size: 16n }),
        read: vi.fn(),
        close: swapCloseSpy,
      }) as unknown as Awaited<ReturnType<ActionsFileFsOps["open"]>>,
    };
    await expect(readActionsFileUtf8(targetPath, 64, swapOps)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
    expect(swapCloseSpy).toHaveBeenCalledTimes(1);

    // 4. Rejects TOCTOU file growth past maxBytes during bounded read
    let readCalls = 0;
    const growthCloseSpy = vi.fn(async () => undefined);
    const growthOps: ActionsFileFsOps = {
      lstat: baseLstat,
      readlink: async () => "",
      open: async () => ({
        stat: async () => makeBigIntStat({ isFile: true, dev: 10n, ino: 999n, size: 16n }),
        read: async (buf: Buffer, offset: number, length: number) => {
          readCalls += 1;
          if (readCalls > 1) {
            return { bytesRead: 0, buffer: buf };
          }
          const payload = Buffer.alloc(length, 0x20);
          payload.copy(buf, offset);
          return { bytesRead: length, buffer: buf };
        },
        close: growthCloseSpy,
      }) as unknown as Awaited<ReturnType<ActionsFileFsOps["open"]>>,
    };
    await expect(readActionsFileUtf8(targetPath, 32, growthOps)).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
    expect(growthCloseSpy).toHaveBeenCalledTimes(1);

    // 5. Does not swallow isolated handle.close() error, and preserves primary error when both fail
    let closeOnlyReads = 0;
    const closeFailOps: ActionsFileFsOps = {
      lstat: baseLstat,
      readlink: async () => "",
      open: async () => ({
        stat: async () => makeBigIntStat({ isFile: true, dev: 10n, ino: 999n, size: 2n }),
        read: async (buf: Buffer, offset: number) => {
          closeOnlyReads += 1;
          if (closeOnlyReads > 1) {
            return { bytesRead: 0, buffer: buf };
          }
          const bytes = Buffer.from("[]", "utf8");
          bytes.copy(buf, offset);
          return { bytesRead: bytes.length, buffer: buf };
        },
        close: async () => {
          throw new Error("EIO on close");
        },
      }) as unknown as Awaited<ReturnType<ActionsFileFsOps["open"]>>,
    };
    await expect(readActionsFileUtf8(targetPath, 64, closeFailOps)).rejects.toThrow(/EIO on close/);

    const primaryAndCloseFailOps: ActionsFileFsOps = {
      lstat: baseLstat,
      readlink: async () => "",
      open: async () => ({
        stat: async () => makeBigIntStat({ isFile: true, dev: 10n, ino: 999n, size: 2n }),
        read: async () => {
          throw new Error("primary EBADF");
        },
        close: async () => {
          throw new Error("secondary close error");
        },
      }) as unknown as Awaited<ReturnType<ActionsFileFsOps["open"]>>,
    };
    await expect(readActionsFileUtf8(targetPath, 64, primaryAndCloseFailOps)).rejects.toThrow(
      /primary EBADF/,
    );
  });
});

describe("CLI mcp subcommand", () => {
  it("delegates palmo mcp to runMcpServer with injected deps and keeps stdout/stderr silent", async () => {
    const dir = createTempDataDir();
    const { transport } = makeFixtureTransport({});
    const createTransport = vi.fn(() => transport);
    const fetchImpl = vi.fn<typeof fetch>();
    const env: NodeJS.ProcessEnv = { PALMO_DATA_DIR: dir };
    const runMcpServer = vi.fn(async () => undefined);
    const createUiDaemonManager = vi.fn();
    const snapshotCache = new uiSnapshot.UiSnapshotCache();

    const res = await runCli(["mcp"], {
      createTransport,
      createUiDaemonManager, snapshotCache,
      dataDir: dir,
      env,
      fetchImpl,
      runMcpServer,
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(runMcpServer).toHaveBeenCalledTimes(1);
    expect(runMcpServer).toHaveBeenCalledWith({
      createTransport,
      createUiDaemonManager, snapshotCache,
      dataDir: dir,
      env,
      fetchImpl,
    });
  });

  it("rejects incompatible flags on palmo mcp and surfaces runner failures on stderr", async () => {
    const runMcpServer = vi.fn(async () => undefined);

    const withDevice = await runCli(["mcp", "--device", "PIX-001"], { runMcpServer });
    expect(withDevice.exitCode).toBe(1);
    expect(withDevice.stdout).toBe("");
    expect(withDevice.stderr).toContain("INVALID_ARGUMENTS");

    const withJson = await runCli(["mcp", "--json"], { runMcpServer });
    expect(withJson.exitCode).toBe(1);
    expect(withJson.stdout).toBe("");
    expect(JSON.parse(withJson.stderr)).toMatchObject({
      error: { code: "INVALID_ARGUMENTS", retryable: false },
    });

    const withExtraArg = await runCli(["mcp", "extra"], { runMcpServer });
    expect(withExtraArg.exitCode).toBe(1);
    expect(withExtraArg.stdout).toBe("");
    expect(withExtraArg.stderr).toContain("INVALID_ARGUMENTS");

    expect(runMcpServer).not.toHaveBeenCalled();

    const failingRunner = vi.fn(async () => {
      throw new PalmoError({
        code: "MCP_START_FAILED",
        message: "Failed to start stdio transport.",
        retryable: false,
      });
    });

    const failed = await runCli(["mcp"], { runMcpServer: failingRunner });
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toBe("");
    expect(failed.stderr).toContain("MCP_START_FAILED");

    const help = await runCli(["mcp", "--help"], { runMcpServer });
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("mcp");
    expect(help.stdout).toContain("stdio-only MCP server");
  });
});

describe("CLI --driver flag for act and screenshot (scrcpy fast-path & cleanup)", () => {
  it("routes act and screenshot through scrcpy when --driver scrcpy is set and always closes scrcpyManager", async () => {
    const pngBytes = encodePng(32, 16, 4, new Uint8Array(32 * 16 * 4).fill(0x77));
    const tapSpy = vi.fn(async () => undefined);
    const frameSpy = vi.fn(async () => pngBytes);
    const sessionCloseSpy = vi.fn(async () => undefined);
    const transportCloseSpy = vi.fn(async () => undefined);

    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "FAST-CLI", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      shell: vi.fn(withGuardDumps(async (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return {
            stdout:
              "ACTIVITY MANAGER ACTIVITIES\n  mResumedActivity: ActivityRecord{a u0 com.example.app/.Main t1}\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return {
            stdout:
              "WINDOW MANAGER WINDOWS\n  Window #0 Window{1 u0 com.example.app/com.example.app.Main}:\n    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true\n    mAttrs={(0,0)(fillxfill) fl=0x1}\n  mCurrentFocus=Window{1 u0 com.example.app/com.example.app.Main}\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: transportCloseSpy,
    };

    const makeManager = () =>
      new ScrcpySessionManager({
        dataDir: createTempDataDir(),
        env: {},
        sessionFactory: async (opts) =>
          ({
            serial: opts.serial,
            isOpen: true,
            tap: tapSpy,
            swipe: async () => undefined,
            type: async () => undefined,
            key: async () => undefined,
            captureFramePng: frameSpy,
            close: sessionCloseSpy,
          }) satisfies FastUiSession,
      });

    const actRes = await runCli(
      ["act", "--driver", "scrcpy", "--actions", '[{"type":"tap","x":10,"y":20}]', "--json"],
      {
        createTransport: () => transport,
        createScrcpyManager: makeManager,
      },
    );
    expect(actRes.exitCode).toBe(0);
    expect(JSON.parse(actRes.stdout)).toMatchObject({
      serial: "FAST-CLI",
      driver: "scrcpy",
      executedCount: 1,
    });
    expect(tapSpy).toHaveBeenCalledWith(10, 20);
    expect(sessionCloseSpy).toHaveBeenCalledTimes(1);
    expect(transportCloseSpy).toHaveBeenCalledTimes(1);

    const shotRes = await runCli(["screenshot", "--driver=scrcpy", "--json"], {
      createTransport: () => transport,
      createScrcpyManager: makeManager,
    });
    expect(shotRes.exitCode).toBe(0);
    expect(JSON.parse(shotRes.stdout)).toMatchObject({
      serial: "FAST-CLI",
      driver: "scrcpy",
      width: 32,
      height: 16,
    });
    expect(frameSpy).toHaveBeenCalledTimes(1);
    expect(sessionCloseSpy).toHaveBeenCalledTimes(2);
    expect(transportCloseSpy).toHaveBeenCalledTimes(2);

    // Explicit --driver scrcpy fails with SCRCPY_UNAVAILABLE when unconfigured
    const emptyDataDir = createTempDataDir();
    const missingServerRes = await runCli(
      ["act", "--driver", "scrcpy", "--actions", '[{"type":"tap","x":1,"y":2}]', "--json"],
      {
        createTransport: () => transport,
        dataDir: emptyDataDir,
        env: {},
      },
    );
    expect(missingServerRes.exitCode).toBe(1);
    expect(JSON.parse(missingServerRes.stderr)).toMatchObject({
      error: { code: "SCRCPY_UNAVAILABLE", retryable: false },
    });
  });

  it("rejects invalid or misplaced --driver options before creating transport or scrcpyManager", async () => {
    const createTransport = vi.fn(() => {
      throw new Error("should not create transport");
    });
    const createScrcpyManager = vi.fn(() => {
      throw new Error("should not create scrcpyManager");
    });

    const badInvocations: readonly (readonly string[])[] = [
      ["act", "--driver", "bogus", "--actions", '[{"type":"tap","x":1,"y":2}]', "--json"],
      ["act", "--driver=adb", "--driver=scrcpy", "--actions", '[{"type":"tap","x":1,"y":2}]', "--json"],
      ["snap", "--driver", "scrcpy", "--json"],
      ["devices", "--driver", "auto", "--json"],
      ["mcp", "--driver", "scrcpy"],
    ];

    for (const args of badInvocations) {
      const res = await runCli(args, { createTransport, createScrcpyManager });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("INVALID_ARGUMENTS");
    }

    expect(createTransport).not.toHaveBeenCalled();
    expect(createScrcpyManager).not.toHaveBeenCalled();
  });
});

describe("CLI scrcpy sync command", () => {
  it("advertises scrcpy sync and --force in --help", async () => {
    const helpRes = await runCli(["--help"]);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("scrcpy sync");
    expect(helpRes.stdout).toContain("--force");
  });

  it("downloads verified scrcpy-server via palmo scrcpy sync --json, skips on repeat, supports --force, and rejects checksum mismatch", async () => {
    const dataDir = createTempDataDir();
    const payload = Buffer.from("mock-scrcpy-server-v3.3.4-cli-binary");
    const expectedSha256 = createHash("sha256").update(payload).digest("hex");
    const createTransport = vi.fn(() => {
      throw new Error("scrcpy sync must not touch ADB transport");
    });

    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      expect(String(url)).toBe(SCRCPY_SERVER_URL);
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.byteLength) },
      });
    });

    // 1. First sync via --json downloads and writes to <dataDir>/bin/scrcpy-server-v3.3.4
    const first = await runCli(["scrcpy", "sync", "--json"], {
      dataDir,
      env: {},
      fetchImpl,
      scrcpyExpectedSha256: expectedSha256,
      createTransport,
    });
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    const firstJson = JSON.parse(first.stdout) as {
      path: string;
      url: string;
      version: string;
      sha256: string;
      sizeBytes: number;
      alreadyUpToDate: boolean;
    };
    const expectedPath = resolveScrcpyServerCachePath(dataDir);
    expect(firstJson).toMatchObject({
      path: expectedPath,
      url: SCRCPY_SERVER_URL,
      version: "3.3.4",
      sha256: expectedSha256,
      sizeBytes: payload.byteLength,
      alreadyUpToDate: false,
    });
    expect(existsSync(expectedPath)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 2. Second sync (human text) is idempotent and does not call fetch
    const second = await runCli(["scrcpy", "sync"], {
      dataDir,
      env: {},
      fetchImpl,
      scrcpyExpectedSha256: expectedSha256,
      createTransport,
    });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("already up to date");
    expect(second.stdout).toContain(expectedPath);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // 3. --force re-downloads
    const forced = await runCli(["scrcpy", "sync", "--force", "--json"], {
      dataDir,
      env: {},
      fetchImpl,
      scrcpyExpectedSha256: expectedSha256,
      createTransport,
    });
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({
      alreadyUpToDate: false,
      sha256: expectedSha256,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // 4. Without test checksum override, default pinned official SHA-256 rejects mock bytes and writes nothing
    const cleanDir = createTempDataDir();
    const mismatched = await runCli(["scrcpy", "sync", "--json"], {
      dataDir: cleanDir,
      env: {},
      fetchImpl,
      createTransport,
    });
    expect(mismatched.exitCode).toBe(1);
    expect(JSON.parse(mismatched.stderr)).toMatchObject({
      error: { code: "SCRCPY_CHECKSUM_MISMATCH", retryable: false },
    });
    expect(existsSync(resolveScrcpyServerCachePath(cleanDir))).toBe(false);
    expect(createTransport).not.toHaveBeenCalled();
  });

  it("rejects invalid palmo scrcpy invocations before touching fetch or transport", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error("should not call fetch");
    });
    const createTransport = vi.fn(() => {
      throw new Error("should not create transport");
    });

    const badArgs: readonly (readonly string[])[] = [
      ["scrcpy", "--json"],
      ["scrcpy", "status", "--json"],
      ["scrcpy", "sync", "--device", "PIX-001", "--json"],
      ["scrcpy", "sync", "extra", "--json"],
      ["devices", "--force", "--json"],
      ["uad", "sync", "--force", "--json"],
    ];

    for (const args of badArgs) {
      const res = await runCli(args, { fetchImpl, createTransport });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }

    const helpRes = await runCli(["scrcpy", "sync", "--help"], {
      fetchImpl,
      createTransport,
    });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("scrcpy sync");

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(createTransport).not.toHaveBeenCalled();
  });
});

describe("CLI storage subcommands", () => {
  it("runs storage analyze, list, trash, and move (dry-run default + --apply + --device + PALMO_FORCE_STRICT)", async () => {
    const dataDir = createTempDataDir();
    const fsNodes = new Map<string, "dir" | "file">([
      ["/sdcard", "dir"],
      ["/sdcard/Download", "dir"],
      ["/sdcard/Download/old.apk", "file"],
      ["/sdcard/Documents", "dir"],
    ]);

    const shellCommands: string[] = [];
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "PIX-STO", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
      shell: vi.fn(async (_serial, command) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        shellCommands.push(cmd);
        if (cmd.includes("mv -n -T ")) {
          const mvMatch = /mv -n -T '([^']+)' '([^']+)'/.exec(cmd);
          const src = mvMatch?.[1] ?? "";
          const dst = mvMatch?.[2] ?? "";
          const srcKind = fsNodes.get(src);
          if (srcKind === undefined) {
            return { stdout: "PALMO_ERR_MISSING_SRC\n", stderr: "", exitCode: 3, truncated: false };
          }
          if (fsNodes.has(dst)) {
            return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
          }
          fsNodes.delete(src);
          fsNodes.set(dst, srcKind);
          return { stdout: "PALMO_MOVED\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.startsWith("if ")) {
          const m = /\[ -d '([^']+)' \]/.exec(cmd);
          const p = m?.[1] ?? "";
          const kind = fsNodes.get(p);
          return { stdout: `${kind ?? "missing"}\n`, stderr: "", exitCode: 0, truncated: false };
        }
        if (
          cmd ===
          "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '!' '-name' 'Android' '-exec' 'du' '-k' '-s' '--' '{}' '+'"
        ) {
          return {
            stdout: "20480\t/sdcard/Download\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (
          cmd ===
          "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'"
        ) {
          return {
            stdout: "20480\t/sdcard/Download\n5120\t/sdcard/Android\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd === "'dumpsys' 'diskstats'") {
          return {
            stdout: "App Size: 104857600\nDownloads Size: 20971520\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'content' 'query'") && cmd.includes("'_size:_data'")) {
          return {
            stdout: "Row: 0 _size=20971520, _data=/storage/emulated/0/Download/old.apk\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'content' 'query'") && cmd.includes("'-F' '_size='")) {
          return {
            stdout: "0 0\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'du' '-k' '-s'")) {
          return { stdout: "0\t/sdcard/.palmo-trash\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'-maxdepth'") && cmd.includes("'-exec' 'stat'")) {
          return {
            stdout: "regular file|20971520|1734500000|/sdcard/Download/old.apk\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'find'")) {
          return {
            stdout: "20971520 /sdcard/Download/old.apk\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.startsWith("'mkdir' '-p' ")) {
          const p = cmd.slice("'mkdir' '-p' '".length, -1);
          fsNodes.set(p, "dir");
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.startsWith("'rmdir' ")) {
          const p = cmd.slice("'rmdir' '".length, -1);
          fsNodes.delete(p);
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
    };

    const analyzeRes = await runCli(
      ["storage", "analyze", "-d", "PIX-STO", "--path", "/sdcard", "--limit", "5", "--min-size-mb", "10", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(analyzeRes.exitCode).toBe(0);
    expect(shellCommands).toContain(
      "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '!' '-name' 'Android' '-exec' 'du' '-k' '-s' '--' '{}' '+'",
    );
    expect(shellCommands.some((c) => c.includes("'-d' '1'"))).toBe(false);
    expect(JSON.parse(analyzeRes.stdout)).toMatchObject({
      serial: "PIX-STO",
      path: "/sdcard",
      excludedPaths: ["/sdcard/Android/data", "/sdcard/Android/obb"],
      storageSummary: {
        appSizeMb: 100,
        downloadsSizeMb: 20,
      },
      topDirectories: [{ path: "/sdcard/Download", sizeMb: 20 }],
      largestFiles: [{ path: "/sdcard/Download/old.apk", sizeMb: 20 }],
    });

    // Human-readable text output includes Excluded and Diskstats summary
    const analyzeTextRes = await runCli(
      ["storage", "analyze", "-d", "PIX-STO", "--path", "/sdcard"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(analyzeTextRes.exitCode).toBe(0);
    expect(analyzeTextRes.stdout).toContain("Excluded:  /sdcard/Android/data, /sdcard/Android/obb");
    expect(analyzeTextRes.stdout).toContain("Diskstats: apps=100 MB, downloads=20 MB");

    // --include-android runs full directory scan with excludedPaths: []
    const analyzeAndroidRes = await runCli(
      ["storage", "analyze", "-d", "PIX-STO", "--path", "/sdcard", "--include-android", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(analyzeAndroidRes.exitCode).toBe(0);
    expect(shellCommands).toContain(
      "'find' '-H' '/sdcard' '-mindepth' '1' '-maxdepth' '1' '-type' 'd' '-exec' 'du' '-k' '-s' '--' '{}' '+'",
    );
    expect(JSON.parse(analyzeAndroidRes.stdout)).toMatchObject({
      serial: "PIX-STO",
      path: "/sdcard",
      excludedPaths: [],
      topDirectories: [
        { path: "/sdcard/Download", sizeMb: 20 },
        { path: "/sdcard/Android", sizeMb: 5 },
      ],
    });

    const listRes = await runCli(
      ["storage", "list", "--device", "PIX-STO", "--path=/sdcard/Download", "--limit=10", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(listRes.exitCode).toBe(0);
    expect(JSON.parse(listRes.stdout)).toMatchObject({
      serial: "PIX-STO",
      path: "/sdcard/Download",
      count: 1,
      entries: [{ name: "old.apk", kind: "file", sizeBytes: 20971520 }],
    });

    // Trash defaults to dry-run
    const trashDry = await runCli(
      ["storage", "trash", "/sdcard/Download/old.apk", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(trashDry.exitCode).toBe(0);
    expect(JSON.parse(trashDry.stdout)).toMatchObject({
      dryRun: true,
      historyId: null,
      moved: [],
    });

    // Move --apply + undo
    const moveApply = await runCli(
      ["storage", "move", "/sdcard/Download/old.apk", "/sdcard/Documents/old.apk", "--apply", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(moveApply.exitCode).toBe(0);
    const moveJson = JSON.parse(moveApply.stdout) as { dryRun: boolean; moved: boolean; historyId: string };
    expect(moveJson.dryRun).toBe(false);
    expect(moveJson.moved).toBe(true);
    expect(moveJson.historyId).toMatch(/^storage_move_/);

    const undoMove = await runCli(["undo", moveJson.historyId, "--json"], {
      createTransport: () => transport,
      dataDir,
      env: {},
    });
    expect(undoMove.exitCode).toBe(0);
    expect(fsNodes.has("/sdcard/Download/old.apk")).toBe(true);

    // Trash --apply
    const trashApply = await runCli(
      ["storage", "trash", "/sdcard/Download/old.apk", "--apply", "--json"],
      { createTransport: () => transport, dataDir, env: {} },
    );
    expect(trashApply.exitCode).toBe(0);
    const trashJson = JSON.parse(trashApply.stdout) as { dryRun: boolean; historyId: string };
    expect(trashJson.dryRun).toBe(false);
    expect(trashJson.historyId).toMatch(/^storage_trash_/);

    // PALMO_FORCE_STRICT blocks --mode open on storage trash/move
    const forceBlocked = await runCli(
      ["storage", "trash", "/sdcard/DCIM/Camera/a.jpg", "--mode", "open", "--json"],
      { createTransport: () => transport, dataDir, env: { PALMO_FORCE_STRICT: "1" } },
    );
    expect(forceBlocked.exitCode).toBe(1);
    expect(JSON.parse(forceBlocked.stderr)).toMatchObject({
      error: { code: "POLICY_BLOCKED", retryable: false },
    });
  });

  it("rejects invalid storage CLI arguments before creating transport and documents storage in --help", async () => {
    const createTransport = vi.fn(() => {
      throw new Error("should not create transport");
    });

    const invalidArgs: readonly (readonly string[])[] = [
      ["storage", "--json"],
      ["storage", "delete", "/sdcard/a", "--json"],
      ["storage", "analyze", "/sdcard/Download", "--json"],
      ["storage", "list", "/sdcard/Download", "--json"],
      ["storage", "list", "--min-size-mb", "5", "--json"],
      ["storage", "list", "--include-android", "--json"],
      ["storage", "trash", "/sdcard/a", "--include-android", "--json"],
      ["storage", "move", "/sdcard/a", "/sdcard/b", "--include-android", "--json"],
      ["storage", "analyze", "--apply", "--json"],
      ["storage", "analyze", "--mode", "open", "--json"],
      ["storage", "trash", "--json"],
      ["storage", "trash", "/sdcard/a", "--dry-run", "--apply", "--json"],
      ["storage", "trash", "/sdcard/a", "--path", "/sdcard", "--json"],
      ["storage", "move", "/sdcard/a", "--json"],
      ["storage", "move", "/sdcard/a", "/sdcard/b", "/sdcard/c", "--json"],
      ["storage", "list", "--limit", "0", "--json"],
      ["storage", "list", "--limit", "201", "--json"],
      ["storage", "analyze", "--min-size-mb=-1", "--json"],
      ["devices", "--path", "/sdcard", "--json"],
      ["devices", "--include-android", "--json"],
    ];

    for (const args of invalidArgs) {
      const res = await runCli(args, { createTransport });
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stderr)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    }

    const helpRes = await runCli(["--help"], { createTransport });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain("storage <subcommand>");
    expect(helpRes.stdout).toContain("--include-android");
    expect(helpRes.stdout).toContain("10 tools");
    expect(helpRes.stdout).toContain("PALMO_DEVICE");

    expect(createTransport).not.toHaveBeenCalled();
  });

  it("supports PALMO_DEVICE precedence, enriched AMBIGUOUS_DEVICE, and safe undo in CLI", async () => {
    const dataDir = createTempDataDir();
    const { transport } = makeFixtureTransport({
      devices: [
        { serial: "DEV-1", state: "device", model: "Pixel_9" },
        { serial: "DEV-2", state: "device" },
      ],
    });

    // AMBIGUOUS_DEVICE includes model when present and omits it when absent
    const ambRes = await runCli(["info", "--json"], {
      createTransport: () => transport,
      env: { PALMO_DEVICE: "   " },
    });
    expect(ambRes.exitCode).toBe(1);
    expect(JSON.parse(ambRes.stderr)).toMatchObject({
      error: {
        code: "AMBIGUOUS_DEVICE",
        retryable: false,
        message:
          "Multiple Android devices connected: DEV-1 (device, model=Pixel_9), DEV-2 (device). Specify one via device (MCP), --device <serial> (CLI), or PALMO_DEVICE.",
      },
    });

    // palmo devices ignores PALMO_DEVICE and lists all connected devices
    const devicesRes = await runCli(["devices", "--json"], {
      createTransport: () => transport,
      env: { PALMO_DEVICE: "DEV-2" },
    });
    expect(devicesRes.exitCode).toBe(0);
    const devicesJson = JSON.parse(devicesRes.stdout) as {
      devices: Array<{ serial: string }>;
    };
    expect(devicesJson.devices.map((d) => d.serial)).toEqual(["DEV-1", "DEV-2"]);

    // PALMO_DEVICE selects target device when --device is omitted
    const infoEnvRes = await runCli(["info", "--json"], {
      createTransport: () => transport,
      env: { PALMO_DEVICE: "  DEV-2  " },
    });
    expect(infoEnvRes.exitCode).toBe(0);
    expect(JSON.parse(infoEnvRes.stdout)).toMatchObject({ serial: "DEV-2" });

    // Explicit --device overrides PALMO_DEVICE
    const infoOverrideRes = await runCli(["info", "--device", "DEV-1", "--json"], {
      createTransport: () => transport,
      env: { PALMO_DEVICE: "DEV-2" },
    });
    expect(infoOverrideRes.exitCode).toBe(0);
    expect(JSON.parse(infoOverrideRes.stdout)).toMatchObject({ serial: "DEV-1" });

    // undo respects PALMO_DEVICE and blocks DEVICE_MISMATCH
    const store = new HistoryStore({ dataDir });
    await store.save({
      id: "cli_env_undo",
      createdAt: "2026-12-20T12:00:00.000Z",
      serial: "DEV-1",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.app", previousState: "enabled" },
      ],
    });

    const undoMismatch = await runCli(["undo", "cli_env_undo", "--json"], {
      createTransport: () => transport,
      dataDir,
      env: { PALMO_DEVICE: "DEV-2" },
    });
    expect(undoMismatch.exitCode).toBe(1);
    expect(JSON.parse(undoMismatch.stderr)).toMatchObject({
      error: { code: "DEVICE_MISMATCH", retryable: false },
    });

    const undoMatch = await runCli(["undo", "cli_env_undo", "--json"], {
      createTransport: () => transport,
      dataDir,
      env: { PALMO_DEVICE: "DEV-1" },
    });
    expect(undoMatch.exitCode).toBe(0);
    expect(JSON.parse(undoMatch.stdout)).toMatchObject({
      id: "cli_env_undo",
      serial: "DEV-1",
      revertedCount: 1,
    });
  });
});

describe("local setup commands", () => {
  it("reports doctor checks in text and JSON and exits 1 when blocked", async () => {
    const deps = { dataDir: createTempDataDir(), env: {}, createTransport: () => makeFixtureTransport({}).transport };
    expect((await runCli(["doctor"], deps)).stdout).toContain("Palmo: degraded");
    const result = await runCli(["doctor", "--json"], deps);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ verdict: "degraded" });
    const transport = makeFixtureTransport({}).transport;
    vi.spyOn(transport, "listDevices").mockResolvedValue([]);
    const blocked = await runCli(["doctor", "--json"], { ...deps, createTransport: () => transport });
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ verdict: "blocked" });
  });

  it("prints or installs without starting stdio or ADB", async () => {
    const deps = { runMcpServer: vi.fn(), createTransport: vi.fn() };
    const file = path.join(createTempDataDir(), "config.toml");
    const snippet = await runCli(["mcp", "--print-config", "codex"], deps);
    expect(snippet.stdout).toContain("[mcp_servers.palmo]");
    const result = await runCli(["mcp", "--install=codex", "--config-path", file, "--json"], deps);
    expect(JSON.parse(result.stdout)).toMatchObject({ changed: true, path: file });
    expect(readFileSync(file, "utf8")).toBe(snippet.stdout);
    expect(deps.runMcpServer).not.toHaveBeenCalled();
    expect(deps.createTransport).not.toHaveBeenCalled();
  });
});
