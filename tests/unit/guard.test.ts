import { mockGuardShell, withGuardDumps } from "../helpers/guard-mock.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

import type { AdbTransport, ShellExecResult } from "../../src/core/adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  assertMutablePackage,
  assertPrivacySafeCommand,
  assertUiAllowed,
  buildUiWindowContext,
  checkUiAccess,
  isForceStrictEnabled,
  isProtectedPackage,
  isGuardedCrossPackageTransitionAllowed,
  isSamePackageUiTransitionAllowed,
  isSensitivePackage,
  loadOemProtectedPolicy,
  loadSensitiveAppsPolicy,
  matchesPackagePattern,
  parseActivitiesDump,
  parseWindowsDump,
} from "../../src/core/guard/guard.js";
import {
  getDefaultPolicyPath,
  SCRCPY_SERVER_FILENAME,
  resolvePalmoDataDir,
  resolveScrcpyServerCachePath,
} from "../../src/core/paths.js";
import { PalmoError } from "../../src/core/types.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-guard-test-"));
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

const SAFE_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{123 #10 type=standard A=10123:com.example.notes}
      mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
      * Hist #0: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
        mVisibleRequested=true mVisible=true
        state=RESUMED
      * Hist #1: ActivityRecord{def456 u0 com.nu.production/.MainActivity t9}
        mVisibleRequested=false mVisible=false
        state=STOPPED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

const SAFE_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{111 u0 StatusBar}:
    mOwnerUid=10042 package=com.android.systemui
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillx84) fl=0x81840048 pfl=0x00002000}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  Window #2 Window{333 u0 KeyguardScrim}:
    mOwnerUid=10042 package=com.android.systemui
    mViewVisibility=0x8 mHasSurface=false isOnScreen=false isVisible=false
  Window #3 Window{444 u0 com.nu.production/com.nu.production.MainActivity}:
    mOwnerUid=10200 package=com.nu.production
    mViewVisibility=0x8 mHasSurface=false isOnScreen=false isVisible=false
    mAttrs={(0,0)(fillxfill) fl=FLAG_SECURE}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

function makeMockTransport(
  handler: (command: string) => Promise<ShellExecResult> | ShellExecResult,
): { readonly transport: AdbTransport; readonly shellSpy: ReturnType<typeof vi.fn> } {
  const shellSpy = vi.fn(async (_serial: string, command: string | readonly string[]) => {
    const cmd = Array.isArray(command) ? command.join(" ") : command;
    return mockGuardShell(cmd, handler);
  });

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => [{ serial: "DEV-1", state: "device" as const }]),
    shell: shellSpy,
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: vi.fn(async (_serial, task) => task()),
  };

  return { transport, shellSpy };
}

describe("resolvePalmoDataDir", () => {
  it("uses PALMO_DATA_DIR override when present", () => {
    const winDir = resolvePalmoDataDir(
      { PALMO_DATA_DIR: "C:\\Custom\\PalmoData" },
      { platform: "win32" },
    );
    expect(winDir).toBe("C:\\Custom\\PalmoData");

    const posixDir = resolvePalmoDataDir(
      { PALMO_DATA_DIR: "/tmp/palmo-data" },
      { platform: "linux" },
    );
    expect(posixDir).toBe("/tmp/palmo-data");
  });

  it("falls back to %LOCALAPPDATA%/palmo on Windows and ~/.local/share/palmo on POSIX", () => {
    expect(
      resolvePalmoDataDir(
        { LOCALAPPDATA: "X:\\sandbox\\profile\\AppData\\Local" },
        { platform: "win32" },
      ),
    ).toBe("X:\\sandbox\\profile\\AppData\\Local\\palmo");

    expect(
      resolvePalmoDataDir(
        { USERPROFILE: "X:\\sandbox\\profile" },
        { platform: "win32" },
      ),
    ).toBe("X:\\sandbox\\profile\\AppData\\Local\\palmo");

    expect(
      resolvePalmoDataDir({ HOME: "/home/alice" }, { platform: "linux" }),
    ).toBe("/home/alice/.local/share/palmo");
  });

  it("rejects NUL bytes in environment paths", () => {
    expect(() =>
      resolvePalmoDataDir({ PALMO_DATA_DIR: "/tmp/bad\0path" }, { platform: "linux" }),
    ).toThrowError(PalmoError);
  });

  it("resolves scrcpy-server cache path under <dataDir>/bin/scrcpy-server-v3.3.4", () => {
    expect(
      resolveScrcpyServerCachePath(
        { PALMO_DATA_DIR: "C:\\Custom\\PalmoData" },
        { platform: "win32" },
      ),
    ).toBe(`C:\\Custom\\PalmoData\\bin\\${SCRCPY_SERVER_FILENAME}`);

    expect(
      resolveScrcpyServerCachePath({ HOME: "/home/alice" }, { platform: "linux" }),
    ).toBe(`/home/alice/.local/share/palmo/bin/${SCRCPY_SERVER_FILENAME}`);

    expect(
      resolveScrcpyServerCachePath("/var/lib/palmo-svc/data", { platform: "linux" }),
    ).toBe(`/var/lib/palmo-svc/data/bin/${SCRCPY_SERVER_FILENAME}`);

    expect(() =>
      resolveScrcpyServerCachePath("   ", { platform: "linux" }),
    ).toThrowError(PalmoError);

    expect(() =>
      resolveScrcpyServerCachePath("/tmp/bad\0dir", { platform: "linux" }),
    ).toThrowError(PalmoError);
  });
});

describe("policy loading and anti-bootloop protection", () => {
  it("loads and validates default bundled YAML policies", () => {
    const oemPolicy = loadOemProtectedPolicy();
    expect(oemPolicy.version).toBe(1);
    expect(oemPolicy.common).toContain("android");
    expect(oemPolicy.common).toContain("com.android.systemui");
    expect(oemPolicy.oems.samsung).toContain("com.samsung.android.lool");
    expect(oemPolicy.oems.xiaomi).toContain("com.miui.securitycenter");
    expect(oemPolicy.oems.xiaomi).toContain("com.mi.android.globallauncher");
    expect(oemPolicy.oems.oplus).toContain("com.oplus.exsystemservice");
    expect(oemPolicy.oems.oplus).toContain("com.oneplus.security");

    // Raw YAML hygiene: zero duplicate entries across common and every OEM section,
    // plus all AOSP and com.google.android.* critical equivalents present.
    const rawOemYaml = parseYaml(
      readFileSync(getDefaultPolicyPath("oem-protected.yaml"), "utf8"),
    ) as {
      common: string[];
      oems: Record<string, string[]>;
    };
    expect(new Set(rawOemYaml.common).size).toBe(rawOemYaml.common.length);
    for (const patterns of Object.values(rawOemYaml.oems)) {
      expect(new Set(patterns).size).toBe(patterns.length);
    }
    for (const expectedCommon of [
      "com.android.webview",
      "com.google.android.webview",
      "com.android.networkstack*",
      "com.google.android.networkstack*",
      "com.android.captiveportallogin",
      "com.google.android.captiveportallogin",
      "com.android.ext.services",
      "com.google.android.ext.services",
      "com.android.wifi.resources",
      "com.google.android.wifi.resources",
      "com.android.inputmethod.latin",
      "com.google.android.inputmethod.latin",
    ]) {
      expect(rawOemYaml.common).toContain(expectedCommon);
    }
    expect(rawOemYaml.oems.xiaomi).toContain("com.mi.android.globallauncher");

    const sensitivePolicy = loadSensitiveAppsPolicy();
    expect(sensitivePolicy.version).toBe(1);
    expect(sensitivePolicy.packages).toContain("com.nu.production");
    expect(sensitivePolicy.packages).toContain("com.venmo");
    expect(sensitivePolicy.packages).toContain("com.squareup.cash");
    expect(sensitivePolicy.packages).toContain("com.wise.android");
    expect(sensitivePolicy.packages).toContain("com.starlingbank.android");
    expect(sensitivePolicy.packages).toContain("com.beemdevelopment.aegis");
    expect(sensitivePolicy.packages).toContain("com.x8bit.bitwarden");
  });

  it("rejects invalid policy YAML files with INVALID_POLICY", () => {
    const dir = createTempDir();
    const badWildcardPath = path.join(dir, "bad-oem.yaml");
    writeFileSync(
      badWildcardPath,
      "version: 1\ncommon:\n  - '*'\noems: {}\n",
      "utf8",
    );

    expect(() => loadOemProtectedPolicy(badWildcardPath)).toThrowError(PalmoError);
    try {
      loadOemProtectedPolicy(badWildcardPath);
    } catch (error) {
      expect(error).toBeInstanceOf(PalmoError);
      expect((error as PalmoError).code).toBe("INVALID_POLICY");
    }

    const emptySensitivePath = path.join(dir, "empty-sensitive.yaml");
    writeFileSync(emptySensitivePath, "version: 1\ncategories: {}\n", "utf8");
    expect(() => loadSensitiveAppsPolicy(emptySensitivePath)).toThrowError(PalmoError);
  });

  it("matches exact packages and simple prefix wildcards", () => {
    expect(matchesPackagePattern("com.android.networkstack", "com.android.networkstack*")).toBe(true);
    expect(
      matchesPackagePattern("com.android.networkstack.tethering", "com.android.networkstack*"),
    ).toBe(true);
    expect(matchesPackagePattern("com.example.other", "com.android.networkstack*")).toBe(false);
    expect(matchesPackagePattern("android", "android")).toBe(true);
  });

  it("blocks AOSP, Samsung, and Xiaomi critical packages and supports OEM scoping", () => {
    expect(isProtectedPackage("android")).toBe(true);
    expect(isProtectedPackage("com.android.systemui")).toBe(true);
    expect(isProtectedPackage("com.android.settings")).toBe(true);
    expect(isProtectedPackage("com.google.android.webview")).toBe(true);
    expect(isProtectedPackage("com.android.chrome")).toBe(true);
    expect(isProtectedPackage("com.android.networkstack.inprocess")).toBe(true);
    expect(isProtectedPackage("com.android.media.swcodec")).toBe(true);

    // Samsung critical packages
    expect(isProtectedPackage("com.samsung.android.lool", "samsung")).toBe(true);
    expect(isProtectedPackage("com.samsung.android.honeyboard", "samsung")).toBe(true);
    // Fail-closed when OEM is unknown/omitted/unrecognized in policy (including custom policy with oems.other: [])
    expect(isProtectedPackage("com.samsung.android.lool")).toBe(true);
    expect(isProtectedPackage("com.samsung.android.lool", "other")).toBe(true);
    expect(isProtectedPackage("com.miui.securitycenter", "unknown")).toBe(true);
    expect(isProtectedPackage("com.miui.securitycenter", "poco")).toBe(true);
    expect(isProtectedPackage("com.miui.securitycenter", "constructor")).toBe(true);
    expect(
      isProtectedPackage("com.miui.securitycenter", "other", {
        policy: {
          version: 1,
          common: ["android"],
          oems: { other: [], xiaomi: ["com.miui.securitycenter"] },
        },
      }),
    ).toBe(true);
    expect(() => assertMutablePackage("com.miui.securitycenter", "unknown")).toThrowError(
      PalmoError,
    );

    expect(isProtectedPackage("com.samsung.android.fmm", "samsung")).toBe(true);

    // Xiaomi critical packages
    for (const pkg of [
      "com.miui.securitycenter",
      "com.xiaomi.finddevice",
      "com.miui.powerkeeper",
      "com.xiaomi.joyose",
      "com.miui.home",
      "com.mi.android.globallauncher",
      "com.miui.daemon",
    ]) {
      expect(isProtectedPackage(pkg, "xiaomi")).toBe(true);
      expect(isProtectedPackage(pkg)).toBe(true);
    }

    // Specific non-matching OEM scopes out unrelated OEM entries
    expect(isProtectedPackage("com.miui.securitycenter", "samsung")).toBe(false);
    expect(isProtectedPackage("com.example.bloatware", "samsung")).toBe(false);
  });

  it.each([
    ["  Window #4 Window{def u0 com.example.notes/.MainActivity}:\n    mAttrs={fl=0x1}\n    isVisible=true", "DUMP_PARSE_FAILED", false],
    ["  mCurrentFocus=Window{def u0 com.example.notes/.MainActivity}", "DUMP_PARSE_FAILED", true],
    ["  Display: mDisplayId=0", "DUMP_PARSE_FAILED", true],
    ["  Window #4 Window{def u0 com.example.notes/.Secret}:\n    mAttrs={fl=0x2000}\n    isVisible=true", "FLAG_SECURE_ACTIVE", false],
  ])("blocks unclosed One UI 9 attributes before %s", async (boundary, reason, checkClosedAllowed) => {
    const safeVisibleWindow = `  Window #2 Window{111 u0 com.example.notes/.MainActivity}:
    mAttrs={(0,0)(fillxfill) fl=81810100}
    mViewVisibility=0x0 isOnScreen=true isVisible=true`;
    const dump = `WINDOW MANAGER WINDOWS
${safeVisibleWindow}
  Window #3 Window{abc u0 com.example.notes/.CocktailBarService}:
    mAttrs={(0,317)(0x0) ty=2226
      fl=81840108
 dimAmount=0.0 dimDuration=0 naviIconColor=0
    isVisible=false
${boundary}`;
    const { transport } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : dump,
      stderr: "", exitCode: 0, truncated: false,
    }));
    await expect(checkUiAccess(transport, "DEV-1", { mode: "strict" }))
      .resolves.toMatchObject({ allowed: false, reason });

    if (checkClosedAllowed) {
      const closedDump = `WINDOW MANAGER WINDOWS
${safeVisibleWindow}
  Window #3 Window{abc u0 com.example.notes/.CocktailBarService}:
    mAttrs={(0,317)(0x0) ty=2226
      fl=81840108
 dimAmount=0.0 dimDuration=0 naviIconColor=0}
    mViewVisibility=0x8 isOnScreen=false isVisible=false
${boundary}`;
      const closedMock = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : closedDump,
        stderr: "", exitCode: 0, truncated: false,
      }));
      await expect(checkUiAccess(closedMock.transport, "DEV-1", { mode: "strict" }))
        .resolves.toMatchObject({ allowed: true });
    }
  });

  it.each([[false, false], [true, false], [true, true]] as const)(
    "reads One UI 9 LayoutParams across dimAmount (visible=%s, secure=%s)",
    async (visible, secure) => {
      const dump = `WINDOW MANAGER WINDOWS
  Window #3 Window{abc u0 com.example.notes/.CocktailBarService}:
    mDisplayId=0
    mAttrs={(0,317)(0x0) gr=TOP RIGHT CENTER sim={adjust=nothing forwardNavigation} ty=2226 fmt=TRANSPARENT
      ${secure ? "" : "fl=81840108"}
      pfl=10000070
      apr=10
      bhv=1
      frameRateBoostOnTouch=true
      dvrrWindowFrameRateHint=true
 dimAmount=0.0 dimDuration=0 naviIconColor=0
      ${secure ? "fl=FLAG_SECURE" : ""}
      sfl=20000}
    mViewVisibility=${visible ? "0x0" : "0x8"} mHaveFrame=true
    mHasSurface=${visible}
    isOnScreen=${visible}
    isVisible=${visible}
  Window #4 Window{def u0 com.example.notes/.MainActivity}:
    mAttrs={(0,0)(fillxfill) fl=81810100}
    mViewVisibility=0x0 isOnScreen=true isVisible=true
  mCurrentFocus=Window{def u0 com.example.notes/.MainActivity}`;
      expect(parseWindowsDump(dump).windows[0]).toMatchObject({
        visible, hasVisibilityAttrs: true, hasInspectableAttrs: true, hasFlagSecure: secure,
      });
      const { transport } = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : dump,
        stderr: "", exitCode: 0, truncated: false,
      }));
      const result = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
      expect(result.allowed).toBe(!secure);
      if (secure) expect(result.reason).toBe("FLAG_SECURE_ACTIVE");
    },
  );

  it("throws POLICY_BLOCKED in assertMutablePackage for protected packages and INVALID_PACKAGE_NAME for malformed names", () => {
    expect(() => assertMutablePackage("android")).toThrowError(PalmoError);
    expect(() => assertMutablePackage("com.samsung.android.lool", "samsung")).toThrowError(
      PalmoError,
    );
    expect(() => assertMutablePackage("com.android.networkstack.tethering")).toThrowError(
      PalmoError,
    );

    expect(() => assertMutablePackage("com.miui.securitycenter", "xiaomi")).toThrowError(
      expect.objectContaining({ code: "POLICY_BLOCKED", retryable: false }),
    );
    expect(() => assertMutablePackage("com.bad;rm -rf /")).toThrowError(
      expect.objectContaining({ code: "INVALID_PACKAGE_NAME" }),
    );

    expect(assertMutablePackage("com.example.optionalapp", "samsung")).toBe(
      "com.example.optionalapp",
    );
  });

  it("matches sensitive apps including wildcard patterns and custom overrides", () => {
    expect(isSensitivePackage("com.nu.production")).toBe(true);
    expect(isSensitivePackage("com.samsung.android.samsungpassautofill")).toBe(true);
    expect(isSensitivePackage("com.example.notes")).toBe(false);
    expect(
      isSensitivePackage("com.custom.bank", { extraSensitive: ["com.custom.bank"] }),
    ).toBe(true);
  });
});

