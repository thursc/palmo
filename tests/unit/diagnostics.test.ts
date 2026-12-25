import type { AdbShellProtocolProcess } from "@yume-chan/adb";
import { describe, expect, it, vi } from "vitest";

import {
  TangoAdbTransport,
  type AdbDeviceSummary,
  type AdbSessionLike,
  type AdbTransport,
} from "../../src/core/adb/transport.js";
import {
  getDeviceDiag,
  getDeviceInfo,
  listEnrichedDevices,
  normalizeOem,
  parseDfData,
  parseDumpsysBattery,
  parseDumpsysPowerWakelocks,
  parseMemInfo,
  parseWmSize,
} from "../../src/core/diag/diagnostics.js";

const SAMSUNG_BATTERY = `Current Battery Service state:
  AC powered: false
  USB powered: true
  Wireless powered: false
  Dock powered: false
  Max charging current: 500000
  status: 2
  health: 2
  present: true
  level: 82
  scale: 100
  voltage: 4180
  temperature: 315
  technology: Li-ion
  mSavedBatteryAsoc: 98
`;

const XIAOMI_BATTERY = `Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  Dock powered: false
  status: 5
  level: 100
  scale: 100
  temperature: 287
`;

const AOSP_BATTERY = `Current Battery Service state:
  AC powered: false
  USB powered: false
  Wireless powered: false
  Dock powered: false
  status: 3
  level: 54
  scale: 100
  temperature: 260
`;

const SAMSUNG_WM_SIZE = `Physical size: 1440x3088
Override size: 1080x2316
`;

const AOSP_WM_SIZE = `Physical size: 1080x2400
`;

const SAMSUNG_DF_WRAPPED = `Filesystem                                                  1K-blocks      Used Available Use% Mounted on
/dev/block/platform/soc/1d84000.ufshc/by-name/userdata
                                                           114328448  48123904  66073472  43% /data
`;

const XIAOMI_DF_SINGLE = `Filesystem       1K-blocks     Used Available Use% Mounted on
/dev/block/dm-45  55814144 33488486  22325658  60% /data
`;

const MEMINFO_STANDARD = `MemTotal:        7654320 kB
MemFree:          412340 kB
MemAvailable:    3124560 kB
Buffers:           45120 kB
Cached:          2456780 kB
`;

const MEMINFO_LEGACY = `MemTotal:        4096000 kB
MemFree:          512000 kB
Buffers:          128000 kB
Cached:           896000 kB
`;

const DUMPSYS_POWER_FIXTURE = `POWER MANAGER (dumpsys power)

Power Manager State:
  mDirty=0x0
  mWakefulness=Awake
  mWakefulnessChanging=false
  mIsPowered=true

Wake Locks: size=4
  PARTIAL_WAKE_LOCK              'RILJ' ACQ=-5s120ms (uid=1001 pid=2341 ws=WorkSource{1001})
  PARTIAL_WAKE_LOCK              '*alarm*' ACQ=-4m12s55ms (uid=1000 pid=1842)
  DOZE_WAKE_LOCK                 'DreamManagerService' DISABLED (uid=1000 pid=1520)
  PARTIAL_WAKE_LOCK              'AudioMix' ACQ=-1h2m3s456ms (uid=1041 pid=982)

Suspend Blockers: size=2
  PowerManagerService.WakeLocks: ref count=3
`;

function createMockTransport(options: {
  devices: readonly AdbDeviceSummary[];
  propsBySerial?: Record<string, Record<string, string>>;
  shellByCommand?: Record<string, string>;
}): AdbTransport {
  const propsBySerial = options.propsBySerial ?? {};
  const shellByCommand = options.shellByCommand ?? {};

  return {
    listDevices: vi.fn(async () => options.devices),
    getDeviceProps: vi.fn(async (serial, keys) => {
      const source = propsBySerial[serial] ?? {};
      const result: Record<string, string> = {};
      for (const key of keys) {
        result[key] = source[key] ?? "";
      }
      return result;
    }),
    shell: vi.fn(async (_serial, command) => {
      const key = Array.isArray(command) ? command.join(" ") : command;
      return {
        stdout: shellByCommand[key] ?? "",
        stderr: "",
        exitCode: 0,
        truncated: false,
      };
    }),
    enqueue: vi.fn(async (_serial, task) => task()),
  };
}

