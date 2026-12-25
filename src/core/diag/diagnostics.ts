import {
  resolveDevice,
  type AdbDeviceState,
  type AdbTransport,
} from "../adb/transport.js";
import { PalmoError } from "../types.js";

export type NormalizedOem = "samsung" | "xiaomi" | "google" | "motorola" | "oplus" | "other";

export type BatteryStatus = "unknown" | "charging" | "discharging" | "not_charging" | "full";
export type BatteryPlugged = "ac" | "usb" | "wireless" | "dock" | "none";

export interface BatterySummary {
  readonly level: number | null;
  readonly status: BatteryStatus;
  readonly plugged: BatteryPlugged;
  readonly temperatureC: number | null;
}

export interface DisplayResolution {
  readonly width: number;
  readonly height: number;
}

export interface DisplaySummary {
  readonly physical: DisplayResolution | null;
  readonly override: DisplayResolution | null;
  readonly active: DisplayResolution | null;
}

export interface StorageSummary {
  readonly mountPoint: string;
  readonly totalMb: number;
  readonly usedMb: number;
  readonly availableMb: number;
  readonly usedPercent: number;
}

export interface MemorySummary {
  readonly totalMb: number;
  readonly freeMb: number;
  readonly availableMb: number;
  readonly usedMb: number;
  readonly usedPercent: number;
}

export interface WakelockEntry {
  readonly type: string;
  readonly tag: string;
  readonly uid: number | null;
  readonly pid: number | null;
  readonly acquiredMs: number | null;
}

export interface PowerSummary {
  readonly wakefulness: string | null;
  readonly activeWakelockCount: number;
  readonly topWakelocks: readonly WakelockEntry[];
}

export interface EnrichedDeviceSummary {
  readonly serial: string;
  readonly state: AdbDeviceState;
  readonly model: string | null;
  readonly manufacturer: string | null;
  readonly oem: NormalizedOem;
  readonly androidVersion: string | null;
  readonly sdkInt: number | null;
}

export interface DeviceInfo {
  readonly serial: string;
  readonly state: AdbDeviceState;
  readonly model: string;
  readonly manufacturer: string;
  readonly brand: string;
  readonly oem: NormalizedOem;
  readonly androidVersion: string;
  readonly sdkInt: number | null;
  readonly battery: BatterySummary;
  readonly display: DisplaySummary;
  readonly storage: StorageSummary | null;
}

export interface DeviceDiag {
  readonly serial: string;
  readonly model: string;
  readonly oem: NormalizedOem;
  readonly battery: BatterySummary;
  readonly power: PowerSummary;
  readonly memory: MemorySummary | null;
  readonly storage: StorageSummary | null;
}

const DEVICE_INFO_PROP_KEYS = [
  "ro.product.model",
  "ro.product.manufacturer",
  "ro.product.brand",
  "ro.build.version.release",
  "ro.build.version.sdk",
  "ro.miui.ui.version.name",
] as const;

const DEVICE_DIAG_PROP_KEYS = [
  "ro.product.model",
  "ro.product.manufacturer",
  "ro.product.brand",
  "ro.miui.ui.version.name",
] as const;

export function normalizeOem(input: {
  readonly manufacturer?: string | undefined;
  readonly brand?: string | undefined;
  readonly miuiVersion?: string | undefined;
}): NormalizedOem {
  const manufacturer = (input.manufacturer ?? "").trim().toLowerCase();
  const brand = (input.brand ?? "").trim().toLowerCase();
  const miuiVersion = (input.miuiVersion ?? "").trim();

  if (manufacturer.includes("samsung") || brand.includes("samsung")) {
    return "samsung";
  }

  if (
    manufacturer.includes("xiaomi") ||
    manufacturer.includes("redmi") ||
    manufacturer.includes("poco") ||
    manufacturer.includes("blackshark") ||
    brand.includes("xiaomi") ||
    brand.includes("redmi") ||
    brand.includes("poco") ||
    brand.includes("blackshark") ||
    miuiVersion.length > 0
  ) {
    return "xiaomi";
  }

  if (manufacturer.includes("google") || brand.includes("google")) {
    return "google";
  }

  if (
    manufacturer.includes("motorola") ||
    brand.includes("motorola") ||
    brand === "moto" ||
    brand.startsWith("moto ")
  ) {
    return "motorola";
  }

  if (
    manufacturer.includes("oneplus") ||
    manufacturer.includes("oppo") ||
    manufacturer.includes("realme") ||
    manufacturer.includes("oplus") ||
    brand.includes("oneplus") ||
    brand.includes("oppo") ||
    brand.includes("realme") ||
    brand.includes("oplus")
  ) {
    return "oplus";
  }

  return "other";
}

