import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AdbServerClient, AdbSyncWriteOptions } from "@yume-chan/adb";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TangoAdbTransport,
  type AdbDeviceSummary,
  type AdbServerClientLike,
  type AdbSessionLike,
  type AdbSyncLike,
  type AdbTransport,
  type ShellExecResult,
} from "../../src/core/adb/transport.js";
import {
  formatCompactAppsList,
  installApp,
  invalidateAppResolveCache,
  isSystemApkPath,
  launchApp,
  listApps,
  matchInstalledAppByQuery,
  openUrl,
  parsePmListPackagesOutput,
  parseResolvedActivityComponent,
  resolveAppPackageByQuery,
  scoreAppMatch,
  stopApp,
} from "../../src/core/apps/apps.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-apps-test-"));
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

function makeMockTransport(options: {
  devices?: readonly AdbDeviceSummary[];
  shellImpl?: (serial: string, cmd: string) => Promise<ShellExecResult> | ShellExecResult;
  installApkImpl?: (serial: string, apkPath: string) => Promise<ShellExecResult> | ShellExecResult;
  omitInstallApk?: boolean;
} = {}): {
  readonly transport: AdbTransport;
  readonly shellSpy: ReturnType<typeof vi.fn>;
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
  readonly installApkSpy: ReturnType<typeof vi.fn>;
} {
  const devices = options.devices ?? [{ serial: "PIX-001", state: "device" }];
  const shellSpy = vi.fn(async (serial: string, command: string | readonly string[]) => {
    const cmd = Array.isArray(command) ? command.join(" ") : command;
    if (options.shellImpl !== undefined) {
      return await options.shellImpl(serial, cmd);
    }
    return { stdout: "", stderr: "", exitCode: 0, truncated: false };
  });
  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>) => task());
  const installApkSpy = vi.fn(async (serial: string, apkPath: string) => {
    if (options.installApkImpl !== undefined) {
      return await options.installApkImpl(serial, apkPath);
    }
    return { stdout: "Success\n", stderr: "", exitCode: 0, truncated: false };
  });

  const base: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    shell: shellSpy,
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: enqueueSpy,
    ...(options.omitInstallApk === true ? {} : { installApk: installApkSpy }),
  };

  return { transport: base, shellSpy, enqueueSpy, installApkSpy };
}

function makeShellStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text.length > 0) {
        controller.enqueue(new TextEncoder().encode(text));
      }
      controller.close();
    },
  });
}

describe("apps parsing & path helpers", () => {
  it("parses pm list packages -f including Android 11+ paths with ==", () => {
    const raw = [
      "package:/data/app/~~abc123==/com.example.user-xyz==/base.apk=com.example.user",
      "package:/system/priv-app/Settings/Settings.apk=com.android.settings",
      "package:/product/app/Promo/Promo.apk=com.oem.promo",
      "package:/vendor/app/VendorTool/VendorTool.apk=com.vendor.tool",
      "package:/system_ext/priv-app/ExtTool/ExtTool.apk=com.ext.tool",
      "package:/apex/com.android.art/javalib/art.apk=com.android.art",
    ].join("\n");

    const parsed = parsePmListPackagesOutput(raw);
    expect(parsed).toEqual([
      {
        packageName: "com.android.art",
        codePath: "/apex/com.android.art/javalib/art.apk",
        isSystemPath: false,
      },
      {
        packageName: "com.android.settings",
        codePath: "/system/priv-app/Settings/Settings.apk",
        isSystemPath: true,
      },
      {
        packageName: "com.example.user",
        codePath: "/data/app/~~abc123==/com.example.user-xyz==/base.apk",
        isSystemPath: false,
      },
      {
        packageName: "com.ext.tool",
        codePath: "/system_ext/priv-app/ExtTool/ExtTool.apk",
        isSystemPath: true,
      },
      {
        packageName: "com.oem.promo",
        codePath: "/product/app/Promo/Promo.apk",
        isSystemPath: true,
      },
      {
        packageName: "com.vendor.tool",
        codePath: "/vendor/app/VendorTool/VendorTool.apk",
        isSystemPath: true,
      },
    ]);
  });

  it("validates system APK paths strictly and rejects traversal", () => {
    expect(isSystemApkPath("/system/app/Foo/Foo.apk")).toBe(true);
    expect(isSystemApkPath("/product/priv-app/Bar/Bar.apk")).toBe(true);
    expect(isSystemApkPath("/vendor/app/Baz/Baz.apk")).toBe(true);
    expect(isSystemApkPath("/system_ext/app/Qux/Qux.apk")).toBe(true);

    expect(isSystemApkPath("/data/app/~~abc==/com.foo/base.apk")).toBe(false);
    expect(isSystemApkPath("/apex/com.android.art/base.apk")).toBe(false);
    expect(isSystemApkPath("/system/../data/app/evil.apk")).toBe(false);
    expect(isSystemApkPath(null)).toBe(false);
  });

  it("parses resolved launcher activity component safely", () => {
    const out = [
      "priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true",
      "com.example.app/.MainActivity",
    ].join("\n");
    expect(parseResolvedActivityComponent(out, "com.example.app")).toBe(
      "com.example.app/.MainActivity",
    );
    expect(parseResolvedActivityComponent("No activity found\n", "com.example.app")).toBeNull();
    expect(
      parseResolvedActivityComponent("com.other.app/.MainActivity\n", "com.example.app"),
    ).toBeNull();
  });
});