describe("normalizeOem", () => {
  it("normalizes Samsung, Xiaomi/Redmi/POCO, Google, Motorola, Oplus (OnePlus/OPPO/Realme), and other OEMs", () => {
    expect(normalizeOem({ manufacturer: "samsung", brand: "samsung" })).toBe("samsung");
    expect(normalizeOem({ manufacturer: "Xiaomi", brand: "Redmi" })).toBe("xiaomi");
    expect(normalizeOem({ manufacturer: "POCO", brand: "POCO" })).toBe("xiaomi");
    expect(normalizeOem({ manufacturer: "Unknown", miuiVersion: "V140" })).toBe("xiaomi");
    expect(normalizeOem({ manufacturer: "Google", brand: "google" })).toBe("google");
    expect(normalizeOem({ manufacturer: "motorola", brand: "motorola" })).toBe("motorola");
    expect(normalizeOem({ manufacturer: "LENOVO", brand: "moto" })).toBe("motorola");
    expect(normalizeOem({ manufacturer: "OnePlus", brand: "OnePlus" })).toBe("oplus");
    expect(normalizeOem({ manufacturer: "OPPO", brand: "OPPO" })).toBe("oplus");
    expect(normalizeOem({ manufacturer: "realme", brand: "realme" })).toBe("oplus");
    expect(normalizeOem({ manufacturer: "OPLUS", brand: "oplus" })).toBe("oplus");
    expect(normalizeOem({ manufacturer: "Nothing", brand: "Nothing" })).toBe("other");
  });
});

describe("diagnostic parsers", () => {
  it("parses battery state from Samsung, Xiaomi, and AOSP dumpsys fixtures", () => {
    expect(parseDumpsysBattery(SAMSUNG_BATTERY)).toEqual({
      level: 82,
      status: "charging",
      plugged: "usb",
      temperatureC: 31.5,
    });
    expect(parseDumpsysBattery(XIAOMI_BATTERY)).toEqual({
      level: 100,
      status: "full",
      plugged: "ac",
      temperatureC: 28.7,
    });
    expect(parseDumpsysBattery(AOSP_BATTERY)).toEqual({
      level: 54,
      status: "discharging",
      plugged: "none",
      temperatureC: 26,
    });
  });

  it("parses display resolution with and without override", () => {
    expect(parseWmSize(SAMSUNG_WM_SIZE)).toEqual({
      physical: { width: 1440, height: 3088 },
      override: { width: 1080, height: 2316 },
      active: { width: 1080, height: 2316 },
    });
    expect(parseWmSize(AOSP_WM_SIZE)).toEqual({
      physical: { width: 1080, height: 2400 },
      override: null,
      active: { width: 1080, height: 2400 },
    });
    expect(parseWmSize("")).toEqual({
      physical: null,
      override: null,
      active: null,
    });
  });

  it("parses single-line and wrapped df -k /data output", () => {
    expect(parseDfData(SAMSUNG_DF_WRAPPED)).toEqual({
      mountPoint: "/data",
      totalMb: 111649,
      usedMb: 46996,
      availableMb: 64525,
      usedPercent: 43,
    });
    expect(parseDfData(XIAOMI_DF_SINGLE)).toEqual({
      mountPoint: "/data",
      totalMb: 54506,
      usedMb: 32704,
      availableMb: 21802,
      usedPercent: 60,
    });
    expect(parseDfData("")).toBeNull();
  });

  it("parses /proc/meminfo with and without MemAvailable", () => {
    expect(parseMemInfo(MEMINFO_STANDARD)).toEqual({
      totalMb: 7475,
      freeMb: 403,
      availableMb: 3051,
      usedMb: 4424,
      usedPercent: 59,
    });
    expect(parseMemInfo(MEMINFO_LEGACY)).toEqual({
      totalMb: 4000,
      freeMb: 500,
      availableMb: 1500,
      usedMb: 2500,
      usedPercent: 63,
    });
    expect(parseMemInfo("invalid")).toBeNull();
  });

  it("parses active wakelocks sorted by duration descending and excludes DISABLED entries", () => {
    const power = parseDumpsysPowerWakelocks(DUMPSYS_POWER_FIXTURE, 2);
    expect(power).toEqual({
      wakefulness: "Awake",
      activeWakelockCount: 3,
      topWakelocks: [
        {
          type: "PARTIAL_WAKE_LOCK",
          tag: "AudioMix",
          uid: 1041,
          pid: 982,
          acquiredMs: 3_723_456,
        },
        {
          type: "PARTIAL_WAKE_LOCK",
          tag: "*alarm*",
          uid: 1000,
          pid: 1842,
          acquiredMs: 252_055,
        },
      ],
    });
  });
});

