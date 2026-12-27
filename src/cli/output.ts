import {
  type InstallAppResult,
  type LaunchAppResult,
  type ListAppsResult,
  type OpenUrlResult,
  type StopAppResult,
} from "../core/apps/apps.js";
import type { SyncUadCatalogResult } from "../core/apps/uad.js";
import {
  type DeviceDiag,
  type DeviceInfo,
  type EnrichedDeviceSummary,
} from "../core/diag/diagnostics.js";
import { PalmoError } from "../core/types.js";
import type { SyncScrcpyServerResult } from "../core/ui/scrcpy.js";
import type { CliResult } from "./types.js";

export function formatErrorResult(error: unknown, json: boolean): CliResult {
  const palmoError =
    error instanceof PalmoError
      ? error
      : new PalmoError({
          code: "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });

  if (json) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error: palmoError.toJSON() }, null, 2)}\n`,
    };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Error [${palmoError.code}]: ${palmoError.message}\n`,
  };
}

export function formatDevicesText(devices: readonly EnrichedDeviceSummary[]): string {
  if (devices.length === 0) {
    return "No Android devices connected.\n";
  }

  const lines = devices.map((device) => {
    const model = device.model ?? "unknown";
    const android =
      device.androidVersion !== null
        ? device.sdkInt !== null
          ? `Android ${device.androidVersion} (SDK ${device.sdkInt})`
          : `Android ${device.androidVersion}`
        : "Android unknown";
    return `${device.serial}  [${device.state}]  ${model}  oem=${device.oem}  ${android}`;
  });

  return `${lines.join("\n")}\n`;
}

function formatDisplayText(display: DeviceInfo["display"]): string {
  if (display.active === null) {
    return "unknown";
  }
  const active = `${display.active.width}x${display.active.height}`;
  if (display.override !== null && display.physical !== null) {
    return `${active} (override; physical ${display.physical.width}x${display.physical.height})`;
  }
  return active;
}

function formatBatteryText(battery: DeviceInfo["battery"]): string {
  const level = battery.level !== null ? `${battery.level}%` : "unknown%";
  const temp = battery.temperatureC !== null ? `${battery.temperatureC.toFixed(1)}C` : "n/a";
  return `${level} (${battery.status}, plugged=${battery.plugged}, temp=${temp})`;
}

function formatStorageText(storage: DeviceInfo["storage"]): string {
  if (storage === null) {
    return "unavailable";
  }
  return `${storage.mountPoint}: ${storage.usedMb}/${storage.totalMb} MB (${storage.usedPercent}%), ${storage.availableMb} MB free`;
}

export function formatDeviceInfoText(info: DeviceInfo): string {
  const android =
    info.sdkInt !== null
      ? `${info.androidVersion} (SDK ${info.sdkInt})`
      : info.androidVersion;

  return [
    `Device:   ${info.serial} (${info.state})`,
    `Model:    ${info.manufacturer} ${info.model}`,
    `OEM:      ${info.oem}`,
    `Android:  ${android}`,
    `Battery:  ${formatBatteryText(info.battery)}`,
    `Display:  ${formatDisplayText(info.display)}`,
    `Storage:  ${formatStorageText(info.storage)}`,
    "",
  ].join("\n");
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null) {
    return "n/a";
  }
  if (durationMs < 1_000) {
    return `${durationMs}ms`;
  }
  const totalSec = Math.floor(durationMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) {
    return `${secs}s`;
  }
  return `${mins}m${secs}s`;
}

export function formatDeviceDiagText(diag: DeviceDiag): string {
  const memoryText =
    diag.memory !== null
      ? `${diag.memory.usedMb}/${diag.memory.totalMb} MB (${diag.memory.usedPercent}%), available=${diag.memory.availableMb} MB, free=${diag.memory.freeMb} MB`
      : "unavailable";

  const lines: string[] = [
    `Device:    ${diag.serial} (${diag.model}, oem=${diag.oem})`,
    `Battery:   ${formatBatteryText(diag.battery)}`,
    `Power:     wakefulness=${diag.power.wakefulness ?? "unknown"}, activeWakelocks=${diag.power.activeWakelockCount}`,
  ];

  if (diag.power.topWakelocks.length > 0) {
    for (const wl of diag.power.topWakelocks) {
      lines.push(
        `  - ${wl.type} '${wl.tag}' (uid=${wl.uid ?? "?"}, pid=${wl.pid ?? "?"}, held=${formatDurationMs(wl.acquiredMs)})`,
      );
    }
  }

  lines.push(`Memory:    ${memoryText}`);
  lines.push(`Storage:   ${formatStorageText(diag.storage)}`);
  lines.push("");

  return lines.join("\n");
}

export function formatAppsText(result: ListAppsResult): string {
  const queryPart = result.query !== undefined ? `, query=${JSON.stringify(result.query)}` : "";
  if (result.count === 0) {
    return `No packages found on ${result.serial} (filter=${result.filter}${queryPart}).\n`;
  }

  const lines: string[] = [
    `Apps on ${result.serial} (filter=${result.filter}${queryPart}, count=${result.count}):`,
  ];

  for (const app of result.apps) {
    const scope = app.isSystemPath ? "system" : "user";
    const location = app.codePath !== null ? `  ${app.codePath}` : "";
    lines.push(`  ${app.packageName}  [${scope}]${location}`);
  }

  lines.push("");
  return lines.join("\n");
}

export function formatInstallText(result: InstallAppResult): string {
  return [
    `Installed: ${result.apkPath} (${result.sizeBytes} bytes)`,
    `Device:    ${result.serial}`,
    `Result:    ${result.output}`,
    "",
  ].join("\n");
}

export function formatLaunchText(result: LaunchAppResult): string {
  return `Launched: ${result.packageName} (${result.component}) on ${result.serial}\n`;
}

export function formatStopText(result: StopAppResult): string {
  return `Stopped: ${result.packageName} on ${result.serial}\n`;
}

export function formatOpenUrlText(result: OpenUrlResult): string {
  return `Opened: ${result.url} on ${result.serial}\n`;
}

export function formatUadSyncText(result: SyncUadCatalogResult): string {
  return [
    `Synced UAD-ng catalog: ${result.packageCount} packages`,
    `Path:      ${result.path}`,
    `Tiers:     Recommended=${result.tierCounts.Recommended}, Advanced=${result.tierCounts.Advanced}, Expert=${result.tierCounts.Expert}, Unsafe=${result.tierCounts.Unsafe}`,
    `SyncedAt:  ${result.syncedAt}`,
    "",
  ].join("\n");
}

export function formatScrcpySyncText(result: SyncScrcpyServerResult): string {
  const statusLine = result.alreadyUpToDate
    ? `scrcpy-server v${result.version} is already up to date (SHA-256 verified)`
    : `Synced scrcpy-server v${result.version} (SHA-256 verified)`;
  return [
    statusLine,
    `Path:      ${result.path}`,
    `Size:      ${result.sizeBytes} bytes`,
    `SHA-256:   ${result.sha256}`,
    `SyncedAt:  ${result.syncedAt}`,
    "",
  ].join("\n");
}