describe("listApps", () => {
  it("supports all, user, system, and disabled filters and validates output", async () => {
    const seenCommands: string[] = [];
    const { transport } = makeMockTransport({
      shellImpl: (_serial, cmd) => {
        seenCommands.push(cmd);
        if (cmd.includes("'-d'")) {
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return {
          stdout: "package:/data/app/~~a==/com.example.demo/base.apk=com.example.demo\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const allRes = await listApps(transport);
    expect(allRes.filter).toBe("all");
    expect(allRes.count).toBe(1);

    await listApps(transport, undefined, { filter: "user" });
    await listApps(transport, undefined, { filter: "system" });
    const disabledRes = await listApps(transport, undefined, { filter: "disabled" });
    expect(disabledRes.count).toBe(0);
    await listApps(transport, undefined, { filter: "all", userId: 0 });
    await listApps(transport, undefined, { filter: "user", userId: 10 });
    await expect(listApps(transport, undefined, { userId: -1 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
    });
    await expect(listApps(transport, undefined, { userId: 1.5 })).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
    });

    expect(seenCommands).toEqual([
      "'pm' 'list' 'packages' '-f' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '-3' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '-s' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '-d' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '--user' '0'",
      "'pm' 'list' 'packages' '-f' '-3' '--user' '10'",
    ]);
  });

  it("rejects truncated output, non-zero exitCode, and unrecognized output", async () => {
    const truncated = makeMockTransport({
      shellImpl: () => ({ stdout: "package:/system/a.apk=com.a\n", stderr: "", exitCode: 0, truncated: true }),
    });
    await expect(listApps(truncated.transport)).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
    });

    const nonZero = makeMockTransport({
      shellImpl: () => ({ stdout: "", stderr: "Permission denied", exitCode: 1, truncated: false }),
    });
    await expect(listApps(nonZero.transport)).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
    });

    const garbage = makeMockTransport({
      shellImpl: () => ({ stdout: "unexpected banner text\n", stderr: "", exitCode: 0, truncated: false }),
    });
    await expect(listApps(garbage.transport)).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
    });
  });

  it("supports case-insensitive query filtering and compact MCP formatting", async () => {
    const { transport, shellSpy } = makeMockTransport({
      shellImpl: () => ({
        stdout: [
          "package:/data/app/~~a==/br.com.example.delivery/base.apk=br.com.example.delivery",
          "package:/data/app/~~b==/com.example.notes/base.apk=com.example.notes",
          "package:/system/priv-app/Settings/Settings.apk=com.android.settings",
        ].join("\n"),
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    const matched = await listApps(transport, undefined, { filter: "user", query: "DELIVERY" });
    expect(matched.query).toBe("DELIVERY");
    expect(matched.count).toBe(1);
    expect(matched.apps.map((app) => app.packageName)).toEqual(["br.com.example.delivery"]);

    const compactMatched = formatCompactAppsList(matched);
    expect(compactMatched).toEqual({
      serial: "PIX-001",
      filter: "user",
      query: "DELIVERY",
      count: 1,
      packages: ["br.com.example.delivery"],
    });
    expect(JSON.stringify(compactMatched).length).toBeLessThan(160);

    const noMatch = await listApps(transport, undefined, { query: "nonexistent" });
    expect(noMatch.count).toBe(0);
    expect(noMatch.apps).toEqual([]);
    expect(noMatch.query).toBe("nonexistent");

    // Blank / NUL query rejected before touching ADB
    shellSpy.mockClear();
    await expect(listApps(transport, undefined, { query: "   " })).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
    });
    await expect(listApps(transport, undefined, { query: "abc\0def" })).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
    });
    expect(shellSpy).not.toHaveBeenCalled();

    // Unrecognized ADB output still fails even when query is provided
    const garbage = makeMockTransport({
      shellImpl: () => ({ stdout: "unexpected banner\n", stderr: "", exitCode: 0, truncated: false }),
    });
    await expect(listApps(garbage.transport, undefined, { query: "demo" })).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
    });

    // 200 packages formatted compactly stays well under 8 KB
    const manyApps = Array.from({ length: 200 }, (_, i) => ({
      packageName: `com.example.app${String(i).padStart(3, "0")}`,
      codePath: `/data/app/~~hash==/com.example.app${i}/base.apk`,
      isSystemPath: i % 2 === 0,
    }));
    const compactMany = formatCompactAppsList({
      serial: "PIX-001",
      filter: "all",
      count: manyApps.length,
      apps: manyApps,
    });
    expect(JSON.stringify(compactMany).length).toBeLessThan(8_000);
  });
});