describe("checkUiAccess and assertUiAllowed (strict vs open, fail-closed)", () => {
  it("allows immediately in open mode without querying dumpsys", async () => {
    const { transport, shellSpy } = makeMockTransport(() => ({
      stdout: "",
      stderr: "",
      exitCode: 1,
      truncated: false,
    }));

    const result = await checkUiAccess(transport, "DEV-1", {
      mode: "open",
      lockUiByDefault: true,
    });
    expect(result.allowed).toBe(true);
    expect(result.mode).toBe("open");
    expect(shellSpy).not.toHaveBeenCalled();
  });

  it("enforces lockUiByDefault in strict mode unless allowUi is explicitly true", async () => {
    const { transport, shellSpy } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const blocked = await checkUiAccess(transport, "DEV-1", {
      mode: "strict",
      lockUiByDefault: true,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("UI_LOCKED_BY_DEFAULT");
    expect(shellSpy).not.toHaveBeenCalled();

    await expect(
      assertUiAllowed(transport, "DEV-1", { mode: "strict", lockUiByDefault: true }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });

    const allowed = await assertUiAllowed(transport, "DEV-1", {
      mode: "strict",
      lockUiByDefault: true,
      allowUi: true,
    });
    expect(allowed.allowed).toBe(true);
    expect(shellSpy).toHaveBeenCalledTimes(1);
  });

  it("allows clean non-sensitive foreground screen even with hidden background sensitive app and privateFlags", async () => {
    const { transport } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const result = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
    expect(result.allowed).toBe(true);
    expect(result.reason).toBeUndefined();
    expect(result.visiblePackages).toContain("com.example.notes");
    expect(result.visiblePackages).not.toContain("com.nu.production");
  });

  it("fails closed with DUMP_PARSE_FAILED on shell error, non-zero exit, truncation, or malformed output", async () => {
    const throwing = makeMockTransport(() => {
      throw new Error("socket closed");
    });
    const resThrow = await checkUiAccess(throwing.transport, "DEV-1", { mode: "strict" });
    expect(resThrow.allowed).toBe(false);
    expect(resThrow.reason).toBe("DUMP_PARSE_FAILED");

    const truncated = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: cmd.includes("windows"),
    }));
    const resTrunc = await checkUiAccess(truncated.transport, "DEV-1", { mode: "strict" });
    expect(resTrunc.allowed).toBe(false);
    expect(resTrunc.reason).toBe("DUMP_PARSE_FAILED");

    const badExit = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "permission denied",
      exitCode: 1,
      truncated: false,
    }));
    const resExit = await checkUiAccess(badExit.transport, "DEV-1", { mode: "strict" });
    expect(resExit.allowed).toBe(false);
    expect(resExit.reason).toBe("DUMP_PARSE_FAILED");

    const garbage = makeMockTransport(() => ({
      stdout: "unexpected android 19 format without markers",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const resGarbage = await checkUiAccess(garbage.transport, "DEV-1", { mode: "strict" });
    expect(resGarbage.allowed).toBe(false);
    expect(resGarbage.reason).toBe("DUMP_PARSE_FAILED");

    const headerOnly = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities")
        ? "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)\n"
        : "WINDOW MANAGER WINDOWS (dumpsys window windows)\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const resHeaderOnly = await checkUiAccess(headerOnly.transport, "DEV-1", { mode: "strict" });
    expect(resHeaderOnly.allowed).toBe(false);
    expect(resHeaderOnly.reason).toBe("DUMP_PARSE_FAILED");

    // Window header without body/attributes must fail-closed even when activities dump is valid
    const bodilessWindow = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities")
        ? SAFE_ACTIVITIES_DUMP
        : "WINDOW MANAGER WINDOWS (dumpsys window windows)\n  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const resBodiless = await checkUiAccess(bodilessWindow.transport, "DEV-1", { mode: "strict" });
    expect(resBodiless.allowed).toBe(false);
    expect(resBodiless.reason).toBe("DUMP_PARSE_FAILED");

    // Window with visibility but missing mAttrs/fl cannot prove absence of FLAG_SECURE
    const missingAttrsWindow = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities")
        ? SAFE_ACTIVITIES_DUMP
        : [
            "WINDOW MANAGER WINDOWS (dumpsys window windows)",
            "  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
            "    package=com.example.notes",
            "    isOnScreen=true isVisible=true",
          ].join("\n"),
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const resMissingAttrs = await checkUiAccess(missingAttrsWindow.transport, "DEV-1", {
      mode: "strict",
    });
    expect(resMissingAttrs.allowed).toBe(false);
    expect(resMissingAttrs.reason).toBe("DUMP_PARSE_FAILED");

    // Empty or truncated mAttrs= / fl= / ty= / fmt= must fail-closed as DUMP_PARSE_FAILED
    for (const malformedAttrsLine of [
      "    isVisible=true mAttrs=",
      "    isVisible=true mAttrs={}",
      "    isVisible=true mAttrs={ty=}",
      "    isVisible=true mAttrs={fmt=}",
      "    isVisible=true mAttrs={ty=BASE_APPLICATION fmt=}",
      "    isVisible=true mAttrs={(0,0)(fillxfill) fl=0x81810100",
      "    isVisible=true mAttrs={(0,0)(fillxfill) fl=}",
      "    isVisible=true fl=",
    ]) {
      const badAttrsTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities")
          ? SAFE_ACTIVITIES_DUMP
          : [
              "WINDOW MANAGER WINDOWS (dumpsys window windows)",
              "  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
              "    package=com.example.notes",
              malformedAttrsLine,
            ].join("\n"),
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const badAttrsRes = await checkUiAccess(badAttrsTransport.transport, "DEV-1", {
        mode: "strict",
      });
      expect(badAttrsRes.allowed).toBe(false);
      expect(badAttrsRes.reason).toBe("DUMP_PARSE_FAILED");
    }
  });

  it("blocks with KEYGUARD_ACTIVE when lockscreen or AOD is active", async () => {
    const lockedActivities = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0:
  mResumedActivity: null
  KeyguardController:
    mKeyguardShowing=true
    mAodShowing=false
`;
    const { transport } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? lockedActivities : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const res = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("KEYGUARD_ACTIVE");

    const keyguardWindowDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{111 u0 KeyguardScrim}:
    mOwnerUid=10042 package=com.android.systemui
    isOnScreen=true isVisible=true
`;
    const lockedByWindow = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : keyguardWindowDump,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const resWin = await checkUiAccess(lockedByWindow.transport, "DEV-1", { mode: "strict" });
    expect(resWin.allowed).toBe(false);
    expect(resWin.reason).toBe("KEYGUARD_ACTIVE");
  });

  it("blocks with FLAG_SECURE_ACTIVE for FLAG_SECURE, symbolic SECURE in fl=, and hex 0x2000 while ignoring pfl=", async () => {
    const symbolicSecureDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=FLAG_LAYOUT_IN_SCREEN FLAG_SECURE}
`;
    const symTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : symbolicSecureDump,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const symRes = await checkUiAccess(symTransport.transport, "DEV-1", { mode: "strict" });
    expect(symRes.allowed).toBe(false);
    expect(symRes.reason).toBe("FLAG_SECURE_ACTIVE");
    expect(symRes.matchedPackages).toContain("com.example.notes");

    const shortSymbolicSecureDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=LAYOUT_IN_SCREEN SECURE pfl=FORCE_DRAW_STATUS_BAR_BACKGROUND}
`;
    const shortSymTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : shortSymbolicSecureDump,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const shortSymRes = await checkUiAccess(shortSymTransport.transport, "DEV-1", {
      mode: "strict",
    });
    expect(shortSymRes.allowed).toBe(false);
    expect(shortSymRes.reason).toBe("FLAG_SECURE_ACTIVE");

    const pflOnlySecureDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.NormalActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=LAYOUT_IN_SCREEN HARDWARE_ACCELERATED pfl=SECURE}
`;
    const pflTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : pflOnlySecureDump,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const pflRes = await checkUiAccess(pflTransport.transport, "DEV-1", { mode: "strict" });
    expect(pflRes.allowed).toBe(true);

    const hexSecureDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    mAttrs={(0,0)(fillxfill) fl=0x81812100}
`;
    const hexTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : hexSecureDump,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const hexRes = await checkUiAccess(hexTransport.transport, "DEV-1", { mode: "strict" });
    expect(hexRes.allowed).toBe(false);
    expect(hexRes.reason).toBe("FLAG_SECURE_ACTIVE");

    // Compact mAttrs={fl=0x2000} and mAttrs={fl=SECURE} must both trigger FLAG_SECURE_ACTIVE
    for (const compactMattrs of ["mAttrs={fl=0x2000}", "mAttrs={fl=SECURE}"]) {
      const compactDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    ${compactMattrs}
`;
      const compactTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : compactDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));

      const compactRes = await checkUiAccess(compactTransport.transport, "DEV-1", {
        mode: "strict",
      });
      expect(compactRes.allowed).toBe(false);
      expect(compactRes.reason).toBe("FLAG_SECURE_ACTIVE");
    }

    // Separate-line fl= outside mAttrs={ty=BASE_APPLICATION} (including spaces around =) must still detect FLAG_SECURE and validate flags
    for (const externalFlagLine of [
      "fl=0x2000",
      "fl =0x2000",
      "fl= 0x2000",
      "fl = 0x2000",
      "flags = 0x2000",
      "fl=FLAG_SECURE",
      "fl=SECURE",
      "fl = SECURE",
    ]) {
      const splitMattrsSecureDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={ty=BASE_APPLICATION}
    ${externalFlagLine}
`;
      const splitTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : splitMattrsSecureDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const splitRes = await checkUiAccess(splitTransport.transport, "DEV-1", { mode: "strict" });
      expect(splitRes.allowed).toBe(false);
      expect(splitRes.reason).toBe("FLAG_SECURE_ACTIVE");
    }

    for (const malformedExternalFlagLine of ["fl=", "fl =", "fl =   ", "flags ="]) {
      const splitMattrsMalformedFlagDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.SecretActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={ty=BASE_APPLICATION}
    ${malformedExternalFlagLine}
`;
      const splitMalformedTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : splitMattrsMalformedFlagDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const splitMalformedRes = await checkUiAccess(splitMalformedTransport.transport, "DEV-1", {
        mode: "strict",
      });
      expect(splitMalformedRes.allowed).toBe(false);
      expect(splitMalformedRes.reason).toBe("DUMP_PARSE_FAILED");
    }

    for (const safeExternalFlagLine of ["fl=0x81810100", "fl =0x81810100", "fl = 0x81810100"]) {
      const splitMattrsSafeFlagDump = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.NormalActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
    mAttrs={ty=BASE_APPLICATION}
    ${safeExternalFlagLine}
`;
      const splitSafeTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : splitMattrsSafeFlagDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const splitSafeRes = await checkUiAccess(splitSafeTransport.transport, "DEV-1", {
        mode: "strict",
      });
      expect(splitSafeRes.allowed).toBe(true);
    }
  });

  it("blocks sensitive apps in split-screen (multiple mResumedActivity) and visible overlays", async () => {
    const splitScreenActivities = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0:
  RootTask #1:
    mResumedActivity: ActivityRecord{aaa u0 com.android.chrome/com.google.android.apps.chrome.Main t11}
  RootTask #2:
    mResumedActivity: ActivityRecord{bbb u0 com.nu.production/.MainActivity t12}
  KeyguardController:
    mKeyguardShowing=false
`;
    const { transport } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? splitScreenActivities : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const res = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
    expect(res.allowed).toBe(false);
    expect(res.reason).toBe("SENSITIVE_APP_VISIBLE");
    expect(res.matchedPackages).toContain("com.nu.production");
    expect(res.visiblePackages).toContain("com.android.chrome");
    expect(res.visiblePackages).toContain("com.nu.production");

    const biometricWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    package=com.example.notes
    isOnScreen=true isVisible=true
  Window #1 Window{555 u0 BiometricPrompt}:
    package=com.android.systemui
    isOnScreen=true isVisible=true
`;
    const bioTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : biometricWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const bioRes = await checkUiAccess(bioTransport.transport, "DEV-1", { mode: "strict" });
    expect(bioRes.allowed).toBe(false);
    expect(bioRes.reason).toBe("SENSITIVE_APP_VISIBLE");
  });

  it("parses Android 16 / One UI 8 InsetsFrameProvider and 1-space mAttrs continuation while staying fail-closed", async () => {
    const android16SafeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 NavigationBar0}:",
      "    mOwnerUid=10042 showForAllUsers=true package=com.android.systemui appop=NONE",
      "    mAttrs={(0,0)(fillx153) gr=BOTTOM CENTER_VERTICAL sim={adjust=pan} layoutInDisplayCutoutMode=always ty=NAVIGATION_BAR fmt=TRANSLUCENT",
      "      fl=40028",
      "      pfl=31001000",
      "      bhv=1",
      "      providedInsets:",
      "        InsetsFrameProvider: {id=#4dd40001, index=0, type=navigationBars, source=FRAME, flags=[SUPPRESS_SCRIM], insetsSize=Insets{left=0, top=0, right=0, bottom=48}, insetsSizeOverrides=[TypedInsetsSize: {windowType=INPUT_METHOD, insetsSize=Insets{left=0, top=0, right=0, bottom=48}}]}",
      "        InsetsFrameProvider: {id=#4dd40006, index=0, type=tappableElement, source=FRAME, flags=[], insetsSize=Insets{left=0, top=0, right=0, bottom=0}}",
      "      paramsForRotation:",
      "        ROTATION_0={(0,0)(fillx153) gr=BOTTOM CENTER_VERTICAL ty=NAVIGATION_BAR fmt=TRANSLUCENT",
      "          fl=20040028",
      "          pfl=31001000",
      "          dvrrWindowFrameRateHint=true naviIconColor=0}}",
      "    mViewVisibility=0x0 mHaveFrame=true mObscured=false",
      "    isOnScreen=true",
      "    isVisible=true",
      "  Window #1 Window{222 u0 StatusBar}:",
      "    mOwnerUid=10042 package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) gr=TOP START ty=STATUS_BAR fmt=TRANSLUCENT",
      "      fl=81840048",
      "      pfl=10000000",
      "      providedInsets:",
      "        InsetsFrameProvider: {id=#11000001, index=0, type=statusBars, source=FRAME, flags=[SUPPRESS_SCRIM], insetsSize=Insets{left=0, top=96, right=0, bottom=0}}",
      "        InsetsFrameProvider: {id=#11000002, index=0, type=tappableElement, source=FRAME, flags=[], insetsSize=Insets{left=0, top=96, right=0, bottom=0}}",
      "      dvrrWindowFrameRateHint=true}",
      "    isOnScreen=true isVisible=true",
      "  Window #11 Window{7e23c0 u0 InputMethod}:",
      "    mDisplayId=0 stackId=0",
      "    mOwnerUid=10418 showForAllUsers=false package=com.google.android.inputmethod.latin appop=NONE",
      "    mAttrs={(0,0)(fillxfill) gr=BOTTOM CENTER_VERTICAL sim={adjust=pan} ty=INPUT_METHOD fmt=TRANSPARENT",
      "      fl=81800108",
      "      pfl=10000800",
      "      dvrrWindowFrameRateHint=true",
      " dimAmount=0.18 dimDuration=150 naviIconColor=0}",
      "    Requested w=1080 h=2241 mLayoutSeq=614",
      "    mViewVisibility=0x8 mHaveFrame=true mObscured=false",
      "    isOnScreen=false",
      "    isVisible=false",
      "  Window #12 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fmt=OPAQUE",
      "      fl=81810100",
      "      pfl=10000000",
      "      dvrrWindowFrameRateHint=true",
      " dimAmount=0.0 dimDuration=0 naviIconColor=0}",
      "    mViewVisibility=0x0 mHaveFrame=true mObscured=false",
      "    isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
    ].join("\n");

    const parsed = parseWindowsDump(android16SafeWindows);
    expect(parsed.recognized).toBe(true);
    expect(parsed.windows).toHaveLength(4);
    const imeWindow = parsed.windows.find((w) => w.title === "InputMethod");
    expect(imeWindow).toMatchObject({
      packageName: "com.google.android.inputmethod.latin",
      visible: false,
      hasVisibilityAttrs: true,
      hasInspectableAttrs: true,
      hasFlagSecure: false,
    });
    const navBar = parsed.windows.find((w) => w.title === "NavigationBar0");
    expect(navBar).toMatchObject({
      visible: true,
      hasVisibilityAttrs: true,
      hasInspectableAttrs: true,
      hasFlagSecure: false,
    });

    const safeTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : android16SafeWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const safeRes = await checkUiAccess(safeTransport.transport, "DEV-1", { mode: "strict" });
    expect(safeRes.allowed).toBe(true);

    // Fail-closed: FLAG_SECURE (0x2000 bit) inside main mAttrs or inside ROTATION_0 MUST still block
    const secureMainMattrs = android16SafeWindows.replace("      fl=81810100", "      fl=81002008");
    const secureMainTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : secureMainMattrs,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    expect(
      (await checkUiAccess(secureMainTransport.transport, "DEV-1", { mode: "strict" })).reason,
    ).toBe("FLAG_SECURE_ACTIVE");

    const secureRotationMattrs = android16SafeWindows.replace(
      "          fl=20040028",
      "          fl=81002008",
    );
    const secureRotationTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : secureRotationMattrs,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    expect(
      (await checkUiAccess(secureRotationTransport.transport, "DEV-1", { mode: "strict" })).reason,
    ).toBe("FLAG_SECURE_ACTIVE");

    // Bare hex without digits (0xface / 0xFACE both have bit 0x2000 set) MUST trigger FLAG_SECURE_ACTIVE regardless of case
    for (const bareHex of ["face", "FACE", "beef", "BEEF"]) {
      const bareHexDump = android16SafeWindows.replace("      fl=81810100", `      fl=${bareHex}`);
      const bareHexTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : bareHexDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      expect(
        (await checkUiAccess(bareHexTransport.transport, "DEV-1", { mode: "strict" })).reason,
      ).toBe("FLAG_SECURE_ACTIVE");
    }

    // Fail-closed: fl=0x2000 smuggled inside InsetsFrameProvider or with unexpected delimiters MUST trigger FLAG_SECURE_ACTIVE
    const secureBypassAttempts: readonly string[] = [
      android16SafeWindows.replace("flags=[SUPPRESS_SCRIM]", "flags=[SUPPRESS_SCRIM], fl=0x2000"),
      // Unexpected delimiter `}` before fl=0x2000
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION sim={adjust=pan}fl=0x2000}",
      ].join("\n"),
      // Unexpected `;` delimiter inside InsetsFrameProvider
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=STATUS_BAR InsetsFrameProvider: {flags=[],x=1;fl=0x2000}}",
      ].join("\n"),
      // Glued fl=0x2000 right after closing brace of valid InsetsFrameProvider
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=STATUS_BAR InsetsFrameProvider: {id=#1, flags=[]}fl=0x2000}",
      ].join("\n"),
      // Visibility attr smuggled inside mAttrs / InsetsFrameProvider MUST NOT hide a FLAG_SECURE window
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{111 u0 StatusBar}:",
        "    package=com.android.systemui",
        "    mAttrs={ty=STATUS_BAR fl=0x2000 InsetsFrameProvider: {flags=[], isVisible=false}}",
        "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      ].join("\n"),
      // Unclosed mAttrs followed by 1-space unknown field and external isVisible=false MUST NOT hide FLAG_SECURE window
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{111 u0 com.example.secret/.SecretActivity}:",
        "    package=com.example.secret",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION",
        "      fl=0x2000",
        " mOther=foo",
        "    isVisible=false",
        "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      ].join("\n"),
    ];
    for (const bypassDump of secureBypassAttempts) {
      const bypassTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : bypassDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const bypassRes = await checkUiAccess(bypassTransport.transport, "DEV-1", { mode: "strict" });
      expect(bypassRes.allowed).toBe(false);
      expect(bypassRes.reason).toBe("FLAG_SECURE_ACTIVE");
    }

    // Fail-closed cases that MUST return DUMP_PARSE_FAILED
    const failClosedDumps: readonly string[] = [
      // Malformed fl= alongside valid InsetsFrameProvider
      android16SafeWindows.replace("      fl=40028", "      fl=INVALID_???"),
      // Unexpected delimiter before safe fl= MUST still fail-closed on malformed syntax
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION sim={adjust=pan}fl=40028}",
      ].join("\n"),
      // Unclosed mAttrs on visible window followed by mCurrentFocus / next section
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION",
        "      fl=81810100",
        "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
        "    isVisible=false",
      ].join("\n"),
      // Unclosed mAttrs followed by 1-space unknown field and external isVisible=false MUST fail-closed even with another safe window
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{111 u0 com.example.notes/com.example.notes.OtherActivity}:",
        "    package=com.example.notes",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION",
        "      fl=81810100",
        " mOther=foo",
        "    isVisible=false",
        "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      ].join("\n"),
      // Unclosed mAttrs followed by unknown colon-terminated sibling section header cannot swallow closing brace or visibility
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION",
        "      fl=81810100",
        "  UnknownSection:",
        "    stray=value}",
        "    isVisible=false",
      ].join("\n"),
      // flags=[...] OUTSIDE InsetsFrameProvider (inside mAttrs directly)
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION flags=[SUPPRESS_SCRIM]}",
      ].join("\n"),
      // flags=[...] OUTSIDE mAttrs
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    flags=[SUPPRESS_SCRIM]",
      ].join("\n"),
      // Unclosed InsetsFrameProvider
      android16SafeWindows.replace(
        "insetsSize=Insets{left=0, top=0, right=0, bottom=0}}",
        "insetsSize=Insets{left=0, top=0, right=0, bottom=0}",
      ),
      // Malformed flags= or unknown key inside InsetsFrameProvider
      android16SafeWindows.replace("flags=[SUPPRESS_SCRIM]", "flags=[INVALID_???]"),
      android16SafeWindows.replace("flags=[SUPPRESS_SCRIM]", "flags=[SUPPRESS_SCRIM], unknownKey=1"),
      // mAttrs containing ONLY InsetsFrameProvider (no real window ty=/fmt=/fl=)
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        "    mAttrs={InsetsFrameProvider: {id=#1, index=0, type=navigationBars, source=FRAME, flags=[]}}",
      ].join("\n"),
      // Visible window missing visibility attributes
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      ].join("\n"),
    ];

    for (const badDump of failClosedDumps) {
      const badTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : badDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const badRes = await checkUiAccess(badTransport.transport, "DEV-1", { mode: "strict" });
      expect(badRes.allowed).toBe(false);
      expect(badRes.reason).toBe("DUMP_PARSE_FAILED");
    }

    // Linear-time guard against nested unclosed InsetsFrameProvider DoS (4,000 occurrences on one line)
    for (const maliciousMattrs of [
      `    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100 ${"InsetsFrameProvider: {".repeat(4000)}${"}".repeat(4000)}}`,
      `    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100 ${"InsetsFrameProvider: {".repeat(4000)}\n      ${"}".repeat(4000)}}`,
    ]) {
      const nestedUnclosedDump = [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    isOnScreen=true isVisible=true",
        maliciousMattrs,
      ].join("\n");
      const startedAt = performance.now();
      const dosParsed = parseWindowsDump(nestedUnclosedDump);
      const elapsedMs = performance.now() - startedAt;
      expect(dosParsed.windows[0]?.hasInspectableAttrs).toBe(false);
      expect(elapsedMs).toBeLessThan(100);
    }
  });

  it("allows Android 16 / One UI 8 mMinimalInsetsSizeInDisplayCutoutSafe in InsetsFrameProvider while staying fail-closed", async () => {
    const buildDumpWithCutoutSafe = (
      statusBarCutoutEntry: string,
      navBarCutoutEntry: string,
      statusBarExtra = "",
    ): string =>
      [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{111 u0 NavigationBar0}:",
        "    mOwnerUid=10042 showForAllUsers=true package=com.android.systemui appop=NONE",
        "    mAttrs={(0,0)(fillx153) gr=BOTTOM CENTER_VERTICAL ty=NAVIGATION_BAR fmt=TRANSLUCENT",
        "      fl=40028",
        "      pfl=31001000",
        "      providedInsets:",
        `        InsetsFrameProvider: {id=#4dd40001, index=0, type=navigationBars, source=FRAME, flags=[SUPPRESS_SCRIM], insetsSize=Insets{left=0, top=0, right=0, bottom=48}, ${navBarCutoutEntry}}`,
        "      dvrrWindowFrameRateHint=true}",
        "    isOnScreen=true",
        "    isVisible=true",
        "  Window #1 Window{222 u0 StatusBar}:",
        "    mOwnerUid=10042 package=com.android.systemui",
        "    mAttrs={(0,0)(fillx96) gr=TOP START ty=STATUS_BAR fmt=TRANSLUCENT",
        "      fl=81840048",
        "      pfl=10000000",
        "      providedInsets:",
        `        InsetsFrameProvider: {id=#11000001, index=0, type=statusBars, source=FRAME, flags=[SUPPRESS_SCRIM], insetsSize=Insets{left=0, top=96, right=0, bottom=0}, ${statusBarCutoutEntry}}`,
        ...(statusBarExtra ? [`      ${statusBarExtra}`] : []),
        "      dvrrWindowFrameRateHint=true}",
        "    isOnScreen=true isVisible=true",
        "  Window #2 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fmt=OPAQUE",
        "      fl=81810100",
        "      pfl=10000000}",
        "    isOnScreen=true isVisible=true",
        "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
      ].join("\n");

    const checkDump = async (windowsDump: string) => {
      const mock = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : windowsDump,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      return checkUiAccess(mock.transport, "DEV-1", { mode: "strict" });
    };

    // Positive: Android 16 / One UI 8 emits `mMinimalInsetsSizeInDisplayCutoutSafe` (with `m` prefix)
    const prefixedDump = buildDumpWithCutoutSafe(
      "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}",
      "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
    );
    const parsedPrefixed = parseWindowsDump(prefixedDump);
    expect(parsedPrefixed.recognized).toBe(true);
    expect(parsedPrefixed.windows.find((w) => w.title === "StatusBar")).toMatchObject({
      visible: true,
      hasInspectableAttrs: true,
      hasFlagSecure: false,
    });
    expect(parsedPrefixed.windows.find((w) => w.title === "NavigationBar0")).toMatchObject({
      visible: true,
      hasInspectableAttrs: true,
      hasFlagSecure: false,
    });
    expect((await checkDump(prefixedDump)).allowed).toBe(true);

    // Compatibility: unprefixed `minimalInsetsSizeInDisplayCutoutSafe` remains allowed
    const unprefixedDump = buildDumpWithCutoutSafe(
      "minimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}",
      "minimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
    );
    expect((await checkDump(unprefixedDump)).allowed).toBe(true);

    // Negative fail-closed: disallowed nested/top key or flags= inside mMinimalInsetsSizeInDisplayCutoutSafe -> DUMP_PARSE_FAILED
    const disallowedKeyDumps: readonly string[] = [
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, unknownNested=1}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=unknownNested=1, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=isVisible=false, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}, unknownTopKey=1",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, flags=[SUPPRESS_SCRIM]}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
    ];
    for (const badDump of disallowedKeyDumps) {
      const res = await checkDump(badDump);
      expect(res.allowed).toBe(false);
      expect(res.reason).toBe("DUMP_PARSE_FAILED");
    }

    // Negative fail-closed: FLAG_SECURE, isSecure=true, or fl=2000 inside or outside provider -> FLAG_SECURE_ACTIVE
    const secureDumps: readonly string[] = [
      // Inside mMinimalInsetsSizeInDisplayCutoutSafe
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, FLAG_SECURE}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, isSecure=true}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=isSecure=true, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, fl=2000}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=fl=2000, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, flags=fl=2000, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
      ),
      // Nested visibility attr inside provider MUST NOT hide a FLAG_SECURE window (even without external isVisible=true)
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=isVisible=false, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
        "fl=2000",
      ).replace("      dvrrWindowFrameRateHint=true}\n    isOnScreen=true isVisible=true", "      dvrrWindowFrameRateHint=true}"),
      // Outside provider on the same window carrying mMinimalInsetsSizeInDisplayCutoutSafe
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
        "fl=2000",
      ),
      buildDumpWithCutoutSafe(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=0, right=0, bottom=38}",
        "fl=FLAG_SECURE",
      ),
      // Glued right after closing brace of valid provider with mMinimalInsetsSizeInDisplayCutoutSafe
      prefixedDump.replace(
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}}",
        "mMinimalInsetsSizeInDisplayCutoutSafe=Insets{left=0, top=38, right=0, bottom=0}}fl=2000",
      ),
    ];
    for (const secureDump of secureDumps) {
      const res = await checkDump(secureDump);
      expect(res.allowed).toBe(false);
      expect(res.reason).toBe("FLAG_SECURE_ACTIVE");
    }
  });
});