function parseInteger(raw: string | undefined): number | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function mapBatteryStatus(code: number | null): BatteryStatus {
  switch (code) {
    case 2:
      return "charging";
    case 3:
      return "discharging";
    case 4:
      return "not_charging";
    case 5:
      return "full";
    default:
      return "unknown";
  }
}

export function parseDumpsysBattery(output: string): BatterySummary {
  let rawLevel: number | null = null;
  let scale: number | null = null;
  let statusCode: number | null = null;
  let rawTemp: number | null = null;
  let acPowered = false;
  let usbPowered = false;
  let wirelessPowered = false;
  let dockPowered = false;

  for (const rawLine of output.replaceAll("\r\n", "\n").split("\n")) {
    const line = rawLine.trim();
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) {
      continue;
    }

    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    switch (key) {
      case "level":
        rawLevel = parseInteger(value);
        break;
      case "scale":
        scale = parseInteger(value);
        break;
      case "status":
        statusCode = parseInteger(value);
        break;
      case "temperature":
        rawTemp = parseInteger(value);
        break;
      case "ac powered":
        acPowered = value.toLowerCase() === "true";
        break;
      case "usb powered":
        usbPowered = value.toLowerCase() === "true";
        break;
      case "wireless powered":
        wirelessPowered = value.toLowerCase() === "true";
        break;
      case "dock powered":
        dockPowered = value.toLowerCase() === "true";
        break;
      default:
        break;
    }
  }

  let level: number | null = null;
  if (rawLevel !== null) {
    if (scale !== null && scale > 0 && scale !== 100) {
      level = Math.max(0, Math.min(100, Math.round((rawLevel / scale) * 100)));
    } else {
      level = Math.max(0, Math.min(100, rawLevel));
    }
  }

  let plugged: BatteryPlugged = "none";
  if (acPowered) {
    plugged = "ac";
  } else if (usbPowered) {
    plugged = "usb";
  } else if (wirelessPowered) {
    plugged = "wireless";
  } else if (dockPowered) {
    plugged = "dock";
  }

  const temperatureC = rawTemp !== null ? Math.round(rawTemp) / 10 : null;

  return {
    level,
    status: mapBatteryStatus(statusCode),
    plugged,
    temperatureC,
  };
}

export function parseWmSize(output: string): DisplaySummary {
  let physical: DisplayResolution | null = null;
  let override: DisplayResolution | null = null;

  for (const rawLine of output.replaceAll("\r\n", "\n").split("\n")) {
    const physicalMatch = /Physical size:\s*(\d+)x(\d+)/i.exec(rawLine);
    if (physicalMatch?.[1] !== undefined && physicalMatch[2] !== undefined) {
      physical = {
        width: Number.parseInt(physicalMatch[1], 10),
        height: Number.parseInt(physicalMatch[2], 10),
      };
      continue;
    }

    const overrideMatch = /Override size:\s*(\d+)x(\d+)/i.exec(rawLine);
    if (overrideMatch?.[1] !== undefined && overrideMatch[2] !== undefined) {
      override = {
        width: Number.parseInt(overrideMatch[1], 10),
        height: Number.parseInt(overrideMatch[2], 10),
      };
    }
  }

  return {
    physical,
    override,
    active: override ?? physical,
  };
}