describe("installApp & TangoAdbTransport.installApk", () => {
  it("validates local APK file before touching transport", async () => {
    const dir = createTempDir();
    const { transport, installApkSpy } = makeMockTransport();

    await expect(installApp(transport, undefined, path.join(dir, "missing.apk"))).rejects.toMatchObject({
      code: "APK_NOT_FOUND",
    });

    const txtPath = path.join(dir, "notes.txt");
    writeFileSync(txtPath, "not an apk");
    await expect(installApp(transport, undefined, txtPath)).rejects.toMatchObject({
      code: "INVALID_APK",
    });

    const emptyApk = path.join(dir, "empty.apk");
    writeFileSync(emptyApk, "");
    await expect(installApp(transport, undefined, emptyApk)).rejects.toMatchObject({
      code: "INVALID_APK",
    });

    expect(installApkSpy).not.toHaveBeenCalled();
  });

  it("installs valid APK and rejects Failure output even with exitCode 0", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "sample.apk");
    writeFileSync(apkPath, Buffer.from("PK\x03\x04dummy-apk-bytes"));

    const ok = makeMockTransport({
      installApkImpl: () => ({
        stdout: "Performing Streamed Install\nSuccess\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });
    const res = await installApp(ok.transport, undefined, apkPath);
    expect(res.installed).toBe(true);
    expect(res.serial).toBe("PIX-001");
    expect(res.sizeBytes).toBeGreaterThan(0);

    const failed = makeMockTransport({
      installApkImpl: () => ({
        stdout: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });
    await expect(installApp(failed.transport, undefined, apkPath)).rejects.toMatchObject({
      code: "APP_INSTALL_FAILED",
    });

    const unsupported = makeMockTransport({ omitInstallApk: true });
    await expect(installApp(unsupported.transport, undefined, apkPath)).rejects.toMatchObject({
      code: "UNSUPPORTED_TRANSPORT",
    });
  });

  it("TangoAdbTransport.installApk uploads via sync, runs pm install -r, and always cleans up remote temp APK", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "upload.apk");
    const payload = Buffer.from("PK\x03\x04hello-world-apk");
    writeFileSync(apkPath, payload);

    const writtenFiles: Array<{ filename: string; bytes: Uint8Array }> = [];
    const shellCommands: string[] = [];
    const disposeSpy = vi.fn(async () => undefined);

    const syncMock: AdbSyncLike = {
      write: vi.fn(async (opts: AdbSyncWriteOptions) => {
        const chunks: Uint8Array[] = [];
        const reader = opts.file.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value instanceof Uint8Array) {
            chunks.push(value);
          }
        }
        reader.releaseLock();
        writtenFiles.push({ filename: opts.filename, bytes: Buffer.concat(chunks) });
      }),
      dispose: disposeSpy,
    };

    let failInstall = false;
    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command: string | readonly string[]) => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            shellCommands.push(cmd);
            if (failInstall && cmd.includes("'pm' 'install'")) {
              throw new Error("install crashed");
            }
            return {
              stdout: makeShellStream(cmd.includes("'pm' 'install'") ? "Success\n" : ""),
              stderr: makeShellStream(""),
              exited: Promise.resolve(0),
              kill: vi.fn(async () => undefined),
            } as unknown as ReturnType<
              NonNullable<AdbSessionLike["subprocess"]["shellProtocol"]>["spawn"]
            > extends Promise<infer P>
              ? P
              : never;
          }),
        },
        noneProtocol: {
          spawn: vi.fn(),
        },
      },
      sync: vi.fn(async () => syncMock),
      close: vi.fn(async () => undefined),
    };

    const client: AdbServerClientLike = {
      getDevices: vi.fn(async () => [] as AdbServerClient.Device[]),
      createAdb: vi.fn(async () => session),
    };

    const transport = new TangoAdbTransport({ client });

    const okResult = await transport.installApk("PIX-001", apkPath);
    expect(okResult.stdout).toBe("Success\n");
    expect(writtenFiles).toHaveLength(1);
    const remotePath = writtenFiles[0]?.filename ?? "";
    expect(remotePath).toMatch(/^\/data\/local\/tmp\/palmo-[0-9a-f]{16}\.apk$/);
    expect(Buffer.from(writtenFiles[0]?.bytes ?? [])).toEqual(payload);
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(shellCommands).toEqual([
      `'pm' 'install' '-r' '${remotePath}'`,
      `'rm' '-f' '${remotePath}'`,
    ]);

    // Failure path: pm install throws, rm -f MUST still execute in finally.
    shellCommands.length = 0;
    failInstall = true;
    await expect(transport.installApk("PIX-001", apkPath)).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
    });
    expect(shellCommands).toHaveLength(2);
    expect(shellCommands[0]).toContain("'pm' 'install' '-r'");
    expect(shellCommands[1]).toContain("'rm' '-f' '/data/local/tmp/palmo-");

    await transport.close();
  });

  it("TangoAdbTransport.installApk bounds hung sync.dispose(), closes file handle, cleans up remote APK, and keeps serial queue unblocked", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "hung-dispose.apk");
    writeFileSync(apkPath, Buffer.from("PK\x03\x04dispose-hang-test"));

    const shellCommands: string[] = [];
    let sessionCount = 0;

    const makeSession = (): AdbSessionLike => {
      sessionCount += 1;
      const syncMock: AdbSyncLike = {
        write: vi.fn(async (opts: AdbSyncWriteOptions) => {
          const reader = opts.file.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
          reader.releaseLock();
        }),
        // Intentionally never resolves!
        dispose: vi.fn(() => new Promise<void>(() => undefined)),
      };

      return {
        disconnected: new Promise<void>(() => undefined),
        subprocess: {
          shellProtocol: {
            isSupported: true,
            spawn: vi.fn(async (command: string | readonly string[]) => {
              const cmd = Array.isArray(command) ? command.join(" ") : command;
              shellCommands.push(cmd);
              return {
                stdout: makeShellStream(cmd.includes("'pm' 'install'") ? "Success\n" : "ok\n"),
                stderr: makeShellStream(""),
                exited: Promise.resolve(0),
                kill: vi.fn(async () => undefined),
              } as unknown as ReturnType<
                NonNullable<AdbSessionLike["subprocess"]["shellProtocol"]>["spawn"]
              > extends Promise<infer P>
                ? P
                : never;
            }),
          },
          noneProtocol: {
            spawn: vi.fn(),
          },
        },
        sync: vi.fn(async () => syncMock),
        close: vi.fn(async () => undefined),
      };
    };

    const client: AdbServerClientLike = {
      getDevices: vi.fn(async () => [] as AdbServerClient.Device[]),
      createAdb: vi.fn(async () => makeSession()),
    };

    const transport = new TangoAdbTransport({ client });

    // Small timeoutMs bounds sync.dispose() wait tightly so install completes without hanging.
    const installRes = await transport.installApk("PIX-001", apkPath, { timeoutMs: 200 });
    expect(installRes.stdout).toBe("Success\n");
    expect(shellCommands).toHaveLength(2);
    expect(shellCommands[0]).toContain("'pm' 'install' '-r'");
    expect(shellCommands[1]).toContain("'rm' '-f' '/data/local/tmp/palmo-");

    // Local APK file handle was closed independently (can be removed immediately on Windows)
    rmSync(apkPath);

    // Serial queue is NOT deadlocked and wedged session was evicted for the next command
    const followUp = await transport.shell("PIX-001", ["echo", "alive"]);
    expect(followUp.stdout).toBe("ok\n");
    expect(sessionCount).toBeGreaterThanOrEqual(2);

    await transport.close();
  });

  it("TangoAdbTransport.installApk enforces timeout during adb.sync() open and during upload with cleanup", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "timeout.apk");
    writeFileSync(apkPath, Buffer.from("PK\x03\x04timeout-test"));

    const shellCommands: string[] = [];

    // Case 1: adb.sync() hangs -> INSTALL_TIMEOUT without calling rm -f
    const hungSyncOpenSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: { isSupported: true, spawn: vi.fn() },
        noneProtocol: { spawn: vi.fn() },
      },
      sync: vi.fn(() => new Promise<AdbSyncLike>(() => undefined)),
      close: vi.fn(async () => undefined),
    };
    const transportOpenTimeout = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [] as AdbServerClient.Device[]),
        createAdb: vi.fn(async () => hungSyncOpenSession),
      },
    });

    await expect(
      transportOpenTimeout.installApk("PIX-001", apkPath, { timeoutMs: 40 }),
    ).rejects.toMatchObject({
      code: "INSTALL_TIMEOUT",
      retryable: true,
    });
    await transportOpenTimeout.close();

    // Case 2: sync.write() hangs -> INSTALL_TIMEOUT + rm -f cleanup in finally
    const disposeSpy = vi.fn(async () => undefined);
    const hungWriteSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command: string | readonly string[]) => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            shellCommands.push(cmd);
            return {
              stdout: makeShellStream(""),
              stderr: makeShellStream(""),
              exited: Promise.resolve(0),
              kill: vi.fn(async () => undefined),
            } as unknown as ReturnType<
              NonNullable<AdbSessionLike["subprocess"]["shellProtocol"]>["spawn"]
            > extends Promise<infer P>
              ? P
              : never;
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      sync: vi.fn(async () => ({
        write: vi.fn(() => new Promise<void>(() => undefined)),
        dispose: disposeSpy,
      })),
      close: vi.fn(async () => undefined),
    };
    const transportWriteTimeout = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [] as AdbServerClient.Device[]),
        createAdb: vi.fn(async () => hungWriteSession),
      },
    });

    await expect(
      transportWriteTimeout.installApk("PIX-001", apkPath, { timeoutMs: 40 }),
    ).rejects.toMatchObject({
      code: "INSTALL_TIMEOUT",
      retryable: true,
    });
    expect(disposeSpy).toHaveBeenCalled();
    expect(shellCommands).toHaveLength(1);
    expect(shellCommands[0]).toContain("'rm' '-f' '/data/local/tmp/palmo-");
    await transportWriteTimeout.close();
  });
});

