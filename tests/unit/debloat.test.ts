import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  AdbDeviceSummary,
  AdbTransport,
  ShellExecResult,
} from "../../src/core/adb/transport.js";
import { runDebloat } from "../../src/core/apps/debloat.js";
import type { UadCatalog } from "../../src/core/apps/uad.js";
import { resolveAppPackageByQuery } from "../../src/core/apps/apps.js";
import { HistoryStore, undoHistory } from "../../src/core/history/history.js";
import { PalmoError } from "../../src/core/types.js";

const tempDirs: string[] = [];

function createTempDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-debloat-test-"));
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

const SAMPLE_CATALOG: UadCatalog = {
  path: "/tmp/cache/uad_lists.json",
  packageCount: 8,
  packages: {
    "com.oem.bloat1": {
      list: "Oem",
      description: "Preinstalled bloat 1",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.oem.bloat2": {
      list: "Oem",
      description: "Preinstalled bloat 2",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.oem.updated.bloat": {
      list: "Oem",
      description: "Preinstalled factory bloat updated via Play Store into /data/app",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.user.recommended": {
      list: "Misc",
      description: "User-installed app marked Recommended",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
    "com.oem.advanced": {
      list: "Oem",
      description: "Optional companion app",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Advanced",
    },
    "com.oem.expert": {
      list: "Oem",
      description: "Expert package",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Expert",
    },
    "com.oem.unsafe": {
      list: "Aosp",
      description: "Unsafe package",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Unsafe",
    },
    // Intentionally marked Recommended in UAD to verify OEM anti-bootloop override!
    "com.miui.securitycenter": {
      list: "Oem",
      description: "Misclassified Xiaomi critical component",
      dependencies: [],
      neededBy: [],
      labels: [],
      removal: "Recommended",
    },
  },
};

function makeDebloatTransport(options: {
  oem?: "xiaomi" | "samsung" | "google";
  installedLines: readonly string[];
  systemLines?: readonly string[];
  disabledLines?: readonly string[];
  suspendedPackages?: readonly string[];
  onInspectPackage?: (pkg: string) => Promise<ShellExecResult> | ShellExecResult;
  onMutate?: (cmd: string) => Promise<ShellExecResult> | ShellExecResult;
}): {
  readonly transport: AdbTransport;
  readonly commands: string[];
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const oem = options.oem ?? "xiaomi";
  const devices: readonly AdbDeviceSummary[] = [{ serial: "XIA-001", state: "device" }];
  const commands: string[] = [];
  const systemLines =
    options.systemLines ??
    options.installedLines.filter((line) => !line.startsWith("package:/data/app/"));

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

  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>) => task());

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    getDeviceProps: vi.fn(async () => propsMap),
    enqueue: enqueueSpy,
    shell: vi.fn(async (_serial, command) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      commands.push(cmd);

      if (cmd === "'pm' 'list' 'packages' '-f' '--user' '0'") {
        return {
          stdout:
            options.installedLines.length > 0 ? options.installedLines.join("\n") + "\n" : "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "'pm' 'list' 'packages' '-f' '-s' '--user' '0'") {
        return {
          stdout: systemLines.length > 0 ? systemLines.join("\n") + "\n" : "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "'pm' 'list' 'packages' '-f' '-d' '--user' '0'") {
        const disabled = options.disabledLines ?? [];
        return {
          stdout: disabled.length > 0 ? disabled.join("\n") + "\n" : "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("'dumpsys' 'package' ")) {
        const pkgMatch = /'([^']+)'$/.exec(cmd);
        const pkg = pkgMatch?.[1] ?? "unknown";
        if (options.onInspectPackage !== undefined) {
          return await options.onInspectPackage(pkg);
        }
        const isSuspended = (options.suspendedPackages ?? []).includes(pkg);
        return {
          stdout: [
            "Packages:",
            `  Package [${pkg}] (123456):`,
            `    User 0: ceDataInode=100 installed=true hidden=false suspended=${String(isSuspended)} stopped=false`,
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }

      if (options.onMutate !== undefined) {
        return await options.onMutate(cmd);
      }

      if (cmd.startsWith("'pm' 'disable-user'")) {
        const pkgMatch = /'([^']+)'$/.exec(cmd);
        const pkg = pkgMatch?.[1] ?? "unknown";
        return {
          stdout: `Package ${pkg} new state: disabled-user\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("'pm' 'suspend'")) {
        const pkgMatch = /'([^']+)'$/.exec(cmd);
        const pkg = pkgMatch?.[1] ?? "unknown";
        return {
          stdout: `Package ${pkg} new suspended state: true\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("'pm' 'unsuspend'")) {
        const pkgMatch = /'([^']+)'$/.exec(cmd);
        const pkg = pkgMatch?.[1] ?? "unknown";
        return {
          stdout: `Package ${pkg} new suspended state: false\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("'pm' 'uninstall'")) {
        return { stdout: "Success\n", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("'pm' 'enable'")) {
        return { stdout: "Package new state: enabled\n", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("'cmd' 'package' 'install-existing'")) {
        return { stdout: "Package installed for user: 0\n", stderr: "", exitCode: 0, truncated: false };
      }

      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    }),
  };

  return { transport, commands, enqueueSpy };
}

describe("runDebloat (safety invariants & HistoryStore integration)", () => {
  it("defaults to dry-run + Recommended + disable, sending zero writes and blocking OEM-protected/Unsafe/Expert/Unlisted", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
        "package:/data/app/~~usr==/com.user.recommended/base.apk=com.user.recommended",
        "package:/system/priv-app/Sec/Sec.apk=com.miui.securitycenter",
        "package:/product/app/Adv/Adv.apk=com.oem.advanced",
        "package:/system/app/Exp/Exp.apk=com.oem.expert",
        "package:/system/app/Uns/Uns.apk=com.oem.unsafe",
        "package:/system/app/Unlisted/Unlisted.apk=com.custom.unlisted",
      ],
      systemLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        // Pre-installed factory bloat updated via Play Store still appears in `pm list packages -s`
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
        "package:/system/priv-app/Sec/Sec.apk=com.miui.securitycenter",
        "package:/product/app/Adv/Adv.apk=com.oem.advanced",
        "package:/system/app/Exp/Exp.apk=com.oem.expert",
        "package:/system/app/Uns/Uns.apk=com.oem.unsafe",
        "package:/system/app/Unlisted/Unlisted.apk=com.custom.unlisted",
      ],
      disabledLines: ["package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2"],
    });

    const result = await runDebloat(transport, SAMPLE_CATALOG, store);

    expect(result.dryRun).toBe(true);
    expect(result.action).toBe("disable");
    expect(result.includeAdvanced).toBe(false);
    expect(result.historyId).toBeNull();
    expect(result.applied).toEqual([]);
    expect(result.oem).toBe("xiaomi");

    // System bloat1 and Play-Store-updated factory bloat are planned; pure user-installed app is excluded!
    expect(result.planned.map((item) => item.packageName)).toEqual([
      "com.oem.bloat1",
      "com.oem.updated.bloat",
    ]);
    expect(
      [...result.planned, ...result.blocked, ...result.skipped].some(
        (item) => item.packageName === "com.user.recommended",
      ),
    ).toBe(false);

    // Anti-bootloop overrides UAD Recommended, and Unsafe/Expert/Unlisted are all blocked
    const blockedMap = Object.fromEntries(
      result.blocked.map((item) => [item.packageName, item.reason]),
    );
    expect(blockedMap).toEqual({
      "com.miui.securitycenter": "OEM_PROTECTED",
      "com.oem.expert": "UAD_EXPERT",
      "com.oem.unsafe": "UAD_UNSAFE",
      "com.custom.unlisted": "UAD_UNLISTED",
    });

    const skippedMap = Object.fromEntries(
      result.skipped.map((item) => [item.packageName, item.reason]),
    );
    expect(skippedMap).toEqual({
      "com.oem.advanced": "TIER_EXCLUDED",
      "com.oem.bloat2": "ALREADY_DISABLED",
    });

    // Invariant 4: zero mutating commands sent, automatic mode queries `-s --user 0`, and zero history written
    expect(commands).toEqual([
      "'pm' 'list' 'packages' '-f' '-s' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '-d' '--user' '0'",
    ]);
    expect(await store.list()).toEqual([]);
  });

  it("never applies Unsafe, Expert, Unlisted, or OEM-protected even with --apply, --include-advanced, and explicit --pkg", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: [
        "package:/system/priv-app/Sec/Sec.apk=com.miui.securitycenter",
        "package:/system/app/Exp/Exp.apk=com.oem.expert",
        "package:/system/app/Uns/Uns.apk=com.oem.unsafe",
        "package:/data/app/~~x==/com.custom.unlisted/base.apk=com.custom.unlisted",
        "package:/product/app/Adv/Adv.apk=com.oem.advanced",
      ],
    });

    const result = await runDebloat(transport, SAMPLE_CATALOG, store, {
      dryRun: false,
      includeAdvanced: true,
      packages: [
        "com.miui.securitycenter",
        "com.oem.expert",
        "com.oem.unsafe",
        "com.custom.unlisted",
        "com.oem.advanced",
        "com.not.installed",
      ],
    });

    expect(result.applied.map((item) => item.packageName)).toEqual(["com.oem.advanced"]);
    expect(result.blocked.map((item) => `${item.packageName}:${item.reason}`)).toEqual([
      "com.miui.securitycenter:OEM_PROTECTED",
      "com.oem.expert:UAD_EXPERT",
      "com.oem.unsafe:UAD_UNSAFE",
      "com.custom.unlisted:UAD_UNLISTED",
    ]);
    expect(result.skipped.map((item) => `${item.packageName}:${item.reason}`)).toEqual([
      "com.not.installed:NOT_INSTALLED",
    ]);
    expect(commands).toContain("'pm' 'disable-user' '--user' '0' 'com.oem.advanced'");
    expect(commands.some((c) => c.includes("securitycenter"))).toBe(false);
    expect(commands.some((c) => c.includes("com.oem.unsafe"))).toBe(false);
    expect(commands.some((c) => c.includes("com.oem.expert"))).toBe(false);
    expect(commands.some((c) => c.includes("unlisted"))).toBe(false);
  });

  it.each(["disable", "undo"])("invalidates resolution when the first %s throws", async phase => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport } = makeDebloatTransport({
      oem: "google",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: cmd => {
        if (phase === "disable" || cmd.includes("'enable'")) throw new Error("first mutation failed");
        return { stdout: "Package com.oem.bloat1 new state: disabled-user", stderr: "", exitCode: 0, truncated: false };
      },
    });
    const apply = () => runDebloat(transport, SAMPLE_CATALOG, store, { dryRun: false });
    const record = phase === "undo" ? await apply() : undefined;
    const resolve = () => resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1");
    await resolve();
    expect((await resolve()).cached).toBe(true);
    await expect(record ? undoHistory(transport, store, record.historyId!) : apply()).rejects.toThrow("first mutation failed");
    expect((await resolve()).cached).toBe(false);
  });

  it("enforces system APK path for action=uninstall and integrates end-to-end with undoHistory", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands, enqueueSpy } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/product/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/vendor/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
        "package:/data/app/~~xyz==/com.user.recommended/base.apk=com.user.recommended",
      ],
      systemLines: [
        "package:/product/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/vendor/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
      ],
    });

    const resolve = () => resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1");
    await resolve();
    expect((await resolve()).cached).toBe(true);
    const result = await runDebloat(transport, SAMPLE_CATALOG, store, {
      dryRun: false,
      action: "uninstall",
    });

    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(result.historyId).not.toBeNull();
    expect(result.applied.map((item) => item.packageName)).toEqual([
      "com.oem.bloat1",
      "com.oem.bloat2",
    ]);
    // Play-Store-updated system app in /data/app is blocked for uninstall; pure user app is excluded in automatic mode
    expect(result.blocked).toEqual([
      expect.objectContaining({
        packageName: "com.oem.updated.bloat",
        reason: "NOT_SYSTEM_APK",
      }),
    ]);

    expect(commands).toContain("'pm' 'uninstall' '-k' '--user' '0' 'com.oem.bloat1'");
    expect(commands).toContain("'pm' 'uninstall' '-k' '--user' '0' 'com.oem.bloat2'");
    expect(commands.some((c) => c.includes("com.oem.updated.bloat"))).toBe(false);
    expect(commands.some((c) => c.includes("com.user.recommended"))).toBe(false);

    expect((await resolve()).cached).toBe(false);
    expect((await resolve()).cached).toBe(true);
    // Verify HistoryStore round-trip with undoHistory (reverse order!)
    commands.length = 0;
    const undoRes = await undoHistory(transport, store, result.historyId ?? "");
    expect(undoRes.revertedCount).toBe(2);
    expect(commands).toEqual([
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.oem.bloat2'",
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.oem.bloat1'",
    ]);
    expect((await resolve()).cached).toBe(false);
  });

  it("invalidates package resolution when undo fails after a successful enable", async () => {
    const store = new HistoryStore({ dataDir: createTempDataDir() });
    const { transport, commands } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
      ],
      onMutate: cmd => {
        const pkg = cmd.includes("bloat1") ? "com.oem.bloat1" : "com.oem.bloat2";
        const enable = cmd.includes("'enable'");
        if (enable && pkg === "com.oem.bloat1") throw new Error("enable failed");
        return {
          stdout: "Package " + pkg + " new state: " + (enable ? "enabled" : "disabled-user"),
          stderr: "", exitCode: 0, truncated: false,
        };
      },
    });
    const result = await runDebloat(transport, SAMPLE_CATALOG, store, { dryRun: false });
    const resolve = () => resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1");
    await resolve();
    expect((await resolve()).cached).toBe(true);
    await expect(undoHistory(transport, store, result.historyId!)).rejects.toThrow("enable failed");
    expect(commands.filter(cmd => cmd.includes("'enable'"))).toHaveLength(2);
    expect((await resolve()).cached).toBe(false);
  });

  it("allows explicit --packages to evaluate a UAD Recommended user app for disable while still blocking uninstall", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands } = makeDebloatTransport({
      oem: "samsung",
      installedLines: [
        "package:/data/app/~~xyz==/com.user.recommended/base.apk=com.user.recommended",
      ],
      systemLines: [],
    });

    // Explicit uninstall still blocked by NOT_SYSTEM_APK
    const uninstallRes = await runDebloat(transport, SAMPLE_CATALOG, store, {
      dryRun: true,
      action: "uninstall",
      packages: ["com.user.recommended"],
    });
    expect(uninstallRes.planned).toEqual([]);
    expect(uninstallRes.blocked).toEqual([
      expect.objectContaining({
        packageName: "com.user.recommended",
        reason: "NOT_SYSTEM_APK",
      }),
    ]);

    // Explicit disable on a UAD Recommended user app works safely with undo
    commands.length = 0;
    const disableRes = await runDebloat(transport, SAMPLE_CATALOG, store, {
      dryRun: false,
      action: "disable",
      packages: ["com.user.recommended"],
    });
    expect(disableRes.applied.map((item) => item.packageName)).toEqual(["com.user.recommended"]);
    expect(disableRes.historyId).not.toBeNull();
    expect(commands).toContain("'pm' 'list' 'packages' '-f' '--user' '0'");
    expect(commands).toContain("'pm' 'disable-user' '--user' '0' 'com.user.recommended'");
  });

  it("saves partial HistoryRecord when a later mutation fails so palmo undo reverts already-applied changes", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
      ],
      onMutate: (cmd) => {
        if (cmd.includes("com.oem.bloat1") && cmd.includes("disable-user")) {
          return {
            stdout: "Package com.oem.bloat1 new state: disabled-user\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("com.oem.bloat2") && cmd.includes("disable-user")) {
          return {
            stdout: "SecurityException: Cannot disable package\n",
            stderr: "",
            exitCode: 1,
            truncated: false,
          };
        }
        if (cmd.includes("'pm' 'enable'")) {
          return {
            stdout: "Package com.oem.bloat1 new state: enabled\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });
    await resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1");

    let caughtMessage = "";
    try {
      await runDebloat(transport, SAMPLE_CATALOG, store, { dryRun: false });
      expect.unreachable("Expected debloat to fail on second package");
    } catch (error) {
      expect(error).toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });
      caughtMessage = (error as Error).message;
    }

    const saved = await store.list();
    expect(saved).toHaveLength(1);
    const partialRecord = saved[0];
    expect(partialRecord).toBeDefined();
    expect(partialRecord?.entries).toEqual([
      { type: "package_disable", pkg: "com.oem.bloat1", previousState: "enabled" },
    ]);
    expect(caughtMessage).toContain(partialRecord?.id ?? "");

    expect((await resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1")).cached).toBe(false);
    // Verify palmo undo reverts the partial change cleanly
    commands.length = 0;
    const undoRes = await undoHistory(transport, store, partialRecord?.id ?? "");
    expect(undoRes.revertedCount).toBe(1);
    expect(commands).toEqual(["'pm' 'enable' '--user' '0' 'com.oem.bloat1'"]);
  });

  it("does not write an empty history record when the first mutation fails", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport } = makeDebloatTransport({
      oem: "google",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: () => ({
        stdout: "Failure [DELETE_FAILED_INTERNAL_ERROR]\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      runDebloat(transport, SAMPLE_CATALOG, store, {
        dryRun: false,
        action: "uninstall",
      }),
    ).rejects.toMatchObject({
      code: "DEBLOAT_STEP_FAILED",
    });

    expect(await store.list()).toEqual([]);
  });

  it("fails disable-user when exitCode is 0 but output does not confirm target package disabled state", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport } = makeDebloatTransport({
      oem: "google",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: () => ({
        stdout: "Package com.oem.bloat1 new state: enabled\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      runDebloat(transport, SAMPLE_CATALOG, store, {
        dryRun: false,
        action: "disable",
      }),
    ).rejects.toMatchObject({
      code: "DEBLOAT_STEP_FAILED",
      retryable: false,
    });

    expect(await store.list()).toEqual([]);
  });

  it("persists pre-mutation history BEFORE the first mutating ADB command and preserves uncertain in-flight steps on timeout", async () => {
    // 1. Verify history record already exists on disk before the very first pm disable-user executes
    const dataDir1 = createTempDataDir();
    const store1 = new HistoryStore({ dataDir: dataDir1 });
    let historyCountAtFirstMutation = -1;
    let firstMutateId: string | null = null;

    const { transport: transport1 } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
      ],
      onMutate: async (cmd) => {
        if (cmd.includes("com.oem.bloat1") && cmd.includes("disable-user")) {
          const existing = await store1.list();
          historyCountAtFirstMutation = existing.length;
          firstMutateId = existing[0]?.id ?? null;
          return {
            stdout: "Package com.oem.bloat1 new state: disabled-user\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: "Package com.oem.bloat2 new state: disabled-user\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const okRes = await runDebloat(transport1, SAMPLE_CATALOG, store1, { dryRun: false });
    expect(historyCountAtFirstMutation).toBe(1);
    expect(firstMutateId).toBe(okRes.historyId);

    // 2. Uncertain in-flight timeout on step 2 (after step 1 succeeded, before step 3 runs):
    // preserves step 1 + uncertain step 2, reconciles out unstarted step 3, and allows undo!
    const dataDir2 = createTempDataDir();
    const store2 = new HistoryStore({ dataDir: dataDir2 });
    const { transport: transport2, commands: commands2 } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/system/app/Adv/Adv.apk=com.oem.advanced",
      ],
      onMutate: (cmd) => {
        if (cmd.includes("com.oem.bloat1") && cmd.includes("disable-user")) {
          return {
            stdout: "Package com.oem.bloat1 new state: disabled-user\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("com.oem.bloat2") && cmd.includes("disable-user")) {
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: "Shell command timed out after 15000ms.",
            retryable: true,
          });
        }
        if (cmd.includes("'pm' 'enable'")) {
          return { stdout: "Package new state: enabled\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    let timeoutMessage = "";
    try {
      await runDebloat(transport2, SAMPLE_CATALOG, store2, {
        dryRun: false,
        includeAdvanced: true,
        packages: ["com.oem.bloat1", "com.oem.bloat2", "com.oem.advanced"],
      });
      expect.unreachable("Expected debloat to fail with ADB_TIMEOUT on step 2");
    } catch (error) {
      expect(error).toMatchObject({ code: "ADB_TIMEOUT", retryable: true });
      timeoutMessage = (error as Error).message;
    }

    const savedAfterTimeout = await store2.list();
    expect(savedAfterTimeout).toHaveLength(1);
    const preserved = savedAfterTimeout[0]!;
    expect(preserved.entries).toEqual([
      { type: "package_disable", pkg: "com.oem.bloat1", previousState: "enabled" },
      { type: "package_disable", pkg: "com.oem.bloat2", previousState: "enabled" },
    ]);
    expect(timeoutMessage).toContain(preserved.id);

    commands2.length = 0;
    const undoTimeoutRes = await undoHistory(transport2, store2, preserved.id);
    expect(undoTimeoutRes.revertedCount).toBe(2);
    expect(commands2).toEqual([
      "'pm' 'enable' '--user' '0' 'com.oem.bloat2'",
      "'pm' 'enable' '--user' '0' 'com.oem.bloat1'",
    ]);
  });

  it("treats contradictory non-zero/stderr output with positive stdout confirmation as uncertain and preserves it for undo", async () => {
    // 1. disable-user emits positive disabled confirmation on stdout but exits non-zero
    const dataDir1 = createTempDataDir();
    const store1 = new HistoryStore({ dataDir: dataDir1 });
    const { transport: transport1, commands: commands1 } = makeDebloatTransport({
      oem: "google",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: (cmd) => {
        if (cmd.includes("disable-user")) {
          return {
            stdout: "Package com.oem.bloat1 new state: disabled-user\n",
            stderr: "Warning: transient binder glitch\n",
            exitCode: 1,
            truncated: false,
          };
        }
        return {
          stdout: "Package com.oem.bloat1 new state: enabled\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    await expect(
      runDebloat(transport1, SAMPLE_CATALOG, store1, { dryRun: false, action: "disable" }),
    ).rejects.toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });

    const saved1 = await store1.list();
    expect(saved1).toHaveLength(1);
    expect(saved1[0]?.entries).toEqual([
      { type: "package_disable", pkg: "com.oem.bloat1", previousState: "enabled" },
    ]);

    commands1.length = 0;
    const undo1 = await undoHistory(transport1, store1, saved1[0]!.id);
    expect(undo1.revertedCount).toBe(1);
    expect(commands1).toEqual(["'pm' 'enable' '--user' '0' 'com.oem.bloat1'"]);

    // 2. uninstall emits Success on stdout but exits non-zero -> preserved and restored via install-existing
    const dataDir2 = createTempDataDir();
    const store2 = new HistoryStore({ dataDir: dataDir2 });
    const { transport: transport2, commands: commands2 } = makeDebloatTransport({
      oem: "google",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: (cmd) => {
        if (cmd.includes("uninstall")) {
          return {
            stdout: "Success\n",
            stderr: "",
            exitCode: 1,
            truncated: false,
          };
        }
        return {
          stdout: "Package com.oem.bloat1 installed for user: 0\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    await expect(
      runDebloat(transport2, SAMPLE_CATALOG, store2, { dryRun: false, action: "uninstall" }),
    ).rejects.toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });

    const saved2 = await store2.list();
    expect(saved2).toHaveLength(1);
    expect(saved2[0]?.entries).toEqual([
      {
        type: "package_uninstall_system",
        pkg: "com.oem.bloat1",
        systemCodePath: "/system/app/Bloat1/Bloat1.apk",
      },
    ]);

    commands2.length = 0;
    const undo2 = await undoHistory(transport2, store2, saved2[0]!.id);
    expect(undo2.revertedCount).toBe(1);
    expect(commands2).toEqual([
      "'cmd' 'package' 'install-existing' '--user' '0' 'com.oem.bloat1'",
    ]);
  });

  it("persists history incrementally before each package mutation and never records unstarted packages on abrupt or reconciliation failure", async () => {
    // 1. Inspect on-disk history BEFORE each step executes across 3 planned packages
    const dataDir1 = createTempDataDir();
    const store1 = new HistoryStore({ dataDir: dataDir1 });
    const diskEntriesByStep: string[][] = [];

    const { transport: transport1 } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/system/app/Adv/Adv.apk=com.oem.advanced",
      ],
      onMutate: async (cmd) => {
        const records = await store1.list();
        expect(records).toHaveLength(1);
        diskEntriesByStep.push(records[0]!.entries.map((e) => e.pkg));
        const pkg = cmd.includes("com.oem.bloat1")
          ? "com.oem.bloat1"
          : cmd.includes("com.oem.bloat2")
            ? "com.oem.bloat2"
            : "com.oem.advanced";
        return {
          stdout: `Package ${pkg} new state: disabled-user\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const okRes = await runDebloat(transport1, SAMPLE_CATALOG, store1, {
      dryRun: false,
      includeAdvanced: true,
      packages: ["com.oem.bloat1", "com.oem.bloat2", "com.oem.advanced"],
    });
    expect(okRes.applied).toHaveLength(3);
    expect(diskEntriesByStep).toEqual([
      ["com.oem.bloat1"],
      ["com.oem.bloat1", "com.oem.bloat2"],
      ["com.oem.bloat1", "com.oem.bloat2", "com.oem.advanced"],
    ]);

    // 2. If step 2 fails with proven no-effect AND reconciling update fails, unstarted step 3 was NEVER written to disk!
    const dataDir2 = createTempDataDir();
    const store2 = new HistoryStore({ dataDir: dataDir2 });
    const origUpdate = store2.update.bind(store2);
    let updateCalls = 0;
    vi.spyOn(store2, "update").mockImplementation(async (record) => {
      updateCalls += 1;
      // 1st update: pre-mutation write for step 2 ([bloat1, bloat2]) -> succeeds
      if (updateCalls === 1) {
        return origUpdate(record);
      }
      // 2nd update: catch-block reconciliation to drop failed bloat2 -> fails!
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: "Simulated disk failure during reconcile.",
        retryable: false,
      });
    });

    const { transport: transport2 } = makeDebloatTransport({
      oem: "google",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/system/app/Adv/Adv.apk=com.oem.advanced",
      ],
      onMutate: (cmd) => {
        if (cmd.includes("com.oem.bloat1")) {
          return {
            stdout: "Package com.oem.bloat1 new state: disabled-user\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: "SecurityException: Cannot disable package\n",
          stderr: "",
          exitCode: 1,
          truncated: false,
        };
      },
    });

    await expect(
      runDebloat(transport2, SAMPLE_CATALOG, store2, {
        dryRun: false,
        includeAdvanced: true,
        packages: ["com.oem.bloat1", "com.oem.bloat2", "com.oem.advanced"],
      }),
    ).rejects.toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });

    const diskAfterReconcileFailure = await store2.list();
    expect(diskAfterReconcileFailure).toHaveLength(1);
    const savedPkgs = diskAfterReconcileFailure[0]!.entries.map((e) => e.pkg);
    expect(savedPkgs).toEqual(["com.oem.bloat1", "com.oem.bloat2"]);
    expect(savedPkgs).not.toContain("com.oem.advanced");
  });

  it("rejects invalid package names in explicit filter before touching ADB", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });
    const { transport } = makeDebloatTransport({ installedLines: [] });

    await expect(
      runDebloat(transport, SAMPLE_CATALOG, store, {
        packages: ["com.bad;reboot"],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_PACKAGE_NAME",
    });
    expect(transport.listDevices).not.toHaveBeenCalled();
  });

  it("supports action=suspend in dry-run and apply, skips already-suspended packages idempotently, and reverts via undoHistory", async () => {
    const dataDir = createTempDataDir();
    const store = new HistoryStore({ dataDir });

    const { transport, commands, enqueueSpy } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
        "package:/system/priv-app/Sec/Sec.apk=com.miui.securitycenter",
        "package:/system/app/Uns/Uns.apk=com.oem.unsafe",
        "package:/product/app/Adv/Adv.apk=com.oem.advanced",
      ],
      systemLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
        "package:/data/app/~~upd==/com.oem.updated.bloat/base.apk=com.oem.updated.bloat",
        "package:/system/priv-app/Sec/Sec.apk=com.miui.securitycenter",
        "package:/system/app/Uns/Uns.apk=com.oem.unsafe",
        "package:/product/app/Adv/Adv.apk=com.oem.advanced",
      ],
      suspendedPackages: ["com.oem.bloat2"],
      onInspectPackage: (pkg) => {
        if (pkg === "com.oem.updated.bloat") {
          // Verify User 10 suspended=true and Hidden system packages do not cause false positives on User 0
          return {
            stdout: [
              "Packages:",
              "  Package [com.oem.updated.bloat] (aaa111):",
              "    User 0: ceDataInode=10 installed=true hidden=false suspended=false stopped=false",
              "    User 10: ceDataInode=20 installed=true hidden=false suspended=true stopped=true",
              "Hidden system packages:",
              "  Package [com.oem.updated.bloat] (bbb222):",
              "    User 0: ceDataInode=0 installed=false hidden=false suspended=true stopped=true",
              "",
            ].join("\n"),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        const isSuspended = pkg === "com.oem.bloat2";
        return {
          stdout: [
            "Packages:",
            `  Package [${pkg}] (123456):`,
            `    User 0: ceDataInode=100 installed=true hidden=false suspended=${String(isSuspended)} stopped=false`,
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    // 1. Dry-run: zero mutations, zero history written, skips already-suspended bloat2
    const dryRes = await runDebloat(transport, SAMPLE_CATALOG, store, {
      action: "suspend",
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.action).toBe("suspend");
    expect(dryRes.historyId).toBeNull();
    expect(dryRes.applied).toEqual([]);
    expect(dryRes.planned.map((item) => item.packageName)).toEqual([
      "com.oem.bloat1",
      "com.oem.updated.bloat",
    ]);
    expect(dryRes.skipped).toContainEqual(
      expect.objectContaining({
        packageName: "com.oem.bloat2",
        reason: "ALREADY_SUSPENDED",
      }),
    );
    expect(dryRes.blocked).toContainEqual(
      expect.objectContaining({
        packageName: "com.miui.securitycenter",
        reason: "OEM_PROTECTED",
      }),
    );
    expect(dryRes.blocked).toContainEqual(
      expect.objectContaining({
        packageName: "com.oem.unsafe",
        reason: "UAD_UNSAFE",
      }),
    );
    expect(commands.some((c) => c.includes("'pm' 'suspend'"))).toBe(false);
    expect(await store.list()).toEqual([]);

    // 2. Apply: suspends planned packages with incremental pre-mutation history and reverts via unsuspend in LIFO order
    commands.length = 0;
    const applyRes = await runDebloat(transport, SAMPLE_CATALOG, store, {
      dryRun: false,
      action: "suspend",
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(applyRes.dryRun).toBe(false);
    expect(applyRes.action).toBe("suspend");
    expect(applyRes.historyId).not.toBeNull();
    expect(applyRes.applied.map((item) => item.packageName)).toEqual([
      "com.oem.bloat1",
      "com.oem.updated.bloat",
    ]);
    expect(commands).toContain("'pm' 'suspend' '--user' '0' 'com.oem.bloat1'");
    expect(commands).toContain("'pm' 'suspend' '--user' '0' 'com.oem.updated.bloat'");
    expect(commands.some((c) => c.includes("com.oem.bloat2") && c.includes("suspend"))).toBe(false);

    const savedRecord = await store.load(applyRes.historyId!);
    expect(savedRecord.entries).toEqual([
      { type: "package_suspend", pkg: "com.oem.bloat1", previousState: "unsuspended" },
      { type: "package_suspend", pkg: "com.oem.updated.bloat", previousState: "unsuspended" },
    ]);

    const resolve = () => resolveAppPackageByQuery(transport, undefined, "com.oem.bloat1");
    await resolve();
    expect((await resolve()).cached).toBe(true);
    commands.length = 0;
    const undoRes = await undoHistory(transport, store, applyRes.historyId!);
    expect(undoRes.revertedCount).toBe(2);
    expect(commands).toEqual([
      "'pm' 'unsuspend' '--user' '0' 'com.oem.updated.bloat'",
      "'pm' 'unsuspend' '--user' '0' 'com.oem.bloat1'",
    ]);
    expect((await resolve()).cached).toBe(false);
  });

  it("fails action=suspend when exitCode is 0 but HyperOS/Android prints new suspended state: false (proven no-effect, zero false history)", async () => {
    // 1. First package prints new suspended state: false -> fails and cleans up history file
    const dataDir1 = createTempDataDir();
    const store1 = new HistoryStore({ dataDir: dataDir1 });
    const { transport: transport1 } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: () => ({
        stdout: "Package com.oem.bloat1 new suspended state: false\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      runDebloat(transport1, SAMPLE_CATALOG, store1, {
        dryRun: false,
        action: "suspend",
      }),
    ).rejects.toMatchObject({
      code: "DEBLOAT_STEP_FAILED",
      retryable: false,
    });
    expect(await store1.list()).toEqual([]);

    // 2. Second package prints new suspended state: false after first succeeded -> keeps only first in history
    const dataDir2 = createTempDataDir();
    const store2 = new HistoryStore({ dataDir: dataDir2 });
    const { transport: transport2 } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
      ],
      onMutate: (cmd) => {
        if (cmd.includes("com.oem.bloat1")) {
          return {
            stdout: "Package com.oem.bloat1 new suspended state: true\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: "Package com.oem.bloat2 new suspended state: false\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    await expect(
      runDebloat(transport2, SAMPLE_CATALOG, store2, {
        dryRun: false,
        action: "suspend",
      }),
    ).rejects.toMatchObject({
      code: "DEBLOAT_STEP_FAILED",
      retryable: false,
    });

    const records = await store2.list();
    expect(records).toHaveLength(1);
    expect(records[0]?.entries).toEqual([
      { type: "package_suspend", pkg: "com.oem.bloat1", previousState: "unsuspended" },
    ]);
  });

  it("treats contradictory or unconfirmed action=suspend output as uncertain and preserves incremental pre-mutation history for undo", async () => {
    // 1. Positive stdout confirmation + non-zero exit/stderr -> uncertain, preserved for undo
    const dataDir1 = createTempDataDir();
    const store1 = new HistoryStore({ dataDir: dataDir1 });
    const { transport: transport1, commands: commands1 } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: (cmd) => {
        if (cmd.includes("'pm' 'suspend'")) {
          return {
            stdout: "Package com.oem.bloat1 new suspended state: true\n",
            stderr: "Warning: transient binder glitch\n",
            exitCode: 1,
            truncated: false,
          };
        }
        return {
          stdout: "Package com.oem.bloat1 new suspended state: false\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    await expect(
      runDebloat(transport1, SAMPLE_CATALOG, store1, {
        dryRun: false,
        action: "suspend",
      }),
    ).rejects.toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });

    const saved1 = await store1.list();
    expect(saved1).toHaveLength(1);
    expect(saved1[0]?.entries).toEqual([
      { type: "package_suspend", pkg: "com.oem.bloat1", previousState: "unsuspended" },
    ]);

    commands1.length = 0;
    const undo1 = await undoHistory(transport1, store1, saved1[0]!.id);
    expect(undo1.revertedCount).toBe(1);
    expect(commands1).toEqual(["'pm' 'unsuspend' '--user' '0' 'com.oem.bloat1'"]);

    // 2. Empty stdout with exitCode 0 -> unconfirmed (uncertain), preserved for undo
    const dataDir2 = createTempDataDir();
    const store2 = new HistoryStore({ dataDir: dataDir2 });
    const { transport: transport2 } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: () => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      runDebloat(transport2, SAMPLE_CATALOG, store2, {
        dryRun: false,
        action: "suspend",
      }),
    ).rejects.toMatchObject({ code: "DEBLOAT_STEP_FAILED", retryable: false });

    const saved2 = await store2.list();
    expect(saved2).toHaveLength(1);
    expect(saved2[0]?.entries).toEqual([
      { type: "package_suspend", pkg: "com.oem.bloat1", previousState: "unsuspended" },
    ]);

    // 3. Incremental pre-mutation persistence before each suspend step
    const dataDir3 = createTempDataDir();
    const store3 = new HistoryStore({ dataDir: dataDir3 });
    const diskEntriesByStep: string[][] = [];
    const { transport: transport3 } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: [
        "package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1",
        "package:/system/app/Bloat2/Bloat2.apk=com.oem.bloat2",
      ],
      onMutate: async (cmd) => {
        const records = await store3.list();
        expect(records).toHaveLength(1);
        diskEntriesByStep.push(records[0]!.entries.map((e) => e.pkg));
        const pkg = cmd.includes("com.oem.bloat1") ? "com.oem.bloat1" : "com.oem.bloat2";
        return {
          stdout: `Package ${pkg} new suspended state: true\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const okRes = await runDebloat(transport3, SAMPLE_CATALOG, store3, {
      dryRun: false,
      action: "suspend",
    });
    expect(okRes.applied).toHaveLength(2);
    expect(diskEntriesByStep).toEqual([
      ["com.oem.bloat1"],
      ["com.oem.bloat1", "com.oem.bloat2"],
    ]);
  });

  it("fails closed when dumpsys package omits the target package header or explicit User 0 suspended boolean", async () => {
    const ambiguousDumps: readonly string[] = [
      "Packages:\n  Package [com.oem.bloat1] (1):\n    User 0: installed=true hidden=false stopped=false\n",
      "    User 0: installed=true hidden=false suspended=false stopped=false\n",
      "Packages:\n  Package [com.other.pkg] (1):\n    User 0: installed=true suspended=false\n",
      "",
    ];

    for (const stdout of ambiguousDumps) {
      const dataDir = createTempDataDir();
      const store = new HistoryStore({ dataDir });
      const { transport, commands } = makeDebloatTransport({
        oem: "xiaomi",
        installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
        onInspectPackage: () => ({
          stdout,
          stderr: "",
          exitCode: 0,
          truncated: false,
        }),
      });

      await expect(
        runDebloat(transport, SAMPLE_CATALOG, store, {
          dryRun: false,
          action: "suspend",
        }),
      ).rejects.toMatchObject({
        code: "ADB_COMMAND_FAILED",
        retryable: false,
      });
      expect(commands.some((c) => c.includes("'pm' 'suspend'"))).toBe(false);
      expect(await store.list()).toEqual([]);
    }
  });

  it("preserves uncertain suspend history on signal-kill (exit 137/Killed), truncated output, exitCode=null unconfirmed, inconclusive non-zero, and simultaneous true/false lines in both orders", async () => {
    const uncertainResponses: readonly ShellExecResult[] = [
      { stdout: "Killed\n", stderr: "", exitCode: 137, truncated: false },
      {
        stdout: "Package com.oem.bloat1 new suspended state: false\n",
        stderr: "",
        exitCode: 137,
        truncated: false,
      },
      {
        stdout: "Package com.oem.bloat1 new suspended state: false\n",
        stderr: "Killed\n",
        exitCode: 1,
        truncated: false,
      },
      { stdout: "Error: timeout\n", stderr: "", exitCode: 1, truncated: false },
      { stdout: "", stderr: "", exitCode: 1, truncated: false },
      { stdout: "", stderr: "", exitCode: null, truncated: false },
      {
        stdout: "Package com.oem.bloat1 new suspended state: false\n",
        stderr: "",
        exitCode: 0,
        truncated: true,
      },
      {
        stdout:
          "Package com.oem.bloat1 new suspended state: true\nPackage com.oem.bloat1 new suspended state: false\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      },
      {
        stdout:
          "Package com.oem.bloat1 new suspended state: false\nPackage com.oem.bloat1 new suspended state: true\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      },
    ];

    for (const response of uncertainResponses) {
      const dataDir = createTempDataDir();
      const store = new HistoryStore({ dataDir });
      const { transport } = makeDebloatTransport({
        oem: "xiaomi",
        installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
        onMutate: () => response,
      });

      await expect(
        runDebloat(transport, SAMPLE_CATALOG, store, {
          dryRun: false,
          action: "suspend",
        }),
      ).rejects.toMatchObject({
        code: "DEBLOAT_STEP_FAILED",
        retryable: false,
      });

      const saved = await store.list();
      expect(saved).toHaveLength(1);
      expect(saved[0]?.entries).toEqual([
        { type: "package_suspend", pkg: "com.oem.bloat1", previousState: "unsuspended" },
      ]);
    }

    // Legacy shell transport with exitCode=null still succeeds when stdout positively confirms true
    const dataDirOk = createTempDataDir();
    const storeOk = new HistoryStore({ dataDir: dataDirOk });
    const { transport: transportOk } = makeDebloatTransport({
      oem: "xiaomi",
      installedLines: ["package:/system/app/Bloat1/Bloat1.apk=com.oem.bloat1"],
      onMutate: () => ({
        stdout: "Package com.oem.bloat1 new suspended state: true\n",
        stderr: "",
        exitCode: null,
        truncated: false,
      }),
    });

    const okNullRes = await runDebloat(transportOk, SAMPLE_CATALOG, storeOk, {
      dryRun: false,
      action: "suspend",
    });
    expect(okNullRes.applied).toHaveLength(1);
    expect(okNullRes.historyId).not.toBeNull();
  });
});