export function parseDfData(output: string): StorageSummary | null {
  const lines = output
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return null;
  }

  const bodyLines = lines[0]?.toLowerCase().startsWith("filesystem") ? lines.slice(1) : lines;
  if (bodyLines.length === 0) {
    return null;
  }

  // Joining handles both single-line rows and wrapped long device-mapper paths.
  const joined = bodyLines.join(" ");
  const rowRe = /(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(\/\S*)/g;
  const matches = [...joined.matchAll(rowRe)];

  if (matches.length === 0) {
    return null;
  }

  const preferred =
    matches.find((match) => match[5] === "/data") ?? matches[0];
  if (
    preferred?.[1] === undefined ||
    preferred[2] === undefined ||
    preferred[3] === undefined ||
    preferred[4] === undefined ||
    preferred[5] === undefined
  ) {
    return null;
  }

  const totalKb = Number.parseInt(preferred[1], 10);
  const usedKb = Number.parseInt(preferred[2], 10);
  const availableKb = Number.parseInt(preferred[3], 10);
  const usedPercent = Math.max(0, Math.min(100, Number.parseInt(preferred[4], 10)));

  return {
    mountPoint: preferred[5],
    totalMb: Math.round(totalKb / 1024),
    usedMb: Math.round(usedKb / 1024),
    availableMb: Math.round(availableKb / 1024),
    usedPercent,
  };
}

export function parseMemInfo(output: string): MemorySummary | null {
  const valuesKb = new Map<string, number>();

  for (const rawLine of output.replaceAll("\r\n", "\n").split("\n")) {
    const match = /^([A-Za-z0-9_()]+):\s*(\d+)\s*kB/i.exec(rawLine.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      valuesKb.set(match[1], Number.parseInt(match[2], 10));
    }
  }

  const totalKb = valuesKb.get("MemTotal");
  const freeKb = valuesKb.get("MemFree");
  if (totalKb === undefined || freeKb === undefined) {
    return null;
  }

  const availableKb =
    valuesKb.get("MemAvailable") ??
    freeKb + (valuesKb.get("Buffers") ?? 0) + (valuesKb.get("Cached") ?? 0);

  const totalMb = Math.round(totalKb / 1024);
  const freeMb = Math.round(freeKb / 1024);
  const availableMb = Math.round(availableKb / 1024);
  const usedMb = Math.max(0, totalMb - availableMb);
  const usedPercent =
    totalMb > 0 ? Math.max(0, Math.min(100, Math.round((usedMb / totalMb) * 100))) : 0;

  return {
    totalMb,
    freeMb,
    availableMb,
    usedMb,
    usedPercent,
  };
}

function parseAndroidDurationMs(rawDuration: string): number | null {
  const cleaned = rawDuration.replace(/^[+-]/, "").trim();
  if (cleaned.length === 0) {
    return null;
  }

  let totalMs = 0;
  let matchedAny = false;
  const tokenRe = /(\d+)(d|h|ms|m|s)/g;

  for (const match of cleaned.matchAll(tokenRe)) {
    const rawAmount = match[1];
    const unit = match[2];
    if (rawAmount === undefined || unit === undefined) {
      continue;
    }

    const amount = Number.parseInt(rawAmount, 10);
    matchedAny = true;

    switch (unit) {
      case "d":
        totalMs += amount * 86_400_000;
        break;
      case "h":
        totalMs += amount * 3_600_000;
        break;
      case "m":
        totalMs += amount * 60_000;
        break;
      case "s":
        totalMs += amount * 1_000;
        break;
      case "ms":
        totalMs += amount;
        break;
      default:
        break;
    }
  }

  return matchedAny ? totalMs : null;
}