describe("launchApp, stopApp, and openUrl", () => {
  it("launches app by resolving activity and starting it inside enqueue", async () => {
    const commands: string[] = [];
    const { transport, enqueueSpy } = makeMockTransport({
      shellImpl: (_serial, cmd) => {
        commands.push(cmd);
        if (cmd.includes("'resolve-activity'")) {
          return {
            stdout: "priority=0\ncom.example.app/.MainActivity\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: "Starting: Intent { cmp=com.example.app/.MainActivity }\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
    });

    const result = await launchApp(transport, undefined, "com.example.app");
    expect(result).toEqual({
      serial: "PIX-001",
      packageName: "com.example.app",
      component: "com.example.app/.MainActivity",
      launched: true,
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(commands).toEqual([
      "'cmd' 'package' 'resolve-activity' '--brief' 'com.example.app'",
      "'am' 'start' '-n' 'com.example.app/.MainActivity'",
    ]);
  });

  it("rejects invalid package names and apps without launchable activity", async () => {
    const { transport, shellSpy } = makeMockTransport({
      shellImpl: () => ({ stdout: "No activity found\n", stderr: "", exitCode: 0, truncated: false }),
    });

    await expect(launchApp(transport, undefined, "com.bad;rm -rf /")).rejects.toMatchObject({
      code: "INVALID_PACKAGE_NAME",
    });
    expect(shellSpy).not.toHaveBeenCalled();

    await expect(launchApp(transport, undefined, "com.example.serviceonly")).rejects.toMatchObject({
      code: "APP_LAUNCH_FAILED",
    });
  });

  it("force-stops app safely inside enqueue and validates package name", async () => {
    const { transport, shellSpy, enqueueSpy } = makeMockTransport();

    await expect(stopApp(transport, undefined, "../evil")).rejects.toMatchObject({
      code: "INVALID_PACKAGE_NAME",
    });
    expect(shellSpy).not.toHaveBeenCalled();

    const res = await stopApp(transport, undefined, "com.example.app");
    expect(res).toEqual({
      serial: "PIX-001",
      packageName: "com.example.app",
      stopped: true,
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(shellSpy).toHaveBeenCalledWith(
      "PIX-001",
      "'am' 'force-stop' 'com.example.app'",
      {},
    );
  });

  it("allows http(s) URLs with POSIX escaping and blocks dangerous schemes before ADB", async () => {
    const { transport, shellSpy, enqueueSpy } = makeMockTransport({
      shellImpl: () => ({
        stdout: "Starting: Intent { act=android.intent.action.VIEW }\n",
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    const blockedUrls = [
      "tel:+5511999999999",
      "sms:+5511999999999",
      "ussd:*#06#",
      "*#06#",
      "intent://scan/#Intent;scheme=zxing;end",
      "file:///etc/passwd",
      "content://contacts/people",
      "javascript:alert(1)",
    ];

    for (const bad of blockedUrls) {
      await expect(openUrl(transport, undefined, bad)).rejects.toMatchObject({
        code: "UNSAFE_URL",
        retryable: false,
      });
    }
    expect(shellSpy).not.toHaveBeenCalled();

    const res = await openUrl(transport, undefined, "https://example.com/path?a=1&b=2");
    expect(res).toEqual({
      serial: "PIX-001",
      url: "https://example.com/path?a=1&b=2",
      opened: true,
    });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(shellSpy).toHaveBeenCalledWith(
      "PIX-001",
      "'am' 'start' '-a' 'android.intent.action.VIEW' '-d' 'https://example.com/path?a=1&b=2'",
      {},
    );
  });

  it("accepts benign AOSP am start warnings (with/without period, exitCode 0 or null) in launchApp and openUrl", async () => {
    const benignWarnings = [
      "Warning: Activity not started, its current task has been brought to the front",
      "Warning: Activity not started, its current task has been brought to the front.",
      "Warning: Activity not started, intent has been delivered to currently running top-most instance",
      "Warning: Activity not started, intent has been delivered to currently running top-most instance.",
    ] as const;

    for (const warning of benignWarnings) {
      for (const exitCode of [0, null] as const) {
        const launchMock = makeMockTransport({
          shellImpl: (_serial, cmd) => {
            if (cmd.includes("'resolve-activity'")) {
              return {
                stdout: "priority=0\ncom.example.app/.MainActivity\n",
                stderr: "",
                exitCode: 0,
                truncated: false,
              };
            }
            return {
              stdout: "Starting: Intent { cmp=com.example.app/.MainActivity }\r\n",
              stderr: `${warning}\r\n`,
              exitCode,
              truncated: false,
            };
          },
        });

        await expect(launchApp(launchMock.transport, undefined, "com.example.app")).resolves.toEqual({
          serial: "PIX-001",
          packageName: "com.example.app",
          component: "com.example.app/.MainActivity",
          launched: true,
        });

        const urlMock = makeMockTransport({
          shellImpl: () => ({
            stdout: "Starting: Intent { act=android.intent.action.VIEW dat=https://example.com/ }\r\n",
            stderr: `${warning}\n`,
            exitCode,
            truncated: false,
          }),
        });

        await expect(openUrl(urlMock.transport, undefined, "https://example.com/")).resolves.toEqual({
          serial: "PIX-001",
          url: "https://example.com/",
          opened: true,
        });
      }
    }

    // Also allow benign warning emitted on stdout (e.g. legacy shell protocol with exitCode=null)
    const stdoutWarnMock = makeMockTransport({
      shellImpl: () => ({
        stdout: [
          "Starting: Intent { act=android.intent.action.VIEW dat=https://example.com/ }",
          "Warning: Activity not started, its current task has been brought to the front",
        ].join("\r\n"),
        stderr: "",
        exitCode: null,
        truncated: false,
      }),
    });
    await expect(openUrl(stdoutWarnMock.transport, undefined, "https://example.com/")).resolves.toMatchObject({
      opened: true,
    });

    // Positive regressions: error-like tokens inside dat=, cmp=, or pkg= of Starting: Intent { ... } must NOT false-positive
    const benign = "Warning: Activity not started, its current task has been brought to the front";
    const safeIntentLines: readonly {
      readonly pkg: string;
      readonly component: string;
      readonly url: string;
      readonly stdout: string;
    }[] = [
      {
        pkg: "com.securityexception.app",
        component: "com.securityexception.app/.Main",
        url: "https://example.org/a;Failure",
        stdout: "Starting: Intent { dat=https://example.org/a;Failure }\n",
      },
      {
        pkg: "com.securityexception.app",
        component: "com.securityexception.app/.Main",
        url: "https://example.org/Error:test?e=Exception",
        stdout: "Starting: Intent { act=android.intent.action.VIEW dat=https://example.org/Error:test?e=Exception }\n",
      },
      {
        pkg: "com.securityexception.app",
        component: "com.securityexception.app/.Main",
        url: "https://example.org/docs",
        stdout: "Starting: Intent { pkg=com.securityexception.app cmp=com.securityexception.app/.Main }\n",
      },
    ];

    for (const tc of safeIntentLines) {
      for (const stderr of ["", `${benign}\n`]) {
        const launchSafeMock = makeMockTransport({
          shellImpl: (_serial, cmd) => {
            if (cmd.includes("'resolve-activity'")) {
              return {
                stdout: `priority=0\n${tc.component}\n`,
                stderr: "",
                exitCode: 0,
                truncated: false,
              };
            }
            return {
              stdout: tc.stdout,
              stderr,
              exitCode: 0,
              truncated: false,
            };
          },
        });
        await expect(launchApp(launchSafeMock.transport, undefined, tc.pkg)).resolves.toEqual({
          serial: "PIX-001",
          packageName: tc.pkg,
          component: tc.component,
          launched: true,
        });

        const urlSafeMock = makeMockTransport({
          shellImpl: () => ({
            stdout: tc.stdout,
            stderr,
            exitCode: 0,
            truncated: false,
          }),
        });
        await expect(openUrl(urlSafeMock.transport, undefined, tc.url)).resolves.toEqual({
          serial: "PIX-001",
          url: tc.url,
          opened: true,
        });
      }
    }
  });

  it("rejects unknown warnings, mixed stderr, non-zero exitCode, missing Starting: Intent, or stdout errors in launchApp and openUrl", async () => {
    const benign = "Warning: Activity not started, its current task has been brought to the front";
    const startLine = "Starting: Intent { cmp=com.example.app/.MainActivity }\n";

    const failingCases: readonly { label: string; result: ShellExecResult }[] = [
      {
        label: "unknown Warning in stderr",
        result: {
          stdout: startLine,
          stderr: "Warning: Activity not started because the current activity is being kept for the user.\n",
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "benign warning mixed with another stderr line",
        result: {
          stdout: startLine,
          stderr: `${benign}\r\nUnexpected extra stderr line\r\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "non-zero exitCode with benign warning and Starting: Intent",
        result: {
          stdout: startLine,
          stderr: `${benign}\n`,
          exitCode: 1,
          truncated: false,
        },
      },
      {
        label: "stdout contains Error: alongside benign warning",
        result: {
          stdout: `${startLine}Error: Activity class does not exist.\n`,
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "stdout contains prefixed am: Error: alongside benign warning",
        result: {
          stdout: `${startLine}am: Error: launch failed\n`,
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "stdout contains bracket-prefixed [am]Error: alongside benign warning",
        result: {
          stdout: `${startLine}[am]Error: launch failed\n`,
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "stdout contains Error: on the Starting: Intent line itself outside dat=/cmp=",
        result: {
          stdout: "Starting: Intent { dat=https://example.org/a } Error: launch failed\n",
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "stdout contains prefixed unknown Warning: alongside benign warning",
        result: {
          stdout: `${startLine}am: Warning: unexpected state\n`,
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "stdout contains SecurityException alongside benign warning",
        result: {
          stdout: `${startLine}java.lang.SecurityException: Permission Denial\n`,
          stderr: `${benign}\n`,
          exitCode: null,
          truncated: false,
        },
      },
      {
        label: "stdout omits Starting: Intent alongside benign warning",
        result: {
          stdout: "",
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: false,
        },
      },
      {
        label: "exitCode null without Starting: Intent",
        result: {
          stdout: "Status: ok\n",
          stderr: "",
          exitCode: null,
          truncated: false,
        },
      },
      {
        label: "truncated output with benign warning",
        result: {
          stdout: startLine,
          stderr: `${benign}\n`,
          exitCode: 0,
          truncated: true,
        },
      },
    ];

    for (const tc of failingCases) {
      const launchMock = makeMockTransport({
        shellImpl: (_serial, cmd) => {
          if (cmd.includes("'resolve-activity'")) {
            return {
              stdout: "priority=0\ncom.example.app/.MainActivity\n",
              stderr: "",
              exitCode: 0,
              truncated: false,
            };
          }
          return tc.result;
        },
      });
      await expect(
        launchApp(launchMock.transport, undefined, "com.example.app"),
        `launchApp should reject: ${tc.label}`,
      ).rejects.toMatchObject({
        code: "APP_LAUNCH_FAILED",
      });

      const urlMock = makeMockTransport({
        shellImpl: () => tc.result,
      });
      await expect(
        openUrl(urlMock.transport, undefined, "https://example.com/"),
        `openUrl should reject: ${tc.label}`,
      ).rejects.toMatchObject({
        code: "OPEN_URL_FAILED",
      });
    }

    // assertShellSucceeded for stop/list remains strict and still rejects benign am start warnings on stderr
    const stopWarnMock = makeMockTransport({
      shellImpl: () => ({
        stdout: "",
        stderr: `${benign}\n`,
        exitCode: 0,
        truncated: false,
      }),
    });
    await expect(stopApp(stopWarnMock.transport, undefined, "com.example.app")).rejects.toMatchObject({
      code: "APP_STOP_FAILED",
    });
  });
});

describe("fuzzy app resolver & cache (Phase 3)", () => {
  const sampleApps = [
    {
      packageName: "br.com.brainweb.ifood",
      codePath: "/data/app/~~abc==/br.com.brainweb.ifood-xyz==/base.apk",
      isSystemPath: false,
    },
    {
      packageName: "br.com.brainweb.ifood.driver",
      codePath: "/data/app/~~abc==/br.com.brainweb.ifood.driver-xyz==/base.apk",
      isSystemPath: false,
    },
    {
      packageName: "com.spotify.music",
      codePath: "/data/app/~~abc==/com.spotify.music-xyz==/base.apk",
      isSystemPath: false,
    },
    {
      packageName: "com.oem.calc",
      codePath: "/system/app/Calculator/Calculator.apk",
      isSystemPath: true,
    },
    {
      packageName: "com.foo.bank",
      codePath: "/data/app/~~abc==/com.foo.bank-xyz==/base.apk",
      isSystemPath: false,
    },
    {
      packageName: "com.bar.bank",
      codePath: "/data/app/~~abc==/com.bar.bank-xyz==/base.apk",
      isSystemPath: false,
    },
    {
      packageName: "com.whatsapp",
      codePath: "/data/app/~~abc==/com.whatsapp-xyz==/base.apk",
      isSystemPath: false,
    },
  ] as const;

  it("matches case-insensitively with diacritic normalization and ranks exact/last segment higher", () => {
    expect(matchInstalledAppByQuery(sampleApps, "Ifóod").app.packageName).toBe(
      "br.com.brainweb.ifood",
    );
    expect(matchInstalledAppByQuery(sampleApps, "spotify music").app.packageName).toBe(
      "com.spotify.music",
    );
    expect(matchInstalledAppByQuery(sampleApps, "Calculator").app.packageName).toBe(
      "com.oem.calc",
    );
    expect(matchInstalledAppByQuery(sampleApps, "com.whatsapp").app.packageName).toBe(
      "com.whatsapp",
    );
  });

  it("fails closed with AMBIGUOUS_APP_QUERY listing sorted candidates and APP_NOT_FOUND when missing", () => {
    expect(() => matchInstalledAppByQuery(sampleApps, "bank")).toThrowError(
      expect.objectContaining({
        code: "AMBIGUOUS_APP_QUERY",
        retryable: false,
        message: expect.stringContaining("com.bar.bank, com.foo.bank"),
      }),
    );

    expect(() => matchInstalledAppByQuery(sampleApps, "nonexistentapp")).toThrowError(
      expect.objectContaining({
        code: "APP_NOT_FOUND",
        retryable: false,
      }),
    );
  });

  it("caches pm list packages per transport+serial for 5 minutes and invalidates on expiry or explicit clear", async () => {
    let nowMs = 1_000;
    const pmOutput = [
      "package:/data/app/~~abc==/br.com.brainweb.ifood-xyz==/base.apk=br.com.brainweb.ifood",
      "package:/data/app/~~abc==/com.spotify.music-xyz==/base.apk=com.spotify.music",
    ].join("\n");
    const mock = makeMockTransport({
      shellImpl: () => ({ stdout: pmOutput, stderr: "", exitCode: 0, truncated: false }),
    });

    const first = await resolveAppPackageByQuery(mock.transport, "PIX-001", "iFood", {
      now: () => nowMs,
    });
    expect(first).toMatchObject({
      serial: "PIX-001",
      packageName: "br.com.brainweb.ifood",
      cached: false,
    });
    expect(mock.shellSpy).toHaveBeenCalledTimes(1);

    nowMs += 60_000; // 1 min later -> still warm
    const second = await resolveAppPackageByQuery(mock.transport, "PIX-001", "Spotify", {
      now: () => nowMs,
    });
    expect(second).toMatchObject({
      serial: "PIX-001",
      packageName: "com.spotify.music",
      cached: true,
    });
    expect(mock.shellSpy).toHaveBeenCalledTimes(1);

    nowMs += 5 * 60_000; // past 5-min TTL -> refreshes
    const third = await resolveAppPackageByQuery(mock.transport, "PIX-001", "iFood", {
      now: () => nowMs,
    });
    expect(third.cached).toBe(false);
    expect(mock.shellSpy).toHaveBeenCalledTimes(2);

    invalidateAppResolveCache(mock.transport, "PIX-001");
    const fourth = await resolveAppPackageByQuery(mock.transport, "PIX-001", "iFood", {
      now: () => nowMs,
    });
    expect(fourth.cached).toBe(false);
    expect(mock.shellSpy).toHaveBeenCalledTimes(3);
  });

  it("ignores base.apk and split_*.apk stems when scoring", () => {
    const apps = [
      {
        packageName: "com.example.alpha",
        codePath: "/data/app/~~abc==/com.example.alpha-1/base.apk",
        isSystemPath: false,
      },
      {
        packageName: "com.example.beta",
        codePath: "/data/app/~~abc==/com.example.beta-1/split_config.arm64.apk",
        isSystemPath: false,
      },
    ];
    expect(() => matchInstalledAppByQuery(apps, "base")).toThrowError(
      expect.objectContaining({ code: "APP_NOT_FOUND" }),
    );
    expect(() => matchInstalledAppByQuery(apps, "split")).toThrowError(
      expect.objectContaining({ code: "APP_NOT_FOUND" }),
    );
  });

  it("does not match partial word prefix/substring like 'Drive' against com.ubercab.driver", () => {
    const apps = [
      {
        packageName: "com.ubercab.driver",
        codePath: "/data/app/~~abc==/com.ubercab.driver-1/base.apk",
        isSystemPath: false,
      },
      {
        packageName: "com.example.sitemap",
        codePath: "/data/app/~~abc==/com.example.sitemap-1/base.apk",
        isSystemPath: false,
      },
    ];
    expect(() => matchInstalledAppByQuery(apps, "Drive")).toThrowError(
      expect.objectContaining({ code: "APP_NOT_FOUND" }),
    );
    expect(() => matchInstalledAppByQuery(apps, "Map")).toThrowError(
      expect.objectContaining({ code: "APP_NOT_FOUND" }),
    );

    const withDrive = [
      ...apps,
      {
        packageName: "com.google.android.apps.drive",
        codePath: "/data/app/~~abc==/com.google.android.apps.drive-1/base.apk",
        isSystemPath: false,
      },
    ];
    expect(matchInstalledAppByQuery(withDrive, "Drive").app.packageName).toBe(
      "com.google.android.apps.drive",
    );
  });

  it("demotes generic package and APK segments below real app name segment score (800)", () => {
    const genericSegments = ["app", "mobile", "android", "com", "net", "org", "client"] as const;
    for (const seg of genericSegments) {
      const pkgScore = scoreAppMatch(
        {
          packageName: `vendor.${seg}.wallet`,
          codePath: `/data/app/vendor.${seg}.wallet-1/base.apk`,
          isSystemPath: false,
        },
        seg,
      );
      const apkScore = scoreAppMatch(
        {
          packageName: "vendor.custom.wallet",
          codePath: `/system/app/${seg}_Wallet/${seg}_Wallet.apk`,
          isSystemPath: true,
        },
        seg,
      );
      expect(pkgScore, `generic segment "${seg}"`).toBe(400);
      expect(pkgScore, `generic segment "${seg}" < 800`).toBeLessThan(800);
      expect(apkScore, `generic apk token "${seg}"`).toBe(350);
      expect(apkScore, `generic apk token "${seg}" < pkgScore`).toBeLessThan(pkgScore);
    }

    const realNameScore = scoreAppMatch(
      {
        packageName: "br.com.brainweb.ifood.driver",
        codePath: "/data/app/br.com.brainweb.ifood.driver-1/base.apk",
        isSystemPath: false,
      },
      "ifood",
    );
    expect(realNameScore).toBe(800);
  });

  it("invalidates resolve cache after installApp, launchApp failures, and explicit serial/global clears", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "sample.apk");
    writeFileSync(apkPath, "apk-bytes");

    let failLaunch = false;
    let launchMode: "no-activity" | "am-start-error" = "no-activity";
    const pmOutput = "package:/data/app/com.example.alpha-1/base.apk=com.example.alpha\n";
    const mock = makeMockTransport({
      devices: [
        { serial: "SER-A", state: "device" },
        { serial: "SER-B", state: "device" },
      ],
      shellImpl: (_serial, cmd) => {
        if (cmd.includes("'list'") && cmd.includes("'packages'")) {
          return { stdout: pmOutput, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'resolve-activity'")) {
          return failLaunch && launchMode === "no-activity"
            ? { stdout: "No activity found\n", stderr: "", exitCode: 0, truncated: false }
            : { stdout: "com.example.alpha/.MainActivity\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'am'") && cmd.includes("'start'")) {
          return failLaunch && launchMode === "am-start-error"
            ? { stdout: "Error: Activity class does not exist.\n", stderr: "", exitCode: 0, truncated: false }
            : { stdout: "Starting: Intent { cmp=com.example.alpha/.MainActivity }\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
      installApkImpl: () => ({ stdout: "Success\n", stderr: "", exitCode: 0, truncated: false }),
    });

    const now = () => 10_000;
    // Warm caches for both serials
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-B", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(true);

    // installApp invalidates SER-A only
    await installApp(mock.transport, "SER-A", apkPath);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-B", "alpha", { now })).cached).toBe(true);

    // launchApp failure (no launchable activity) invalidates SER-A only
    failLaunch = true;
    launchMode = "no-activity";
    await expect(launchApp(mock.transport, "SER-A", "com.example.alpha")).rejects.toMatchObject({
      code: "APP_LAUNCH_FAILED",
    });
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-B", "alpha", { now })).cached).toBe(true);

    // launchApp failure (am start error) invalidates SER-A only
    launchMode = "am-start-error";
    await expect(launchApp(mock.transport, "SER-A", "com.example.alpha")).rejects.toMatchObject({
      code: "APP_LAUNCH_FAILED",
    });
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-B", "alpha", { now })).cached).toBe(true);

    // Explicit global clear invalidates both serials
    invalidateAppResolveCache(mock.transport);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-A", "alpha", { now })).cached).toBe(false);
    expect((await resolveAppPackageByQuery(mock.transport, "SER-B", "alpha", { now })).cached).toBe(false);
  });
});
