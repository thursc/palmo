import {
  installApp,
  launchApp,
  resolveAppPackageByQuery,
  listApps,
  openUrl,
  stopApp,
  type AppListFilter,
  type ListAppsOptions,
} from "../core/apps/apps.js";
import { getDeviceDiag, getDeviceInfo, listEnrichedDevices } from "../core/diag/diagnostics.js";
import { captureSettledUiSnapshot, type UiSnapshot } from "../core/ui/snapshot.js";
import { runDoctor } from "../core/diag/doctor.js";
import { limits } from "../core/ui/action-contract.js";
import type { CliResult, CommandContext } from "./types.js";
import {
  formatDevicesText,
  formatDeviceInfoText,
  formatDeviceDiagText,
  formatAppsText,
  formatInstallText,
  formatLaunchText,
  formatStopText,
  formatOpenUrlText,
} from "./output.js";
import { buildCliUiGuardOptions, formatCliSnapshot, formatUiSnapshotText } from "./ui-output.js";

export async function handleDoctor({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const report = await runDoctor({ transport, ...(deps.env && { env: deps.env }), ...(deps.dataDir && { dataDir: deps.dataDir }) });
  const output = parsed.json ? JSON.stringify(report) : [
    "Palmo: " + report.verdict,
    ...Object.entries(report.checks).map(([name, check]) => name + " [" + check.status + "] " + check.message),
    ...report.nextSteps.map(step => "- " + step),
  ].join("\n");
  return { exitCode: report.verdict === "blocked" ? 1 : 0, stdout: output + "\n", stderr: "" };
}

export async function handleDevices({
  parsed, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const devices = await listEnrichedDevices(transport, parsed.deviceSerial);
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify({ devices }, null, 2)}\n`
      : formatDevicesText(devices),
    stderr: "",
  };
}

export async function handleInfo({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const info = await getDeviceInfo(transport, parsed.deviceSerial, deps.env);
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(info, null, 2)}\n`
      : formatDeviceInfoText(info),
    stderr: "",
  };
}

export async function handleDiag({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const diag = await getDeviceDiag(transport, parsed.deviceSerial, deps.env);
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(diag, null, 2)}\n`
      : formatDeviceDiagText(diag),
    stderr: "",
  };
}

export async function handleApps({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const listOpts: { filter?: AppListFilter; query?: string; env?: NodeJS.ProcessEnv } = {};
  if (parsed.appFilter !== undefined) {
    listOpts.filter = parsed.appFilter;
  }
  if (parsed.appQuery !== undefined) {
    listOpts.query = parsed.appQuery;
  }
  if (deps.env !== undefined) {
    listOpts.env = deps.env;
  }
  const result = await listApps(
    transport,
    parsed.deviceSerial,
    listOpts as ListAppsOptions,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatAppsText(result),
    stderr: "",
  };
}

export async function handleInstall({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const result = await installApp(
    transport,
    parsed.deviceSerial,
    parsed.positionalArg ?? "",
    deps.env !== undefined ? { env: deps.env } : undefined,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatInstallText(result),
    stderr: "",
  };
}

export async function handleLaunch({
  parsed, deps, snapshotCache, createTransport, createUiDaemonManager,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const options = deps.env !== undefined ? { env: deps.env } : {};
  const resolved = parsed.appQuery !== undefined
    ? await resolveAppPackageByQuery(transport, parsed.deviceSerial, parsed.appQuery, options)
    : undefined;
  const result = await launchApp(
    transport,
    resolved?.serial ?? parsed.deviceSerial,
    resolved?.packageName ?? parsed.positionalArg!,
    options,
  );
  snapshotCache.invalidate(result.serial);
  let snapshot: UiSnapshot | undefined;
  if (parsed.thenSnapshot) {
    const uiDaemonManager = createUiDaemonManager();
    snapshot = await captureSettledUiSnapshot(transport, result.serial, {
      ...options,
      expectedPackage: result.packageName,
      ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
      settleTimeoutMs: parsed.settleTimeoutMs ?? limits.launchSettleTimeoutMs,
      guardOptions: buildCliUiGuardOptions(parsed, deps.env),
      snapshotCache,
      uiDaemonManager,
    });
  }
  const output = {
    ...result,
    ...(resolved ? { matchedQuery: resolved.query } : {}),
    ...(snapshot ? { snapshot: formatCliSnapshot(snapshot, parsed, snapshotCache) } : {}),
  };
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(output, null, 2)}\n`
      : formatLaunchText(result) + (snapshot ? formatUiSnapshotText(snapshot) : ""),
    stderr: "",
  };
}

export async function handleStop({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const result = await stopApp(
    transport,
    parsed.deviceSerial,
    parsed.positionalArg ?? "",
    deps.env !== undefined ? { env: deps.env } : undefined,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatStopText(result),
    stderr: "",
  };
}

export async function handleOpenUrl({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const result = await openUrl(
    transport,
    parsed.deviceSerial,
    parsed.positionalArg ?? "",
    deps.env !== undefined ? { env: deps.env } : undefined,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatOpenUrlText(result),
    stderr: "",
  };
}