export function parseDumpsysPowerWakelocks(output: string, maxItems = 10): PowerSummary {
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  let wakefulness: string | null = null;
  let inWakeLocksSection = false;
  let wakeLocksIndent = 0;
  const activeWakelocks: WakelockEntry[] = [];

  for (const line of lines) {
    if (wakefulness === null) {
      const wakeMatch = /^\s*mWakefulness=([A-Za-z0-9_]+)/.exec(line);
      if (wakeMatch?.[1] !== undefined) {
        wakefulness = wakeMatch[1];
      }
    }

    if (!inWakeLocksSection) {
      if (/^\s*Wake Locks:\s*size=\d+/i.test(line)) {
        inWakeLocksSection = true;
        wakeLocksIndent = Math.max(0, line.search(/\S/));
      }
      continue;
    }

    // Section ends on blank line or a sibling/outer header at <= Wake Locks indent.
    const lineIndent = line.search(/\S/);
    if (lineIndent === -1 || lineIndent <= wakeLocksIndent) {
      inWakeLocksSection = false;
      continue;
    }

    const entryMatch = /^\s+([A-Z0-9_]+)\s+'([^']*)'(.*)$/.exec(line);
    if (entryMatch?.[1] === undefined || entryMatch[2] === undefined) {
      continue;
    }

    const type = entryMatch[1];
    const tag = entryMatch[2];
    const rest = entryMatch[3] ?? "";

    // Disabled wakelocks are suppressed and not holding the device awake.
    if (/\bDISABLED\b/.test(rest)) {
      continue;
    }

    const acqMatch = /\bACQ=([+-]?[0-9dhms]+)/.exec(rest);
    const uidMatch = /\buid=(\d+)/.exec(rest);
    const pidMatch = /\bpid=(\d+)/.exec(rest);

    activeWakelocks.push({
      type,
      tag,
      uid: uidMatch?.[1] !== undefined ? Number.parseInt(uidMatch[1], 10) : null,
      pid: pidMatch?.[1] !== undefined ? Number.parseInt(pidMatch[1], 10) : null,
      acquiredMs: acqMatch?.[1] !== undefined ? parseAndroidDurationMs(acqMatch[1]) : null,
    });
  }

  const sorted = [...activeWakelocks].sort((a, b) => {
    const aMs = a.acquiredMs ?? -1;
    const bMs = b.acquiredMs ?? -1;
    return bMs - aMs;
  });

  const limit = Math.max(0, maxItems);

  return {
    wakefulness,
    activeWakelockCount: activeWakelocks.length,
    topWakelocks: sorted.slice(0, limit),
  };
}

async function runDiagnosticCommand(
  transport: AdbTransport,
  serial: string,
  argv: readonly string[],
  label: string,
  options?: { readonly allowConcurrent?: boolean },
): Promise<string> {
  const result =
    options?.allowConcurrent === true
      ? await transport.shell(serial, argv, { allowConcurrent: true })
      : await transport.shell(serial, argv);

  if (result.exitCode !== null && result.exitCode !== 0) {
    throw new PalmoError({
      code: "DIAGNOSTIC_COMMAND_FAILED",
      message: `Diagnostic command "${label}" failed on device "${serial}" with exit code ${result.exitCode}.`,
      retryable: false,
    });
  }

  if (result.truncated) {
    throw new PalmoError({
      code: "DIAGNOSTIC_OUTPUT_TRUNCATED",
      message: `Diagnostic command "${label}" output exceeded the safe buffer limit on device "${serial}".`,
      retryable: false,
    });
  }

  return result.stdout;
}

export async function listEnrichedDevices(
  transport: AdbTransport,
  requestedSerial?: string,
): Promise<readonly EnrichedDeviceSummary[]> {
  const normalizedSerial = requestedSerial?.trim();
  if (
    requestedSerial !== undefined &&
    (normalizedSerial === undefined || normalizedSerial.length === 0)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Device serial cannot be empty.",
      retryable: false,
    });
  }

  const allDevices = await transport.listDevices();
  const devices =
    normalizedSerial !== undefined
      ? allDevices.filter((device) => device.serial === normalizedSerial)
      : allDevices;
  const enriched: EnrichedDeviceSummary[] = [];

  for (const device of devices) {
    if (device.state !== "device") {
      enriched.push({
        serial: device.serial,
        state: device.state,
        model: device.model ?? null,
        manufacturer: null,
        oem: "other",
        androidVersion: null,
        sdkInt: null,
      });
      continue;
    }

    try {
      const props = await transport.getDeviceProps(device.serial, DEVICE_INFO_PROP_KEYS);
      const model = props["ro.product.model"] || device.model || null;
      const manufacturer = props["ro.product.manufacturer"] || null;
      const brand = props["ro.product.brand"] || undefined;
      const miuiVersion = props["ro.miui.ui.version.name"] || undefined;
      const androidVersion = props["ro.build.version.release"] || null;
      const sdkInt = parseInteger(props["ro.build.version.sdk"]);

      enriched.push({
        serial: device.serial,
        state: device.state,
        model,
        manufacturer,
        oem: normalizeOem({
          manufacturer: manufacturer ?? undefined,
          brand,
          miuiVersion,
        }),
        androidVersion,
        sdkInt,
      });
    } catch (error) {
      if (error instanceof PalmoError && error.code === "ADB_UNAVAILABLE") {
        throw error;
      }
      enriched.push({
        serial: device.serial,
        state: device.state,
        model: device.model ?? null,
        manufacturer: null,
        oem: "other",
        androidVersion: null,
        sdkInt: null,
      });
    }
  }

  return enriched;
}