describe("getDeviceInfo, getDeviceDiag, and listEnrichedDevices", () => {
  it("returns structured DeviceInfo for a Samsung device with no raw dumpsys leakage", async () => {
    const transport = createMockTransport({
      devices: [{ serial: "SAM123", state: "device", model: "SM_S928B" }],
      propsBySerial: {
        SAM123: {
          "ro.product.model": "SM-S928B",
          "ro.product.manufacturer": "samsung",
          "ro.product.brand": "samsung",
          "ro.build.version.release": "15",
          "ro.build.version.sdk": "35",
          "ro.miui.ui.version.name": "",
        },
      },
      shellByCommand: {
        "dumpsys battery": SAMSUNG_BATTERY,
        "wm size": SAMSUNG_WM_SIZE,
        "df -k /data": SAMSUNG_DF_WRAPPED,
      },
    });

    const info = await getDeviceInfo(transport);
    expect(info).toEqual({
      serial: "SAM123",
      state: "device",
      model: "SM-S928B",
      manufacturer: "samsung",
      brand: "samsung",
      oem: "samsung",
      androidVersion: "15",
      sdkInt: 35,
      battery: {
        level: 82,
        status: "charging",
        plugged: "usb",
        temperatureC: 31.5,
      },
      display: {
        physical: { width: 1440, height: 3088 },
        override: { width: 1080, height: 2316 },
        active: { width: 1080, height: 2316 },
      },
      storage: {
        mountPoint: "/data",
        totalMb: 111649,
        usedMb: 46996,
        availableMb: 64525,
        usedPercent: 43,
      },
    });

    const serialized = JSON.stringify(info);
    expect(serialized).not.toContain("Current Battery Service state");
    expect(serialized).not.toContain("mSavedBatteryAsoc");
  });

  it("returns structured DeviceDiag for a Xiaomi device with zero raw dumpsys", async () => {
    const transport = createMockTransport({
      devices: [{ serial: "XIA456", state: "device" }],
      propsBySerial: {
        XIA456: {
          "ro.product.model": "23127PN0CG",
          "ro.product.manufacturer": "Xiaomi",
          "ro.product.brand": "Xiaomi",
          "ro.miui.ui.version.name": "V816",
        },
      },
      shellByCommand: {
        "dumpsys battery": XIAOMI_BATTERY,
        "dumpsys power": DUMPSYS_POWER_FIXTURE,
        "cat /proc/meminfo": MEMINFO_STANDARD,
        "df -k /data": XIAOMI_DF_SINGLE,
      },
    });

    const diag = await getDeviceDiag(transport, "XIA456");
    expect(diag.serial).toBe("XIA456");
    expect(diag.oem).toBe("xiaomi");
    expect(diag.battery.level).toBe(100);
    expect(diag.power.wakefulness).toBe("Awake");
    expect(diag.power.activeWakelockCount).toBe(3);
    expect(diag.power.topWakelocks).toHaveLength(3);
    expect(diag.memory?.usedMb).toBe(4424);
    expect(diag.storage?.usedPercent).toBe(60);

    const serialized = JSON.stringify(diag);
    expect(serialized).not.toContain("POWER MANAGER (dumpsys power)");
    expect(serialized).not.toContain("Suspend Blockers:");
    expect(serialized).not.toContain("Current Battery Service state");
  });

  it("enriches ready devices and skips shell calls for unauthorized/offline devices", async () => {
    const transport = createMockTransport({
      devices: [
        { serial: "PIX1", state: "device", model: "Pixel_9" },
        { serial: "UNAUTH1", state: "unauthorized" },
        { serial: "OFF1", state: "offline" },
      ],
      propsBySerial: {
        PIX1: {
          "ro.product.model": "Pixel 9",
          "ro.product.manufacturer": "Google",
          "ro.product.brand": "google",
          "ro.build.version.release": "16",
          "ro.build.version.sdk": "36",
          "ro.miui.ui.version.name": "",
        },
      },
    });

    const listed = await listEnrichedDevices(transport);
    expect(listed).toEqual([
      {
        serial: "PIX1",
        state: "device",
        model: "Pixel 9",
        manufacturer: "Google",
        oem: "google",
        androidVersion: "16",
        sdkInt: 36,
      },
      {
        serial: "UNAUTH1",
        state: "unauthorized",
        model: null,
        manufacturer: null,
        oem: "other",
        androidVersion: null,
        sdkInt: null,
      },
      {
        serial: "OFF1",
        state: "offline",
        model: null,
        manufacturer: null,
        oem: "other",
        androidVersion: null,
        sdkInt: null,
      },
    ]);
    expect(transport.getDeviceProps).toHaveBeenCalledTimes(1);
    expect(transport.getDeviceProps).toHaveBeenCalledWith("PIX1", expect.any(Array));
  });

  it("filters listEnrichedDevices by requested serial and propagates ADB_UNAVAILABLE", async () => {
    const transport = createMockTransport({
      devices: [
        { serial: "PIX1", state: "device" },
        { serial: "SAM2", state: "device" },
      ],
      propsBySerial: {
        PIX1: {
          "ro.product.model": "Pixel 9",
          "ro.product.manufacturer": "Google",
          "ro.product.brand": "google",
          "ro.build.version.release": "16",
          "ro.build.version.sdk": "36",
          "ro.miui.ui.version.name": "",
        },
      },
    });

    const filtered = await listEnrichedDevices(transport, "PIX1");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.serial).toBe("PIX1");
    expect(transport.getDeviceProps).toHaveBeenCalledTimes(1);

    const unavailableTransport: AdbTransport = {
      ...transport,
      getDeviceProps: vi.fn(async () => {
        const { PalmoError } = await import("../../src/core/types.js");
        throw new PalmoError({
          code: "ADB_UNAVAILABLE",
          message: "ADB server stopped.",
          retryable: true,
        });
      }),
    };
    await expect(listEnrichedDevices(unavailableTransport, "PIX1")).rejects.toMatchObject({
      code: "ADB_UNAVAILABLE",
      retryable: true,
    });
  });

  it("fails with typed errors without raw output when diagnostic shell commands fail or truncate", async () => {
    const makeTransportWithShellResult = (
      failingCmd: string,
      override: { exitCode: number | null; truncated: boolean; stdout?: string },
    ): AdbTransport => ({
      listDevices: async () => [{ serial: "DEV1", state: "device" }],
      getDeviceProps: async () => ({
        "ro.product.model": "Pixel 9",
        "ro.product.manufacturer": "Google",
        "ro.product.brand": "google",
        "ro.build.version.release": "16",
        "ro.build.version.sdk": "36",
        "ro.miui.ui.version.name": "",
      }),
      shell: async (_serial, command) => {
        const key = Array.isArray(command) ? command.join(" ") : command;
        if (key === failingCmd) {
          return {
            stdout: override.stdout ?? "RAW_DUMPSYS_SECRET_LINE",
            stderr: "permission denied",
            exitCode: override.exitCode,
            truncated: override.truncated,
          };
        }
        return {
          stdout:
            key === "dumpsys battery"
              ? AOSP_BATTERY
              : key === "wm size"
                ? AOSP_WM_SIZE
                : key === "cat /proc/meminfo"
                  ? MEMINFO_STANDARD
                  : XIAOMI_DF_SINGLE,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
      enqueue: async (_serial, task) => task(),
    });

    await expect(
      getDeviceDiag(
        makeTransportWithShellResult("dumpsys power", { exitCode: 1, truncated: false }),
      ),
    ).rejects.toMatchObject({
      code: "DIAGNOSTIC_COMMAND_FAILED",
      retryable: false,
    });

    try {
      await getDeviceDiag(
        makeTransportWithShellResult("dumpsys power", {
          exitCode: 0,
          truncated: true,
          stdout: "RAW_DUMPSYS_SECRET_LINE",
        }),
      );
      expect.fail("Expected DIAGNOSTIC_OUTPUT_TRUNCATED");
    } catch (error) {
      expect(error).toMatchObject({
        code: "DIAGNOSTIC_OUTPUT_TRUNCATED",
        retryable: false,
      });
      expect(String(error)).not.toContain("RAW_DUMPSYS_SECRET_LINE");
    }

    await expect(
      getDeviceInfo(
        makeTransportWithShellResult("wm size", { exitCode: 2, truncated: false }),
      ),
    ).rejects.toMatchObject({
      code: "DIAGNOSTIC_COMMAND_FAILED",
      retryable: false,
    });

    await expect(
      getDeviceInfo(
        makeTransportWithShellResult("df -k /data", { exitCode: 0, truncated: true }),
      ),
    ).rejects.toMatchObject({
      code: "DIAGNOSTIC_OUTPUT_TRUNCATED",
      retryable: false,
    });
  });

  it("executes all 5 getDeviceDiag queries concurrently (peak=5) through real TangoAdbTransport + SerialQueue (R2)", async () => {
    let activeSpawns = 0;
    let peakSpawns = 0;
    let entered = 0;
    let releaseAll!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });

    const textStream = (text: string): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) {
            controller.enqueue(new TextEncoder().encode(text));
          }
          controller.close();
        },
      });

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command) => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            activeSpawns += 1;
            peakSpawns = Math.max(peakSpawns, activeSpawns);
            entered += 1;
            if (entered === 5) {
              releaseAll();
            }

            let stdout = "";
            if (cmd.includes("getprop")) {
              stdout = [
                "[ro.product.model]: [Pixel 9]",
                "[ro.product.manufacturer]: [Google]",
                "[ro.product.brand]: [google]",
                "[ro.miui.ui.version.name]: []",
              ].join("\n");
            } else if (cmd.includes("dumpsys") && cmd.includes("battery")) {
              stdout = AOSP_BATTERY;
            } else if (cmd.includes("dumpsys") && cmd.includes("power")) {
              stdout = DUMPSYS_POWER_FIXTURE;
            } else if (cmd.includes("/proc/meminfo")) {
              stdout = MEMINFO_STANDARD;
            } else if (cmd.includes("/data")) {
              stdout = XIAOMI_DF_SINGLE;
            }

            return {
              stdin: new WritableStream(),
              stdout: textStream(stdout),
              stderr: textStream(""),
              exited: barrier.then(() => {
                activeSpawns -= 1;
                return 0;
              }),
              kill: vi.fn(),
            } as unknown as AdbShellProtocolProcess;
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: vi.fn(async () => undefined),
    };

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [
          {
            serial: "DIAG-PAR-1",
            state: "device",
            transportId: 1n,
          } as unknown as import("@yume-chan/adb").AdbServerClient.Device,
        ]),
        createAdb: vi.fn(async () => session),
      },
    });

    try {
      const diag = await getDeviceDiag(transport, "DIAG-PAR-1");
      expect(peakSpawns).toBe(5);
      expect(diag.serial).toBe("DIAG-PAR-1");
      expect(diag.oem).toBe("google");
      expect(diag.battery.level).toBe(54);
      expect(diag.power.activeWakelockCount).toBe(3);
      expect(diag.memory?.usedMb).toBe(4424);
      expect(diag.storage?.usedPercent).toBe(60);
    } finally {
      await transport.close();
    }
  });
});