describe("assertPrivacySafeCommand", () => {
  it("blocks shell metacharacters, expansions, wrappers, and notification/clipboard commands in strict mode", () => {
    const blockedCommands: Array<string | readonly string[]> = [
      // Notification & clipboard commands (plain, flags, absolute paths, argv)
      "dumpsys notification",
      "dumpsys -t 5 notification",
      ["dumpsys", "-T", "5000", "--priority", "HIGH", "notification"],
      "dumpsys -t 5 clipboard",
      "dumpsys --proto clipboard",
      "dumpsys",
      "dumpsys -t 5",
      "/system/bin/dumpsys -t 5 notification",
      ["dumpsys", "notification", "--noredact"],
      "'dumpsys' 'notification'",
      "cmd notification list",
      "/system/bin/cmd notification list",
      "cmd --user 0 notification list",
      "service call notification 1",
      "service -q call notification 1",
      "cmd clipboard get",
      "/system/bin/cmd clipboard get",
      "cmd -w clipboard get",
      ["cmd", "clipboard", "get"],
      "service call clipboard 2",
      "service -q call clipboard 2",
      "dumpsys clipboard",
      "content query --uri content://clipboard",
      // Shell expansions, redirections, pipes, separators, subshells (fail-closed)
      "cmd 2>$(echo /tmp/log) clipboard get",
      'echo "$(cmd 2>"/tmp/err log" clipboard get)"',
      'echo "$(dumpsys notification)"',
      "echo `cmd clipboard get`",
      'echo "${HOME}"',
      "cmd $SVC get",
      "cmd $'clipboard' get",
      "dumpsys battery | grep level",
      "dumpsys battery; dumpsys notification",
      "dumpsys battery && id",
      "(dumpsys battery)",
      "dumpsys notification>/dev/null",
      "dumpsys notification>>/tmp/out",
      "dumpsys >/dev/null notification",
      "dumpsys 2>/dev/null notification",
      'dumpsys 2>"/tmp/log file" notification',
      "dumpsys 2>'/tmp/log file' notification",
      "dumpsys 2>/tmp/log\\ file notification",
      'dumpsys &>"/tmp/log file" clipboard',
      'cmd 2>"/tmp/err log" clipboard get',
      "dumpsys 2>&1 notification",
      "dumpsys &>/dev/null notification",
      "dumpsys>/dev/null",
      "cmd 2>&1 clipboard",
      "dumpsys -t 5 notification>/dev/null",
      "dumpsys -t 5 clipboard>/dev/null",
      "cmd notification>/dev/null",
      "cmd clipboard>/dev/null",
      "service call clipboard>/dev/null 2",
      "dumpsys #fake",
      "/system/bin/cm? clipboard get",
      // Control chars, newlines, unclosed quotes, invalid escapes
      "dumpsys battery\ncmd clipboard get",
      "dumpsys battery\r",
      "dumpsys\0battery",
      ["dumpsys", "battery\nnotification"],
      "dumpsys 'unclosed",
      'dumpsys "unclosed',
      "dumpsys battery\\",
      "dumpsys \\\x07battery",
      'dumpsys "\\\x07battery"',
      // Shell/execution wrappers & env overrides
      "sh -c 'cmd clipboard get'",
      ["sh", "-c", 'dumpsys 2>"/tmp/log file" notification'],
      "sh -c 'dumpsys -t 5 clipboard'",
      "/system/bin/sh -c 'dumpsys battery'",
      "bash -c 'id'",
      "ash -c 'id'",
      "dash -c 'id'",
      "zsh -c 'id'",
      "eval 'cmd clipboard get'",
      "exec cmd clipboard get",
      "su -c 'cmd clipboard get'",
      "env cmd clipboard get",
      "xargs cmd",
      "nohup dumpsys battery",
      "timeout 5 dumpsys battery",
      "toybox sh -c 'cmd clipboard get'",
      "toybox id",
      "toybox dumpsys battery",
      ["toybox", "ls", "/"],
      "busybox env cmd clipboard get",
      "busybox ls",
      ["busybox", "true"],
      "toybox dumpsys notification",
      "time dumpsys notification",
      ["time", "dumpsys", "notification"],
      "nice -n 10 dumpsys notification",
      "logcat -d",
      "cat /sdcard/secret.txt",
      ["/data/local/tmp/getprop", "ro.product.model"],
      "/data/local/tmp/dumpsys battery",
      "./getprop ro.product.model",
      "/system/bin/../data/local/tmp/getprop ro.product.model",
      "/system/bin//getprop ro.product.model",
      "/vendor/bin/getprop ro.product.model",
      "C:\\temp\\getprop ro.product.model",
      "",
      [],
      "FOO=bar cmd clipboard get",
    ];

    for (const cmd of blockedCommands) {
      expect(() => assertPrivacySafeCommand(cmd, "strict")).toThrowError(PalmoError);
      try {
        assertPrivacySafeCommand(cmd, "strict");
      } catch (error) {
        expect((error as PalmoError).code).toBe("POLICY_BLOCKED");
      }
    }
  });

  it("allows legitimate Palmo commands in strict mode and any command in open mode", () => {
    expect(() => assertPrivacySafeCommand("dumpsys battery", "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand(["dumpsys", "battery"], "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand("dumpsys -t 5 battery", "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand("dumpsys -l", "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand("dumpsys activity activities", "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand("dumpsys window windows", "strict")).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand("pm disable-user --user 0 'com.example.app'", "strict"),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand("settings put global 'stay_on_while_plugged_in' '7'", "strict"),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand(
        "cmd appops set 'com.example.app' 'RUN_IN_BACKGROUND' 'ignore'",
        "strict",
      ),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand(
        "cmd package install-existing --user 0 com.example.notification",
        "strict",
      ),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand("settings put global 'note' 'it'\\''s ok'", "strict"),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand(
        "am start -a android.intent.action.VIEW -d 'https://example.com/?a=1&b=2'",
        "strict",
      ),
    ).not.toThrow();
    expect(() => assertPrivacySafeCommand(["getprop", "ro.product.model"], "strict")).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand(["/system/bin/getprop", "ro.product.model"], "strict"),
    ).not.toThrow();
    expect(() =>
      assertPrivacySafeCommand("/system/bin/dumpsys battery", "strict"),
    ).not.toThrow();
    expect(() => assertPrivacySafeCommand(["wm", "size"], "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand(["df", "-k", "/data"], "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand(["cat", "/proc/meminfo"], "strict")).not.toThrow();
    expect(() => assertPrivacySafeCommand("dumpsys -t 5 notification", "open")).not.toThrow();
    expect(() => assertPrivacySafeCommand("cmd clipboard get", "open")).not.toThrow();
  });
});

describe("UiWindowContext and IME detection", () => {
  const baseActivities = parseActivitiesDump([
    "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
    "Display #0:",
    "  mResumedActivity: ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    "  KeyguardController:",
    "    mKeyguardShowing=false",
    "    mAodShowing=false",
  ].join("\n"));

  const baseWindowsRaw = [
    "WINDOW MANAGER WINDOWS (dumpsys window windows)",
    "  Window #0 Window{111 u0 NavigationBar0}:",
    "    package=com.android.systemui",
    "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028",
    "      providedInsets:",
    "        InsetsFrameProvider: {id=#1, index=0, type=navigationBars, source=FRAME, flags=[], insetsSizeOverrides=[TypedInsetsSize: {windowType=INPUT_METHOD, insetsSize=Insets{left=0, top=0, right=0, bottom=48}}]} }",
    "    isVisible=true",
    "  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
    "    package=com.example.notes",
    "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
    "    isVisible=true",
    "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
    "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
  ].join("\n");

  it("allows only unchanged foreign windows across guarded package transitions", () => {
    const raw = baseWindowsRaw.replace("NavigationBar0", "GestureStubRight").replace("ty=NAVIGATION_BAR", "ty=APPLICATION_OVERLAY");
    const base = buildUiWindowContext(baseActivities, parseWindowsDump(raw));
    const next = buildUiWindowContext(parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "  mResumedActivity: ActivityRecord{def u0 com.example.other/.MainActivity t11}",
    ].join("\n")), parseWindowsDump(raw.replaceAll("com.example.notes", "com.example.other")));
    const allowed = isGuardedCrossPackageTransitionAllowed;
    expect(allowed(base, next, "com.example.other")).toBe(true);
    expect(allowed(base, next, "com.example.wrong")).toBe(false);
    expect(allowed(base, base)).toBe(false);
    expect(allowed({ ...base, hasUnresolvedCurrentFocus: true }, next)).toBe(false);
    expect(allowed(base, { ...next, displayRotations: ["0:1"] })).toBe(false);
    expect(allowed({ ...base, visibleWindowDetails: [] }, next)).toBe(false);
    const replaced = next.visibleWindowDetails.map(win => win.packageName === "com.android.systemui"
      ? { ...win, explicitPackageName: "com.example.overlay" } : win);
    expect(allowed(base, { ...next, visibleWindowDetails: replaced })).toBe(false);
  });

  it("keeps global rotation stable across Android 17 accessibility handle lists", () => {
    const context = (line: string, rotation = 0) => buildUiWindowContext(baseActivities,
      parseWindowsDump([baseWindowsRaw, line, `  mRotation=${rotation}`].join("\n")));
    const before = context("");
    const handles = "  AccessibilityWindowsPopulator:\n  Display #0: [12cef90 GestureStubRight, frame=[Rect(1152, 0 - 1220, 2712)]]";
    const after = context(handles);
    expect(after.displayRotations).toEqual(before.displayRotations);
    expect(areUiWindowContextsEquivalent(before, after)).toBe(true);
    expect(areUiWindowContextsEquivalent(before, context(handles, 1))).toBe(false);
    for (const header of ["Display #0:", "Display #0 (activities from top to bottom):", "Display #0 mDisplayInfo=..."]) {
      const scoped = context(header);
      expect(scoped.displayRotations).toContain("win:0#0=0");
      expect(areUiWindowContextsEquivalent(before, scoped)).toBe(false);
    }
  });

  it("ignores legitimate InputMethod visibility toggles while preserving NavigationBar0 and component normalization", () => {
    const baseWindows = parseWindowsDump(baseWindowsRaw);
    expect(baseWindows.windows.find((w) => w.title === "NavigationBar0")?.isInputMethod).toBe(false);

    const withImeWindows = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{333 u0 InputMethod}:",
      "    package=com.google.android.inputmethod.latin",
      "    mAttrs={(0,0)(fillxwrap) ty=INPUT_METHOD fl=800108}",
      "    isVisible=true",
      "  Window #1 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028",
      "      providedInsets:",
      "        InsetsFrameProvider: {id=#1, index=0, type=navigationBars, source=FRAME, flags=[], insetsSizeOverrides=[TypedInsetsSize: {windowType=INPUT_METHOD, insetsSize=Insets{left=0, top=0, right=0, bottom=48}}]} }",
      "    isVisible=true",
      "  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/com.example.notes.MainActivity t10}",
    ].join("\n"));

    expect(withImeWindows.windows.find((w) => w.title === "InputMethod")?.isInputMethod).toBe(true);

    const baseCtx = buildUiWindowContext(baseActivities, baseWindows);
    const imeCtx = buildUiWindowContext(baseActivities, withImeWindows);
    expect(areUiWindowContextsEquivalent(baseCtx, imeCtx)).toBe(true);
  });

  it("detects spoofed InputMethod overlay, AlertDialog token change, Dialog title prefix, null focus, and blocks FLAG_SECURE on IME", async () => {
    const baseCtx = buildUiWindowContext(baseActivities, parseWindowsDump(baseWindowsRaw));

    // 1. Spoofed title="InputMethod" with ty=APPLICATION_OVERLAY must NOT be treated as IME
    const spoofedIme = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{777 u0 InputMethod}:",
      "    package=com.evil.overlay",
      "    mAttrs={(0,0)(fillxfill) ty=APPLICATION_OVERLAY fl=800108}",
      "    isVisible=true",
      "  Window #1 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(spoofedIme.windows.find((w) => w.title === "InputMethod")?.isInputMethod).toBe(false);
    expect(areUiWindowContextsEquivalent(baseCtx, buildUiWindowContext(baseActivities, spoofedIme))).toBe(false);

    // 1b. Title="InputMethod" WITHOUT an explicit ty=INPUT_METHOD (e.g. only fl=) must NOT be treated as IME
    const typelessInputMethod = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{778 u0 InputMethod}:",
      "    package=com.example.overlay",
      "    mAttrs={(0,0)(fillxfill) fl=800108}",
      "    isVisible=true",
      "  Window #1 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(typelessInputMethod.windows.find((w) => w.title === "InputMethod")?.isInputMethod).toBe(
      false,
    );
    expect(
      areUiWindowContextsEquivalent(baseCtx, buildUiWindowContext(baseActivities, typelessInputMethod)),
    ).toBe(false);

    // 1c. No mAttrs block with fl=0x0 and InsetsFrameProvider: {type=INPUT_METHOD} must NOT be treated as IME
    const noMattrsProviderIme = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{779 u0 OverlayWindow}:",
      "    package=com.example.overlay",
      "    fl=0x0",
      "    InsetsFrameProvider: {id=#1, type=INPUT_METHOD}",
      "    isVisible=true",
      "  Window #1 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(noMattrsProviderIme.windows.find((w) => w.title === "OverlayWindow")?.isInputMethod).toBe(
      false,
    );
    expect(
      areUiWindowContextsEquivalent(baseCtx, buildUiWindowContext(baseActivities, noMattrsProviderIme)),
    ).toBe(false);

    // 1d. mAttrs={fl=0x0 ty=INPUT_METHOD} followed outside mAttrs by conflicting ty=APPLICATION_OVERLAY must NOT be treated as IME
    const conflictingOutsideType = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{780 u0 InputMethod}:",
      "    package=com.example.overlay",
      "    mAttrs={fl=0x0 ty=INPUT_METHOD}",
      "    ty=APPLICATION_OVERLAY",
      "    isVisible=true",
      "  Window #1 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(conflictingOutsideType.windows.find((w) => w.title === "InputMethod")?.isInputMethod).toBe(
      false,
    );
    expect(
      areUiWindowContextsEquivalent(
        baseCtx,
        buildUiWindowContext(baseActivities, conflictingOutsideType),
      ),
    ).toBe(false);

    // 2. Dialog title prefix containing a component must keep its distinct identity
    const prefixedDialog = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 Dialog: com.example.notes/.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 Dialog: com.example.notes/.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(
      areUiWindowContextsEquivalent(baseCtx, buildUiWindowContext(baseActivities, prefixedDialog)),
    ).toBe(false);

    // 3. mCurrentFocus=null causes context mismatch
    const nullFocus = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=null",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n"));
    expect(areUiWindowContextsEquivalent(baseCtx, buildUiWindowContext(baseActivities, nullFocus))).toBe(false);

    // 4. InputMethod with FLAG_SECURE is still blocked by checkUiAccess in strict mode
    const secureImeTransport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "S1", state: "device" as const }]),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
      shell: vi.fn(withGuardDumps(async (joined) => {
        if (joined.includes("activities")) {
          return {
            stdout: [
              "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
              "Display #0:",
              "  mResumedActivity: ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
              "  KeyguardController:",
              "    mKeyguardShowing=false",
              "    mAodShowing=false",
            ].join("\n"),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: [
            "WINDOW MANAGER WINDOWS (dumpsys window windows)",
            "  Window #0 Window{333 u0 InputMethod}:",
            "    package=com.google.android.inputmethod.latin",
            "    mAttrs={(0,0)(fillxwrap) ty=INPUT_METHOD fl=0x802108}",
            "    isVisible=true",
            "  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
            "    package=com.example.notes",
            "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
            "    isVisible=true",
            "  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}",
            "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      })),
    };

    const access = await checkUiAccess(secureImeTransport, "S1", { mode: "strict" });
    expect(access.allowed).toBe(false);
    expect(access.reason).toBe("FLAG_SECURE_ACTIVE");
  });

  it("protects oplus (OnePlus/OPPO/Realme) critical packages and detects expanded global sensitive apps", () => {
    for (const pkg of [
      "com.oplus.exsystemservice",
      "com.coloros.safecenter",
      "com.oplus.safecenter",
      "com.oplus.battery",
      "com.oneplus.security",
    ]) {
      expect(isProtectedPackage(pkg, "oplus")).toBe(true);
      expect(isProtectedPackage(pkg)).toBe(true);
    }

    for (const pkg of [
      "com.nu.production",
      "com.itau",
      "com.venmo",
      "com.squareup.cash",
      "com.konylabs.capitalone",
      "com.barclays.android.barclaysmobilebanking",
      "com.ing.mobile",
      "com.usaa.mobile.android.usaa",
      "com.schwab.mobile",
      "com.fidelity.android",
      "com.monzo.android",
      "com.starlingbank.android",
      "de.number26.android",
      "com.wise.android",
      "com.coinbase.android",
      "com.binance.dev",
    ]) {
      expect(isSensitivePackage(pkg)).toBe(true);
    }
  });

  it("enforces PALMO_FORCE_STRICT=1/true to block open mode while allowing strict mode normally", async () => {
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "1" })).toBe(true);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "true" })).toBe(true);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "  TRUE  " })).toBe(true);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: " 1 " })).toBe(true);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "0" })).toBe(false);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "false" })).toBe(false);
    expect(isForceStrictEnabled({ PALMO_FORCE_STRICT: "" })).toBe(false);
    expect(isForceStrictEnabled({})).toBe(false);

    const { transport, shellSpy } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    for (const forceValue of ["1", "true"]) {
      const env = { PALMO_FORCE_STRICT: forceValue };
      const res = await checkUiAccess(transport, "DEV-1", { mode: "open", env });
      expect(res).toEqual({
        allowed: false,
        mode: "strict",
        reason: "FORCE_STRICT_ENFORCED",
        message: 'Guard mode "open" is disabled by PALMO_FORCE_STRICT.',
        matchedPackages: [],
        visiblePackages: [],
      });
      await expect(
        assertUiAllowed(transport, "DEV-1", { mode: "open", env }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
    }

    // Zero ADB shell calls occurred while open mode was rejected by PALMO_FORCE_STRICT
    expect(shellSpy).not.toHaveBeenCalled();

    // Strict mode continues to work normally under PALMO_FORCE_STRICT=1
    const strictRes = await checkUiAccess(transport, "DEV-1", {
      mode: "strict",
      env: { PALMO_FORCE_STRICT: "1" },
    });
    expect(strictRes.allowed).toBe(true);
    expect(strictRes.mode).toBe("strict");
    expect(shellSpy).toHaveBeenCalledTimes(1);

    // Host process.env.PALMO_FORCE_STRICT=1 MUST NOT be bypassed by passing env: {}
    const prevForceStrict = process.env.PALMO_FORCE_STRICT;
    process.env.PALMO_FORCE_STRICT = "1";
    shellSpy.mockClear();
    try {
      const hostEnforced = await checkUiAccess(transport, "DEV-1", {
        mode: "open",
        env: {},
      });
      expect(hostEnforced).toEqual({
        allowed: false,
        mode: "strict",
        reason: "FORCE_STRICT_ENFORCED",
        message: 'Guard mode "open" is disabled by PALMO_FORCE_STRICT.',
        matchedPackages: [],
        visiblePackages: [],
      });
      await expect(
        assertUiAllowed(transport, "DEV-1", { mode: "open", env: {} }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(shellSpy).not.toHaveBeenCalled();
    } finally {
      if (prevForceStrict === undefined) {
        delete process.env.PALMO_FORCE_STRICT;
      } else {
        process.env.PALMO_FORCE_STRICT = prevForceStrict;
      }
    }
  });

  it("fails closed with DUMP_PARSE_FAILED on malformed ty=/type= tokens while allowing valid symbolic and positive integer types", async () => {
    for (const malformedType of [
      "ty=NOTIFICATION_SHADE.",
      "ty=NOTIFICATION_SHADE-",
      "type=NOTIFICATION_SHADE.",
      "ty=BASE_APPLICATION;",
      "ty=0",
      "ty=-1",
    ]) {
      const malformedWindows = [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{222 u0 SomeWindow}:",
        "    package=com.android.systemui",
        `    mAttrs={(0,0)(fillxfill) ${malformedType} fl=81840048}`,
        "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
        "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
        "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
      ].join("\n");

      const { transport } = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : malformedWindows,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const res = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
      expect(res.allowed, `expected malformed "${malformedType}" to be blocked`).toBe(false);
      expect(res.reason, `expected DUMP_PARSE_FAILED for "${malformedType}"`).toBe(
        "DUMP_PARSE_FAILED",
      );
    }

    // Valid positive integer WindowManager.LayoutParams.type remains allowed
    const numericTypeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=1 fl=81810100}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
    ].join("\n");
    const { transport: validTransport } = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : numericTypeWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const validRes = await checkUiAccess(validTransport, "DEV-1", { mode: "strict" });
    expect(validRes.allowed).toBe(true);
  });

  it("blocks expanded notification shade in strict mode without false positives when closed on Android 12-16", async () => {
    // 1. Closed NotificationShade (Android 12-16 normal state): hidden -> ALLOWED
    const closedShadeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  Window #1 Window{222 u0 NotificationShade}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillxfill) ty=NOTIFICATION_SHADE fl=81840048}",
      "    mViewVisibility=0x8 mHasSurface=false isOnScreen=false isVisible=false",
      "  Window #2 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n");

    const parsedClosed = parseWindowsDump(closedShadeWindows);
    expect(parsedClosed.notificationShadeActive).toBe(false);
    expect(
      parsedClosed.windows.find((w) => w.title === "NotificationShade")?.isNotificationShade,
    ).toBe(false);

    const closedTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : closedShadeWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const closedRes = await checkUiAccess(closedTransport.transport, "DEV-1", {
      mode: "strict",
    });
    expect(closedRes.allowed).toBe(true);

    // 2. Expanded NotificationShade (isVisible=true even without mCurrentFocus pointing to it) -> BLOCKED
    const visibleShadeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 NotificationShade}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillxfill) ty=NOTIFICATION_SHADE fl=81840048}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
    ].join("\n");

    const parsedVisible = parseWindowsDump(visibleShadeWindows);
    expect(parsedVisible.notificationShadeActive).toBe(true);
    expect(
      parsedVisible.windows.find((w) => w.title === "NotificationShade")?.isNotificationShade,
    ).toBe(true);

    const visibleTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : visibleShadeWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const visibleRes = await checkUiAccess(visibleTransport.transport, "DEV-1", {
      mode: "strict",
    });
    expect(visibleRes.allowed).toBe(false);
    expect(visibleRes.reason).toBe("NOTIFICATION_SHADE_ACTIVE");
    await expect(
      assertUiAllowed(visibleTransport.transport, "DEV-1", { mode: "strict" }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });

    // Open mode remains allowed even with expanded notification shade
    const openShadeRes = await checkUiAccess(visibleTransport.transport, "DEV-1", {
      mode: "open",
      env: {},
    });
    expect(openShadeRes.allowed).toBe(true);

    // 3. mCurrentFocus pointing to NotificationShade or StatusBarExpanded -> BLOCKED
    for (const focusTitle of ["NotificationShade", "StatusBarExpanded"]) {
      const focusedShadeWindows = [
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
        "    package=com.example.notes",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
        `  mCurrentFocus=Window{222 u0 ${focusTitle}}`,
      ].join("\n");

      const focusedTransport = makeMockTransport((cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : focusedShadeWindows,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }));
      const res = await checkUiAccess(focusedTransport.transport, "DEV-1", { mode: "strict" });
      expect(res.allowed).toBe(false);
      expect(res.reason).toBe("NOTIFICATION_SHADE_ACTIVE");
    }

    // 4. OEM-renamed shade window with explicit ty=TYPE_NOTIFICATION_SHADE and visible=true -> BLOCKED,
    // while InsetsFrameProvider mentioning type=NOTIFICATION_SHADE does NOT trigger false positives
    const oemShadeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 OemControlCenter}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillxfill) ty=TYPE_NOTIFICATION_SHADE fl=81840048}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
    ].join("\n");
    const parsedOemShade = parseWindowsDump(oemShadeWindows);
    expect(parsedOemShade.notificationShadeActive).toBe(true);
    expect(
      parsedOemShade.windows.find((w) => w.title === "OemControlCenter")?.isNotificationShade,
    ).toBe(true);

    const insetsShadeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048",
      "      providedInsets:",
      "        InsetsFrameProvider: {id=#11000001, index=0, type=NOTIFICATION_SHADE, source=FRAME, flags=[]}}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  Window #1 Window{333 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    package=com.example.notes",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "  mCurrentFocus=Window{333 u0 com.example.notes/com.example.notes.MainActivity}",
    ].join("\n");
    const parsedInsets = parseWindowsDump(insetsShadeWindows);
    expect(parsedInsets.notificationShadeActive).toBe(false);
    expect(parsedInsets.windows.find((w) => w.title === "StatusBar")?.isNotificationShade).toBe(
      false,
    );

    // 5. Keyguard precedence: lockscreen with visible NotificationShade returns KEYGUARD_ACTIVE first
    const lockedActivities = [
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0:",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.notes/.MainActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=true",
      "    mAodShowing=false",
    ].join("\n");
    const keyguardShadeTransport = makeMockTransport((cmd) => ({
      stdout: cmd.includes("activities") ? lockedActivities : visibleShadeWindows,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));
    const keyguardRes = await checkUiAccess(keyguardShadeTransport.transport, "DEV-1", {
      mode: "strict",
    });
    expect(keyguardRes.allowed).toBe(false);
    expect(keyguardRes.reason).toBe("KEYGUARD_ACTIVE");
  });

  it("uses one bounded shell per check with fresh nonces and immediate status capture", async () => {
    const { transport, shellSpy } = makeMockTransport(cmd => ({
      stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
      stderr: "", exitCode: 0, truncated: false,
    }));
    for (let i = 0; i < 2; i++) {
      expect((await checkUiAccess(transport, "DEV-1", { mode: "strict", timeoutMs: 777 })).allowed).toBe(true);
    }
    expect(shellSpy).toHaveBeenCalledTimes(2);
    for (const [, cmd, opts] of shellSpy.mock.calls) {
      expect(opts).toEqual({ timeoutMs: 777, maxOutputBytes: 8 * 1024 * 1024, allowConcurrent: true, preferPersistent: true });
      expect(cmd).toMatch(/^dumpsys activity activities; printf '\\n__PALMO_ACT_RC_([a-f0-9]{16})=%d__\\n' "\$\?"; dumpsys window windows; printf '\\n__PALMO_WIN_RC_\1=%d__\\n' "\$\?"$/);
    }
    expect(shellSpy.mock.calls[0]?.[1]).not.toEqual(shellSpy.mock.calls[1]?.[1]);
  });

  it.each(["missingAct", "missingWin", "duplicateAct", "duplicateWin", "reversed", "junk",
    "actRc", "winRc", "truncated", "exit", "valid"].flatMap(fault => [
      { fault, legacy: false }, { fault, legacy: true },
    ]))("checks framed output for $fault (legacy=$legacy)", async ({ fault, legacy }) => {
    const { transport } = makeMockTransport(() => { throw new Error("unexpected"); });
    const shell: AdbTransport["shell"] = async (_, cmd) => {
      const nonce = /ACT_RC_([a-f0-9]+)/.exec(String(cmd))?.[1];
      const act = "\n__PALMO_ACT_RC_" + nonce + (fault === "actRc" ? "=1__\n" : "=0__\n");
      const win = "\n__PALMO_WIN_RC_" + nonce + (fault === "winRc" ? "=2__\n" : "=0__\n");
      const stdout = SAFE_ACTIVITIES_DUMP +
        (fault === "missingAct" ? "" : fault === "reversed" ? win : act) + SAFE_WINDOWS_DUMP +
        (fault === "duplicateAct" ? act : fault === "duplicateWin" ? win : "") +
        (fault === "missingWin" ? "" : fault === "reversed" ? act : win) +
        (fault === "junk" ? "bad" : "");
      return { stdout: legacy ? stdout.replaceAll("\n", "\r\n") : stdout, stderr: "", truncated: fault === "truncated",
        exitCode: fault === "exit" ? 1 : legacy ? null : 0 };
    };
    const expectedSubcommandByFault: Record<string, string | undefined> = {
      missingAct: "dumpsys activity activities",
      duplicateAct: "dumpsys activity activities",
      actRc: "dumpsys activity activities",
      missingWin: "dumpsys window windows",
      duplicateWin: "dumpsys window windows",
      winRc: "dumpsys window windows",
      junk: "dumpsys window windows",
      reversed: "out-of-order",
      truncated: "output truncated",
      exit: "exit code 1",
    };
    const res = await checkUiAccess({ ...transport, shell }, "DEV-1", { mode: "strict" });
    if (fault === "valid") {
      expect(res).toMatchObject({ allowed: true });
    } else {
      expect(res).toMatchObject({ allowed: false, reason: "DUMP_PARSE_FAILED" });
      expect(res.message).toContain(expectedSubcommandByFault[fault]!);
    }
  });

  it("reports which dumpsys subcommand truncated or failed to parse", async () => {
    const { transport } = makeMockTransport(() => { throw new Error("unexpected"); });
    const makeFramedShell =
      (actBody: string, winBody: string, opts: { includeAct?: boolean; includeWin?: boolean; truncated?: boolean; actRc?: number; winRc?: number } = {}): AdbTransport["shell"] =>
      async (_, cmd) => {
        const nonce = /ACT_RC_([a-f0-9]+)/.exec(String(cmd))?.[1];
        const actMarker = opts.includeAct === false ? "" : `\n__PALMO_ACT_RC_${nonce}=${opts.actRc ?? 0}__\n`;
        const winMarker = opts.includeWin === false ? "" : `\n__PALMO_WIN_RC_${nonce}=${opts.winRc ?? 0}__\n`;
        return {
          stdout: `${actBody}${actMarker}${winBody}${winMarker}`,
          stderr: "",
          exitCode: 0,
          truncated: opts.truncated ?? false,
        };
      };

    const actTrunc = await checkUiAccess(
      { ...transport, shell: makeFramedShell(SAFE_ACTIVITIES_DUMP, "", { includeAct: false, includeWin: false, truncated: true }) },
      "DEV-1",
      { mode: "strict" },
    );
    expect(actTrunc.reason).toBe("DUMP_PARSE_FAILED");
    expect(actTrunc.message).toContain("dumpsys activity activities");
    expect(actTrunc.message).toContain("output truncated");
    expect(actTrunc.message).not.toContain("dumpsys window windows");

    const winTrunc = await checkUiAccess(
      { ...transport, shell: makeFramedShell(SAFE_ACTIVITIES_DUMP, SAFE_WINDOWS_DUMP, { includeWin: false, truncated: true }) },
      "DEV-1",
      { mode: "strict" },
    );
    expect(winTrunc.reason).toBe("DUMP_PARSE_FAILED");
    expect(winTrunc.message).toContain("dumpsys window windows");
    expect(winTrunc.message).toContain("output truncated");
    expect(winTrunc.message).not.toContain("dumpsys activity activities");

    const actRcAndTrunc = await checkUiAccess(
      { ...transport, shell: makeFramedShell(SAFE_ACTIVITIES_DUMP, SAFE_WINDOWS_DUMP, { actRc: 1, includeWin: false, truncated: true }) },
      "DEV-1",
      { mode: "strict" },
    );
    expect(actRcAndTrunc.reason).toBe("DUMP_PARSE_FAILED");
    expect(actRcAndTrunc.message).toContain("dumpsys activity activities");
    expect(actRcAndTrunc.message).toContain("exit code 1");
    expect(actRcAndTrunc.message).toContain("output truncated");

    const actUnrecognized = await checkUiAccess(
      { ...transport, shell: makeFramedShell("unrecognized", SAFE_WINDOWS_DUMP) },
      "DEV-1",
      { mode: "strict" },
    );
    expect(actUnrecognized.reason).toBe("DUMP_PARSE_FAILED");
    expect(actUnrecognized.message).toContain("dumpsys activity activities");
    expect(actUnrecognized.message).not.toContain("dumpsys window windows");

    const winUnrecognized = await checkUiAccess(
      { ...transport, shell: makeFramedShell(SAFE_ACTIVITIES_DUMP, "unrecognized") },
      "DEV-1",
      { mode: "strict" },
    );
    expect(winUnrecognized.reason).toBe("DUMP_PARSE_FAILED");
    expect(winUnrecognized.message).toContain("dumpsys window windows");
    expect(winUnrecognized.message).not.toContain("dumpsys activity activities");

    const bothUnrecognized = await checkUiAccess(
      { ...transport, shell: makeFramedShell("bad act", "bad win") },
      "DEV-1",
      { mode: "strict" },
    );
    expect(bothUnrecognized.reason).toBe("DUMP_PARSE_FAILED");
    expect(bothUnrecognized.message).toContain("dumpsys activity activities and dumpsys window windows");
  });

  it("fails closed on shell rejection", async () => {
    const windowsFailTransport = makeMockTransport((cmd) => {
      if (cmd.includes("windows")) {
        throw new Error("windows-socket-reset");
      }
      return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
    });
    const winFailRes = await checkUiAccess(windowsFailTransport.transport, "DEV-1", {
      mode: "strict",
    });
    expect(winFailRes.allowed).toBe(false);
    expect(winFailRes.reason).toBe("DUMP_PARSE_FAILED");
    expect(winFailRes.message).toContain("windows-socket-reset");
  });

  it("validates isSamePackageUiTransitionAllowed for same-package popups/activities/IME vs cross-package hijacks and rotation", () => {
    const baseActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));

    const baseWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const baseCtx = buildUiWindowContext(baseActs, baseWins);

    // 1. Same-package PopupWindow + focused PopupWindow + IME (numeric ty=2011) + SystemUI NavigationBar -> ALLOWED
    const sameAppPopupWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{333 u0 InputMethod}:",
      "    package=com.google.android.inputmethod.latin",
      "    mAttrs={(0,0)(fillxwrap) ty=2011 fl=800108}",
      "    isVisible=true",
      "  Window #1 Window{444 u0 NavigationBar0}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #2 Window{888 u0 PopupWindow:a1b2c3}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=1820008}",
      "    isVisible=true",
      "  Window #3 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #4 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{888 u0 PopupWindow:a1b2c3}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const sameAppPopupCtx = buildUiWindowContext(baseActs, sameAppPopupWins);
    expect(areUiWindowContextsEquivalent(baseCtx, sameAppPopupCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, sameAppPopupCtx)).toBe(true);

    // 2. Same-package SearchActivity transition -> ALLOWED
    const sameAppSearchActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{def u0 com.example.food/.SearchActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const sameAppSearchWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{666 u0 com.example.food/com.example.food.SearchActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{666 u0 com.example.food/.SearchActivity}",
      "  mFocusedApp=ActivityRecord{def u0 com.example.food/.SearchActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(sameAppSearchActs, sameAppSearchWins)),
    ).toBe(true);

    // 3. Rotation change -> BLOCKED in both strict and same-package checks
    const rotatedWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_90",
    ].join("\n"));
    const rotatedCtx = buildUiWindowContext(baseActs, rotatedWins);
    expect(areUiWindowContextsEquivalent(baseCtx, rotatedCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, rotatedCtx)).toBe(false);

    // 4. Cross-package permission dialog, spoofed NavigationBar, non-bar SystemUI modal, missing/ambiguous resumedPackage, null focus -> ALL BLOCKED
    const permissionActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t11}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const permissionWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{900 u0 com.android.permissioncontroller/.GrantPermissionsActivity}:",
      "    package=com.android.permissioncontroller",
      "    mAttrs={(0,0)(wrapxwrap) ty=BASE_APPLICATION fl=1820002}",
      "    isVisible=true",
      "  mCurrentFocus=Window{900 u0 com.android.permissioncontroller/.GrantPermissionsActivity}",
      "  mFocusedApp=ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t11}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(permissionActs, permissionWins)),
    ).toBe(false);

    const spoofedNavBarWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{777 u0 NavigationBar0}:",
      "    package=com.evil.overlay",
      "    mAttrs={(0,0)(fillx153) ty=NAVIGATION_BAR fl=40028}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(baseActs, spoofedNavBarWins)),
    ).toBe(false);

    const systemModalWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{778 u0 SystemModal}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(wrapxwrap) ty=SYSTEM_DIALOG fl=40028}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(baseActs, systemModalWins)),
    ).toBe(false);

    const missingResumedActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  * Hist #0: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    mVisible=true",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(missingResumedActs, baseWins)),
    ).toBe(false);

    const ambiguousResumedActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  topResumedActivity=ActivityRecord{xyz u0 com.other.app/.MainActivity t11}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(ambiguousResumedActs, baseWins)),
    ).toBe(false);

    const nullFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=null",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(baseActs, nullFocusWins)),
    ).toBe(false);

    // 5. Strict equivalence catches resumedPackages change among already-visible activities
    const splitVisA = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{a1 u0 com.example.food/.HomeActivity t10}",
      "  * Hist #0: ActivityRecord{a1 u0 com.example.food/.HomeActivity t10}",
      "    mVisible=true state=RESUMED",
      "  * Hist #1: ActivityRecord{b1 u0 com.example.other/.OverlayActivity t11}",
      "    mVisible=true",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const splitVisB = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{b1 u0 com.example.other/.OverlayActivity t11}",
      "  * Hist #0: ActivityRecord{a1 u0 com.example.food/.HomeActivity t10}",
      "    mVisible=true",
      "  * Hist #1: ActivityRecord{b1 u0 com.example.other/.OverlayActivity t11}",
      "    mVisible=true state=RESUMED",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    expect(
      areUiWindowContextsEquivalent(
        buildUiWindowContext(splitVisA, baseWins),
        buildUiWindowContext(splitVisB, baseWins),
      ),
    ).toBe(false);

    // 6. Symmetrical base focus validation: foreign or unknown base focus is rejected even if current focus returns to allowedPkg
    const foreignBaseFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{701 u0 com.other.app/com.other.app.Dialog}:",
      "    package=com.other.app",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION fl=81810100}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{701 u0 com.other.app/com.other.app.Dialog}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(
        buildUiWindowContext(baseActs, foreignBaseFocusWins),
        sameAppPopupCtx,
      ),
    ).toBe(false);

    // 7. Missing explicit package= cannot spoof same-app window, focus owner, or SystemUI bar via title alone
    const titleSpoofSameAppWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{889 u0 com.example.food/com.example.food.FakeOverlay}:",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_OVERLAY fl=81810100}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(baseCtx, buildUiWindowContext(baseActs, titleSpoofSameAppWins)),
    ).toBe(false);

    const titleSpoofSystemBarWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{890 u0 com.android.systemui/StatusBar}:",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      titleSpoofSystemBarWins.windows.find((w) => w.windowToken === "890")?.isSystemBar,
    ).toBe(false);
    expect(
      isSamePackageUiTransitionAllowed(
        baseCtx,
        buildUiWindowContext(baseActs, titleSpoofSystemBarWins),
      ),
    ).toBe(false);

    // 8. Multi-display rotation swap (Display #0=0, Display #1=1 -> Display #0=1, Display #1=0) is caught!
    const multiDisplayA = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "Display #1: mCurrentRotation=ROTATION_90",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const multiDisplayB = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_90",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "Display #1: mCurrentRotation=ROTATION_0",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const multiCtxA = buildUiWindowContext(multiDisplayA, baseWins);
    const multiCtxB = buildUiWindowContext(multiDisplayB, baseWins);
    expect(areUiWindowContextsEquivalent(multiCtxA, multiCtxB)).toBe(false);
    expect(areUiWindowContextsEquivalent(multiCtxA, multiCtxA)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(multiCtxA, multiCtxB)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(multiCtxA, multiCtxA)).toBe(false);

    // 9. SystemUI window changing from STATUS_BAR (isSystemBar=true) to SYSTEM_DIALOG (isSystemBar=false)
    // while keeping the exact same token/title/package is rejected by BOTH strict and same-package checks
    const mutatedStatusBarWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillxfill) ty=SYSTEM_DIALOG fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const mutatedStatusBarCtx = buildUiWindowContext(baseActs, mutatedStatusBarWins);
    expect(areUiWindowContextsEquivalent(baseCtx, mutatedStatusBarCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, mutatedStatusBarCtx)).toBe(false);
  });

  it("supports Android 16 split dumps where mCurrentFocus and mFocusedApp appear only in dumpsys activity activities", () => {
    // Non-recognized dump stays clean with empty focus fields and notificationShadeActive=false
    const unrecognized = parseActivitiesDump("unrecognized random stdout");
    expect(unrecognized).toEqual({
      recognized: false,
      keyguardActive: false,
      notificationShadeActive: false,
      visiblePackages: [],
      visibleComponents: [],
      focusedPackages: [],
      focusedComponents: [],
      focusedAppComponents: [],
      currentFocusWindows: [],
      hasUnresolvedCurrentFocus: false,
      hasUnresolvedFocusedApp: false,
      resumedPackages: [],
      displayRotations: [],
      rotationValues: [],
    });

    // Android 16: dumpsys window windows omits mCurrentFocus= and mFocusedApp= (only mTopFocusedDisplayId=0)
    const a16BaseActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const a16BaseWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));

    const a16BaseCtx = buildUiWindowContext(a16BaseActs, a16BaseWins);
    expect(a16BaseCtx.focusedAppComponents).toEqual(["com.example.food/com.example.food.HomeActivity"]);
    expect(a16BaseCtx.currentFocusWindows).toEqual(["222|com.example.food/com.example.food.HomeActivity"]);
    expect(a16BaseCtx.currentFocusPackages).toEqual(["com.example.food"]);

    // Same-package PopupWindow open and close (with IME) on Android 16 split layout -> ALLOWED
    const a16PopupActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{888 u0 PopupWindow:a1b2c3}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const a16PopupWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{333 u0 InputMethod}:",
      "    package=com.google.android.inputmethod.latin",
      "    mAttrs={(0,0)(fillxwrap) ty=2011 fl=800108}",
      "    isVisible=true",
      "  Window #1 Window{888 u0 PopupWindow:a1b2c3}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=1820008}",
      "    isVisible=true",
      "  Window #2 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #3 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));

    const a16PopupCtx = buildUiWindowContext(a16PopupActs, a16PopupWins);
    expect(a16PopupCtx.currentFocusWindows).toEqual(["888|PopupWindow:a1b2c3"]);
    expect(a16PopupCtx.currentFocusPackages).toEqual(["com.example.food"]);
    expect(areUiWindowContextsEquivalent(a16BaseCtx, a16PopupCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(a16BaseCtx, a16PopupCtx)).toBe(true);
    expect(isSamePackageUiTransitionAllowed(a16PopupCtx, a16BaseCtx)).toBe(true);

    // Foreign package transition on Android 16 -> BLOCKED
    const a16ForeignPkgActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t11}",
      "  mCurrentFocus=Window{900 u0 com.android.permissioncontroller/.GrantPermissionsActivity}",
      "  mFocusedApp=ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t11}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const a16ForeignPkgWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{900 u0 com.android.permissioncontroller/com.android.permissioncontroller.GrantPermissionsActivity}:",
      "    package=com.android.permissioncontroller",
      "    mAttrs={(0,0)(wrapxwrap) ty=BASE_APPLICATION fl=1820002}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(a16BaseCtx, buildUiWindowContext(a16ForeignPkgActs, a16ForeignPkgWins)),
    ).toBe(false);

    // Foreign focus window only in activities dump (resumed & focusedApp still com.example.food) -> BLOCKED
    const a16ForeignFocusActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{701 u0 com.other.app/com.other.app.Dialog}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const a16ForeignFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{701 u0 com.other.app/com.other.app.Dialog}:",
      "    package=com.other.app",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION fl=81810100}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const a16ForeignFocusCtx = buildUiWindowContext(a16ForeignFocusActs, a16ForeignFocusWins);
    expect(a16ForeignFocusCtx.currentFocusPackages).toEqual(["com.other.app"]);
    expect(isSamePackageUiTransitionAllowed(a16BaseCtx, a16ForeignFocusCtx)).toBe(false);

    // Unresolved focus window (no matching visible window, or window without explicit package=) -> fail-closed (null -> false)
    const a16UnresolvedFocusActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{999 u0 GhostPopup}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const a16UnresolvedCtx = buildUiWindowContext(a16UnresolvedFocusActs, a16BaseWins);
    expect(a16UnresolvedCtx.currentFocusWindows).toEqual(["999|GhostPopup"]);
    expect(a16UnresolvedCtx.currentFocusPackages).toEqual([null]);
    expect(isSamePackageUiTransitionAllowed(a16BaseCtx, a16UnresolvedCtx)).toBe(false);

    const a16NoExplicitPkgWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{999 u0 GhostPopup}:",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=1820008}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const a16NoExplicitPkgCtx = buildUiWindowContext(a16UnresolvedFocusActs, a16NoExplicitPkgWins);
    expect(a16NoExplicitPkgCtx.currentFocusPackages).toEqual([null]);
    expect(isSamePackageUiTransitionAllowed(a16BaseCtx, a16NoExplicitPkgCtx)).toBe(false);

    // Android 11-15 parity: deduplicates mCurrentFocus and mFocusedApp when present in BOTH dumps
    const a15DualWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    package=com.android.systemui",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=81840048}",
      "    isVisible=true",
      "  Window #1 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/com.example.food.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const a15DualCtx = buildUiWindowContext(a16BaseActs, a15DualWins);
    expect(a15DualCtx.focusedAppComponents).toEqual(["com.example.food/com.example.food.HomeActivity"]);
    expect(a15DualCtx.currentFocusWindows).toEqual(["222|com.example.food/com.example.food.HomeActivity"]);
    expect(a15DualCtx.currentFocusPackages).toEqual(["com.example.food"]);
    expect(areUiWindowContextsEquivalent(a16BaseCtx, a15DualCtx)).toBe(true);
  });

  it("blocks strict UI access when NotificationShade, Keyguard, credential UI, or sensitive app appears only in dumpsys activity activities mCurrentFocus (Android 16)", async () => {
    const a16SafeWindows = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{111 u0 StatusBar}:",
      "    mOwnerUid=10042 package=com.android.systemui",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "    mAttrs={(0,0)(fillx96) ty=STATUS_BAR fl=0x81840048}",
      "  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
      "    mOwnerUid=10123 package=com.example.notes",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=0x81810100}",
      "  mTopFocusedDisplayId=0",
    ].join("\n");

    const buildA16Activities = (focusLines: string): string =>
      [
        "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
        "Display #0 (activities from top to bottom):",
        "  mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}",
        "  * Hist #0: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}",
        "    mVisibleRequested=true mVisible=true",
        "    state=RESUMED",
        focusLines,
        "  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}",
        "  KeyguardController:",
        "    mKeyguardShowing=false",
        "    mAodShowing=false",
      ].join("\n");

    const checkWithActivities = async (activitiesStdout: string) => {
      const { transport } = makeMockTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: activitiesStdout, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: a16SafeWindows, stderr: "", exitCode: 0, truncated: false };
      });
      return checkUiAccess(transport, "DEV-1", { mode: "strict" });
    };

    // 1. Safe Android 16 split layout -> ALLOWED with populated windowContext
    const safeRes = await checkWithActivities(
      buildA16Activities("  mCurrentFocus=Window{222 u0 com.example.notes/.MainActivity}"),
    );
    expect(safeRes.allowed).toBe(true);
    expect(safeRes.windowContext?.focusedAppComponents).toEqual([
      "com.example.notes/com.example.notes.MainActivity",
    ]);
    expect(safeRes.windowContext?.currentFocusWindows).toEqual([
      "222|com.example.notes/com.example.notes.MainActivity",
    ]);
    expect(safeRes.windowContext?.currentFocusPackages).toEqual(["com.example.notes"]);

    // 2. NotificationShade only in activities mCurrentFocus -> NOTIFICATION_SHADE_ACTIVE
    const shadeRes = await checkWithActivities(
      buildA16Activities("  mCurrentFocus=Window{901 u0 NotificationShade}"),
    );
    expect(shadeRes.allowed).toBe(false);
    expect(shadeRes.reason).toBe("NOTIFICATION_SHADE_ACTIVE");

    // 3. Keyguard only in activities mCurrentFocus (even with mKeyguardShowing=false) -> KEYGUARD_ACTIVE
    const keyguardRes = await checkWithActivities(
      buildA16Activities("  mCurrentFocus=Window{902 u0 StatusBarKeyguard}"),
    );
    expect(keyguardRes.allowed).toBe(false);
    expect(keyguardRes.reason).toBe("KEYGUARD_ACTIVE");

    // 4. Keyguard precedence over NotificationShade when both appear in activities mCurrentFocus
    const precedenceRes = await checkWithActivities(
      buildA16Activities(
        "  mCurrentFocus=Window{901 u0 NotificationShade}\n  mCurrentFocus=Window{902 u0 KeyguardBouncer}",
      ),
    );
    expect(precedenceRes.allowed).toBe(false);
    expect(precedenceRes.reason).toBe("KEYGUARD_ACTIVE");

    // 5. Credential UI (BiometricPrompt) only in activities mCurrentFocus -> SENSITIVE_APP_VISIBLE
    const credRes = await checkWithActivities(
      buildA16Activities("  mCurrentFocus=Window{903 u0 BiometricPrompt}"),
    );
    expect(credRes.allowed).toBe(false);
    expect(credRes.reason).toBe("SENSITIVE_APP_VISIBLE");

    // 6. Sensitive banking app only in activities mCurrentFocus -> SENSITIVE_APP_VISIBLE
    const sensitiveRes = await checkWithActivities(
      buildA16Activities("  mCurrentFocus=Window{904 u0 com.nu.production/com.nu.production.AuthActivity}"),
    );
    expect(sensitiveRes.allowed).toBe(false);
    expect(sensitiveRes.reason).toBe("SENSITIVE_APP_VISIBLE");
    expect(sensitiveRes.matchedPackages).toContain("com.nu.production");
  });

  it("distinguishes absent focus fields from explicit null/malformed focus across split dumps (fail-closed)", () => {
    const validFoodActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  RootTask #1: type=standard mode=fullscreen",
      "    * Task{123 #248 type=standard A=10248:br.com.brainweb.ifood}",
      "      * Hist #0: ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "        mVisibleRequested=true mVisible=true",
      "        state=RESUMED",
      "      mLastPausedActivity: ActivityRecord{999 u0 com.other.prev/.Prev t240}",
      "  mResumedActivity: ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "  mCurrentFocus=Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}",
      "  mFocusedApp=ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));

    const absentFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}:",
      "    package=br.com.brainweb.ifood",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));

    // Absent focus fields in dumpsys window windows (Android 16) do NOT mark focus unresolved
    expect(validFoodActs.hasUnresolvedCurrentFocus).toBe(false);
    expect(validFoodActs.hasUnresolvedFocusedApp).toBe(false);
    expect(absentFocusWins.hasUnresolvedCurrentFocus).toBe(false);
    expect(absentFocusWins.hasUnresolvedFocusedApp).toBe(false);

    const baseCtx = buildUiWindowContext(validFoodActs, absentFocusWins);
    expect(baseCtx.hasUnresolvedCurrentFocus).toBe(false);
    expect(baseCtx.hasUnresolvedFocusedApp).toBe(false);
    expect(baseCtx.currentFocusWindows).toEqual([
      "371295f|br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon",
    ]);
    expect(baseCtx.focusedAppComponents).toEqual([
      "br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon",
    ]);
    expect(areUiWindowContextsEquivalent(baseCtx, baseCtx)).toBe(true);
    expect(isSamePackageUiTransitionAllowed(baseCtx, baseCtx)).toBe(true);

    const validFoodWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}:",
      "    package=br.com.brainweb.ifood",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}",
      "  mFocusedApp=ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));

    // 1. mCurrentFocus=null in windows while activities still has valid Window{...} -> BLOCKED
    const nullCurrentFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}:",
      "    package=br.com.brainweb.ifood",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=null",
      "  mFocusedApp=ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(nullCurrentFocusWins.hasUnresolvedCurrentFocus).toBe(true);
    const nullWinCtx = buildUiWindowContext(validFoodActs, nullCurrentFocusWins);
    expect(nullWinCtx.hasUnresolvedCurrentFocus).toBe(true);
    expect(areUiWindowContextsEquivalent(baseCtx, nullWinCtx)).toBe(false);
    expect(areUiWindowContextsEquivalent(nullWinCtx, nullWinCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, nullWinCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(nullWinCtx, baseCtx)).toBe(false);

    // 2. mCurrentFocus=null in activities while windows still has valid Window{...} -> BLOCKED
    const nullCurrentFocusActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      "  mCurrentFocus=null",
      "  mFocusedApp=ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
    ].join("\n"));
    expect(nullCurrentFocusActs.hasUnresolvedCurrentFocus).toBe(true);
    const nullActCtx = buildUiWindowContext(nullCurrentFocusActs, validFoodWins);
    expect(areUiWindowContextsEquivalent(baseCtx, nullActCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, nullActCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(nullActCtx, baseCtx)).toBe(false);

    // 3. mFocusedApp=null in one dump while the other dump has valid mFocusedApp -> BLOCKED
    const nullFocusedAppWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}:",
      "    package=br.com.brainweb.ifood",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}",
      "  mFocusedApp=null",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(nullFocusedAppWins.hasUnresolvedFocusedApp).toBe(true);
    const nullFocusedAppCtx = buildUiWindowContext(validFoodActs, nullFocusedAppWins);
    expect(areUiWindowContextsEquivalent(baseCtx, nullFocusedAppCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(baseCtx, nullFocusedAppCtx)).toBe(false);
    expect(isSamePackageUiTransitionAllowed(nullFocusedAppCtx, baseCtx)).toBe(false);

    // 4. Malformed mCurrentFocus=garbage / Window{} / empty and malformed mFocusedApp=garbage -> BLOCKED
    for (const badFocusLine of [
      "  mCurrentFocus=garbage",
      "  mCurrentFocus=Window{}",
      "  mCurrentFocus=",
      "  mCurrentFocus=Window{371295f u0 br.com.brainweb.ifood/.AppIcon} trailing",
    ]) {
      const badActs = parseActivitiesDump([
        "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
        "Display #0: mCurrentRotation=ROTATION_0",
        "  mResumedActivity: ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
        badFocusLine,
        "  mFocusedApp=ActivityRecord{4904976 u0 br.com.brainweb.ifood/.AppIcon t248}",
      ].join("\n"));
      expect(badActs.hasUnresolvedCurrentFocus).toBe(true);
      const badCtx = buildUiWindowContext(badActs, validFoodWins);
      expect(areUiWindowContextsEquivalent(baseCtx, badCtx)).toBe(false);
      expect(isSamePackageUiTransitionAllowed(baseCtx, badCtx)).toBe(false);
    }

    for (const badAppLine of [
      "  mFocusedApp=garbage",
      "  mFocusedApp=",
      "  mFocusedApp=null (br.com.brainweb.ifood/.AppIcon)",
    ]) {
      const badWins = parseWindowsDump([
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}:",
        "    package=br.com.brainweb.ifood",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    isVisible=true",
        "  mCurrentFocus=Window{371295f u0 br.com.brainweb.ifood/br.com.brainweb.ifood.AppIcon}",
        badAppLine,
        "  mCurrentRotation=ROTATION_0",
      ].join("\n"));
      expect(badWins.hasUnresolvedFocusedApp).toBe(true);
      const badCtx = buildUiWindowContext(validFoodActs, badWins);
      expect(areUiWindowContextsEquivalent(baseCtx, badCtx)).toBe(false);
      expect(isSamePackageUiTransitionAllowed(baseCtx, badCtx)).toBe(false);
    }
  });

  it("ignores spoofed mCurrentFocus/mFocusedApp inside Window blocks, historic sections, ActivityRecord bodies, and embedded attributes", () => {
    const baseActsNoFocus = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const legitBaseWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const legitBaseCtx = buildUiWindowContext(baseActsNoFocus, legitBaseWins);

    // 1. Spoofed Window # title and Window # body containing mCurrentFocus=/mFocusedApp= MUST be ignored
    const spoofedWindowWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  Window #1 Window{999 u0 mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}}:",
      "    package=com.example.food",
      "    mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "    mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=1820008}",
      "    isVisible=true",
      "  mTopFocusedDisplayId=0",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(spoofedWindowWins.currentFocusWindows).toEqual([]);
    expect(spoofedWindowWins.focusedAppComponents).toEqual([]);
    expect(spoofedWindowWins.windows).toHaveLength(2);
    expect(
      isSamePackageUiTransitionAllowed(
        legitBaseCtx,
        buildUiWindowContext(baseActsNoFocus, spoofedWindowWins),
      ),
    ).toBe(false);

    // 2. Embedded mid-line mCurrentFocus= / mFocusedApp= outside Window blocks MUST be ignored
    const embeddedOutsideWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mDebugNote=ok mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity} mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(embeddedOutsideWins.currentFocusWindows).toEqual([]);
    expect(embeddedOutsideWins.focusedAppComponents).toEqual([]);

    // 3. Historic/ignored sections, mLastPausedActivity, ActivityRecord body, and embedded attributes in activities dump MUST be ignored
    const historicSpoofedActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10} mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  * Hist #0: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    mVisibleRequested=true mVisible=true",
      "    mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "    mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    state=RESUMED",
      "  mLastPausedActivity: ActivityRecord{old u0 com.example.old/.Old t1}",
      "    mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "    mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  Recent tasks:",
      "  * Recent #0: Task{123 #10}",
      "    mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  Event Log:",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  History:",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  LastPausedActivity:",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
    ].join("\n"));
    expect(historicSpoofedActs.currentFocusWindows).toEqual([]);
    expect(historicSpoofedActs.focusedAppComponents).toEqual([]);
    expect(historicSpoofedActs.hasUnresolvedCurrentFocus).toBe(false);
    expect(historicSpoofedActs.hasUnresolvedFocusedApp).toBe(false);

    const noFocusWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    expect(
      isSamePackageUiTransitionAllowed(
        legitBaseCtx,
        buildUiWindowContext(historicSpoofedActs, noFocusWins),
      ),
    ).toBe(false);

    // 4. A new Display #N section after Recent tasks resets ignored-section state
    const resetAfterRecentActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  Recent tasks:",
      "  mCurrentFocus=Window{999 u0 com.evil.app/.Fake}",
      "  mFocusedApp=ActivityRecord{999 u0 com.evil.app/.Fake t99}",
      "Display #1: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
    ].join("\n"));
    expect(resetAfterRecentActs.currentFocusWindows).toEqual([
      "222|com.example.food/com.example.food.HomeActivity",
    ]);
    expect(resetAfterRecentActs.focusedAppComponents).toEqual([
      "com.example.food/com.example.food.HomeActivity",
    ]);
    expect(resetAfterRecentActs.focusedPackages).toEqual(["com.example.food"]);
  });

  it("validates structural mFocusedApp syntax, rejects malformed values like 'garbage pkg/.Act', and preserves sensitive-app blocking", async () => {
    const baseActs = parseActivitiesDump([
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0: mCurrentRotation=ROTATION_0",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n"));
    const baseWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "  mFocusedApp=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));
    const baseCtx = buildUiWindowContext(baseActs, baseWins);

    // 1. All legitimate Android 10-16 mFocusedApp= structural formats pass
    const validFocusedAppValues = [
      "ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "ActivityRecord{abc u0 com.example.food/com.example.food.HomeActivity t10 f}",
      "ActivityRecord{4904976 u0 com.example.food/.HomeActivity t-1}",
      "ActivityRecord{abc u0 com.example.food/.HomeActivity t10 d0}",
      "ActivityRecord{abc u0 com.example.food/.HomeActivity}",
      "Token{def456 ActivityRecord{abc u0 com.example.food/.HomeActivity t10}}",
      "AppWindowToken{123abc token=Token{def456 ActivityRecord{abc u0 com.example.food/.HomeActivity t10}}}",
      "AppWindowToken{123abc token=ActivityRecord{abc u0 com.example.food/.HomeActivity t10}}",
      "AppWindowToken{123abc u0 com.example.food/.HomeActivity t10}",
      "com.example.food/.HomeActivity",
      "com.example.food/com.example.food.HomeActivity",
    ];
    for (const validRhs of validFocusedAppValues) {
      const parsedWin = parseWindowsDump([
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
        "    package=com.example.food",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    isVisible=true",
        "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
        `  mFocusedApp=${validRhs}`,
        "  mCurrentRotation=ROTATION_0",
      ].join("\n"));
      expect(parsedWin.hasUnresolvedFocusedApp, validRhs).toBe(false);
      expect(parsedWin.focusedAppComponents, validRhs).toEqual([
        "com.example.food/com.example.food.HomeActivity",
      ]);
      const ctx = buildUiWindowContext(baseActs, parsedWin);
      expect(areUiWindowContextsEquivalent(baseCtx, ctx), validRhs).toBe(true);
    }

    // 2. Malformed mFocusedApp= values (including 'garbage com.example.food/.HomeActivity') are rejected fail-closed
    const malformedFocusedAppValues = [
      "garbage com.example.food/.HomeActivity",
      "com.example.food/.HomeActivity trailing",
      "ActivityRecord{abc u0 com.example.food/.HomeActivity t10} trailing",
      "garbage ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "ActivityRecord{garbage com.example.food/.HomeActivity}",
      "ActivityRecord{abc u0 com.example.food/.HomeActivity garbage}",
      "Token{def456 garbage com.example.food/.HomeActivity}",
      "Token{def456 null}",
      "AppWindowToken{123abc token=garbage com.example.food/.HomeActivity}",
      "AppWindowToken{123abc token=Token{def456 null}}",
    ];
    const noFocusedAppWins = parseWindowsDump([
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    package=com.example.food",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
      "    isVisible=true",
      "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "  mCurrentRotation=ROTATION_0",
    ].join("\n"));

    for (const malformedRhs of malformedFocusedAppValues) {
      const badActs = parseActivitiesDump([
        "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
        "Display #0: mCurrentRotation=ROTATION_0",
        "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
        "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
        `  mFocusedApp=${malformedRhs}`,
      ].join("\n"));
      expect(badActs.hasUnresolvedFocusedApp, `acts: ${malformedRhs}`).toBe(true);
      expect(badActs.focusedAppComponents, `acts: ${malformedRhs}`).toEqual([]);
      const badActsCtx = buildUiWindowContext(badActs, noFocusedAppWins);
      expect(badActsCtx.hasUnresolvedFocusedApp, `acts ctx: ${malformedRhs}`).toBe(true);
      expect(areUiWindowContextsEquivalent(baseCtx, badActsCtx), `acts eq: ${malformedRhs}`).toBe(
        false,
      );
      expect(
        isSamePackageUiTransitionAllowed(baseCtx, badActsCtx),
        `acts trans: ${malformedRhs}`,
      ).toBe(false);

      const badWins = parseWindowsDump([
        "WINDOW MANAGER WINDOWS (dumpsys window windows)",
        "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
        "    package=com.example.food",
        "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=81810100}",
        "    isVisible=true",
        "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
        `  mFocusedApp=${malformedRhs}`,
        "  mCurrentRotation=ROTATION_0",
      ].join("\n"));
      expect(badWins.hasUnresolvedFocusedApp, `wins: ${malformedRhs}`).toBe(true);
      expect(badWins.focusedAppComponents, `wins: ${malformedRhs}`).toEqual([]);
      const badWinsCtx = buildUiWindowContext(baseActs, badWins);
      expect(areUiWindowContextsEquivalent(baseCtx, badWinsCtx), `wins eq: ${malformedRhs}`).toBe(
        false,
      );
      expect(
        isSamePackageUiTransitionAllowed(baseCtx, badWinsCtx),
        `wins trans: ${malformedRhs}`,
      ).toBe(false);
    }

    // 3. Fail-closed sensitive-app blocking is preserved even when mFocusedApp= is malformed
    const sensitiveMalformedWins = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    mOwnerUid=10123 package=com.example.food",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=0x81810100}",
      "  mCurrentFocus=Window{222 u0 com.example.food/com.example.food.HomeActivity}",
      "  mFocusedApp=garbage com.nu.production/.AuthActivity",
    ].join("\n");
    const safeFoodActs = [
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0:",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  * Hist #0: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    mVisibleRequested=true mVisible=true",
      "    state=RESUMED",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n");
    const { transport } = makeMockTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: safeFoodActs, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: sensitiveMalformedWins, stderr: "", exitCode: 0, truncated: false };
    });
    const sensitiveRes = await checkUiAccess(transport, "DEV-1", { mode: "strict" });
    expect(sensitiveRes.allowed).toBe(false);
    expect(sensitiveRes.reason).toBe("SENSITIVE_APP_VISIBLE");
    expect(sensitiveRes.matchedPackages).toContain("com.nu.production");

    const sensitiveMalformedActs = [
      "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
      "Display #0:",
      "  mResumedActivity: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "  * Hist #0: ActivityRecord{abc u0 com.example.food/.HomeActivity t10}",
      "    mVisibleRequested=true mVisible=true",
      "    state=RESUMED",
      "  mCurrentFocus=Window{222 u0 com.example.food/.HomeActivity}",
      "  mFocusedApp=garbage com.nu.production/.AuthActivity",
      "  KeyguardController:",
      "    mKeyguardShowing=false",
      "    mAodShowing=false",
    ].join("\n");
    const safeFoodWins = [
      "WINDOW MANAGER WINDOWS (dumpsys window windows)",
      "  Window #0 Window{222 u0 com.example.food/com.example.food.HomeActivity}:",
      "    mOwnerUid=10123 package=com.example.food",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=0x81810100}",
      "  mTopFocusedDisplayId=0",
    ].join("\n");
    const { transport: actsTransport } = makeMockTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: sensitiveMalformedActs, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: safeFoodWins, stderr: "", exitCode: 0, truncated: false };
    });
    const sensitiveActsRes = await checkUiAccess(actsTransport, "DEV-1", { mode: "strict" });
    expect(sensitiveActsRes.allowed).toBe(false);
    expect(sensitiveActsRes.reason).toBe("SENSITIVE_APP_VISIBLE");
    expect(sensitiveActsRes.matchedPackages).toContain("com.nu.production");
  });
});