export async function getDeviceInfo(
  transport: AdbTransport,
  requestedSerial?: string,
  env?: NodeJS.ProcessEnv,
): Promise<DeviceInfo> {
  const device = await resolveDevice(transport, requestedSerial, env);

  return transport.enqueue(device.serial, async () => {
    const props = await transport.getDeviceProps(device.serial, DEVICE_INFO_PROP_KEYS);
    const batteryOut = await runDiagnosticCommand(
      transport,
      device.serial,
      ["dumpsys", "battery"],
      "dumpsys battery",
    );
    const displayOut = await runDiagnosticCommand(
      transport,
      device.serial,
      ["wm", "size"],
      "wm size",
    );
    const storageOut = await runDiagnosticCommand(
      transport,
      device.serial,
      ["df", "-k", "/data"],
      "df -k /data",
    );

    const model = props["ro.product.model"] || device.model || "unknown";
    const manufacturer = props["ro.product.manufacturer"] || "unknown";
    const brand = props["ro.product.brand"] || manufacturer;
    const miuiVersion = props["ro.miui.ui.version.name"] || undefined;
    const androidVersion = props["ro.build.version.release"] || "unknown";
    const sdkInt = parseInteger(props["ro.build.version.sdk"]);

    return {
      serial: device.serial,
      state: device.state,
      model,
      manufacturer,
      brand,
      oem: normalizeOem({ manufacturer, brand, miuiVersion }),
      androidVersion,
      sdkInt,
      battery: parseDumpsysBattery(batteryOut),
      display: parseWmSize(displayOut),
      storage: parseDfData(storageOut),
    };
  });
}

export async function getDeviceDiag(
  transport: AdbTransport,
  requestedSerial?: string,
  env?: NodeJS.ProcessEnv,
): Promise<DeviceDiag> {
  const device = await resolveDevice(transport, requestedSerial, env);

  return transport.enqueue(device.serial, async () => {
    const concurrentOpts = { allowConcurrent: true } as const;
    const [propsRes, batteryRes, powerRes, memRes, storageRes] = await Promise.allSettled([
      transport.getDeviceProps(device.serial, DEVICE_DIAG_PROP_KEYS, concurrentOpts),
      runDiagnosticCommand(
        transport,
        device.serial,
        ["dumpsys", "battery"],
        "dumpsys battery",
        concurrentOpts,
      ),
      runDiagnosticCommand(
        transport,
        device.serial,
        ["dumpsys", "power"],
        "dumpsys power",
        concurrentOpts,
      ),
      runDiagnosticCommand(
        transport,
        device.serial,
        ["cat", "/proc/meminfo"],
        "cat /proc/meminfo",
        concurrentOpts,
      ),
      runDiagnosticCommand(
        transport,
        device.serial,
        ["df", "-k", "/data"],
        "df -k /data",
        concurrentOpts,
      ),
    ]);

    if (propsRes.status === "rejected") {
      throw propsRes.reason;
    }
    if (batteryRes.status === "rejected") {
      throw batteryRes.reason;
    }
    if (powerRes.status === "rejected") {
      throw powerRes.reason;
    }
    if (memRes.status === "rejected") {
      throw memRes.reason;
    }
    if (storageRes.status === "rejected") {
      throw storageRes.reason;
    }

    const props = propsRes.value;
    const batteryOut = batteryRes.value;
    const powerOut = powerRes.value;
    const memOut = memRes.value;
    const storageOut = storageRes.value;

    const model = props["ro.product.model"] || device.model || "unknown";
    const manufacturer = props["ro.product.manufacturer"] || "";
    const brand = props["ro.product.brand"] || "";
    const miuiVersion = props["ro.miui.ui.version.name"] || undefined;

    return {
      serial: device.serial,
      model,
      oem: normalizeOem({ manufacturer, brand, miuiVersion }),
      battery: parseDumpsysBattery(batteryOut),
      power: parseDumpsysPowerWakelocks(powerOut),
      memory: parseMemInfo(memOut),
      storage: parseDfData(storageOut),
    };
  });
}
