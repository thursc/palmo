import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import { resolveDevice, type AdbTransport } from "../../core/adb/transport.js";
import {
  formatCompactAppsList,
  installApp,
  launchApp,
  listApps,
  openUrl,
  resolveAppPackageByQuery,
  stopApp,
} from "../../core/apps/apps.js";
import { limits } from "../../core/ui/action-contract.js";
import {
  captureSettledUiSnapshot,
  formatCompactUiSnapshot,
} from "../../core/ui/snapshot.js";
import type { RegisterPalmoTool } from "../contract.js";
import { assertDisallowedFields, envOptions, omitUndefined } from "../helpers.js";
import { invalidatingSnapshots, type McpResources } from "../resources.js";
import { formatJsonResult, invalidArgumentsError } from "../results.js";
import { AppManageInputSchema } from "../schemas/apps-profiles.js";
import { MUTATING_ANNOTATIONS } from "../schemas/common.js";
import { buildUiGuardOptions } from "./ui-guard.js";

type AppManageArgs = z.infer<typeof AppManageInputSchema>;

/** Launch-snapshot parameters that only `action="launch"` accepts. */
function snapshotFields(args: AppManageArgs): Record<string, unknown> {
  return {
    thenSnapshot: args.thenSnapshot,
    format: args.format,
    settleTimeoutMs: args.settleTimeoutMs,
    guardMode: args.guardMode,
  };
}

async function listAction(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('app_manage action="list"', {
    apkPath: args.apkPath,
    packageName: args.packageName,
    url: args.url,
    ...snapshotFields(args),
  });
  const listOpts = omitUndefined({
    filter: args.filter,
    query: args.query,
    env: resources.deps.env,
  });
  const result = await listApps(resources.getTransport(), args.device, listOpts);
  return formatJsonResult({ ...formatCompactAppsList(result), device: result.serial });
}

async function installAction(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('app_manage action="install"', {
    filter: args.filter,
    query: args.query,
    packageName: args.packageName,
    url: args.url,
    ...snapshotFields(args),
  });
  if (args.apkPath === undefined) {
    throw invalidArgumentsError(
      'Parameter "apkPath" is required when app_manage action="install".',
    );
  }
  const result = await installApp(
    resources.getTransport(),
    args.device,
    args.apkPath,
    envOptions(resources.deps.env),
  );
  return formatJsonResult({ ...result, device: result.serial });
}

function assertLaunchArguments(args: AppManageArgs): void {
  if (!args.thenSnapshot) {
    assertDisallowedFields('app_manage launch without thenSnapshot', {
      guardMode: args.guardMode, format: args.format, settleTimeoutMs: args.settleTimeoutMs,
    });
  }
  assertDisallowedFields('app_manage action="launch"', {
    filter: args.filter,
    apkPath: args.apkPath,
    url: args.url,
  });
  if (args.packageName !== undefined && args.query !== undefined) {
    throw invalidArgumentsError(
      'Parameters "packageName" and "query" are mutually exclusive for app_manage action="launch".',
    );
  }
  if (args.packageName === undefined && args.query === undefined) {
    throw invalidArgumentsError(
      'Either "packageName" or "query" is required when app_manage action="launch".',
    );
  }
}

interface LaunchTarget {
  readonly serial: string | undefined;
  readonly packageName: string | undefined;
  readonly matchedQuery: string | undefined;
}

async function resolveLaunchTarget(
  resources: McpResources,
  transport: AdbTransport,
  args: AppManageArgs,
): Promise<LaunchTarget> {
  const { env } = resources.deps;
  if (args.packageName === undefined && args.query !== undefined) {
    const resolved = await resolveAppPackageByQuery(
      transport,
      args.device,
      args.query,
      omitUndefined({ env }),
    );
    return {
      serial: resolved.serial,
      packageName: resolved.packageName,
      matchedQuery: resolved.query,
    };
  }

  const needsSerial = args.thenSnapshot === true && !resources.isClosed();
  const serial = needsSerial
    ? (await resolveDevice(transport, args.device, env)).serial
    : args.device;
  return { serial, packageName: args.packageName, matchedQuery: undefined };
}

// Managers own pending sessions through closeAll. Neither warm-up gates launch.
function warmUpUiSessions(
  resources: McpResources,
  transport: AdbTransport,
  serial: string,
): void {
  const { env } = resources.deps;
  void Promise.allSettled([
    Promise.resolve().then(() => resources.getUiDaemonManager().warmUp(serial, {
      transport,
      ...envOptions(env),
    })),
    Promise.resolve().then(() => resources.getScrcpyManager().warmUp(serial, { transport })),
  ]);
}

async function captureLaunchSnapshot(
  resources: McpResources,
  transport: AdbTransport,
  args: AppManageArgs,
  launched: { readonly serial: string; readonly packageName: string },
): Promise<unknown> {
  const { env } = resources.deps;
  const guardOptions = buildUiGuardOptions({ guardMode: args.guardMode ?? "strict" }, env);
  const snap = await captureSettledUiSnapshot(transport, launched.serial, {
    expectedPackage: launched.packageName,
    settleTimeoutMs: args.settleTimeoutMs ?? limits.launchSettleTimeoutMs,
    guardOptions,
    snapshotCache: resources.snapshotCache,
    uiDaemonManager: resources.getUiDaemonManager(),
    ...envOptions(env),
  });
  return args.format === "full" ? snap : formatCompactUiSnapshot(snap);
}

async function launchAndReport(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  const transport = resources.getTransport();
  const target = await resolveLaunchTarget(resources, transport, args);

  if (args.thenSnapshot === true && target.serial !== undefined && !resources.isClosed()) {
    warmUpUiSessions(resources, transport, target.serial);
  }

  const launchResult = await launchApp(
    transport,
    target.serial,
    target.packageName!,
    envOptions(resources.deps.env),
  );
  resources.snapshotCache.invalidate(launchResult.serial);

  const payloadBase = {
    ...launchResult,
    device: launchResult.serial,
    ...omitUndefined({ matchedQuery: target.matchedQuery }),
  };

  if (args.thenSnapshot !== true) {
    return formatJsonResult(payloadBase);
  }
  const snapshot = await captureLaunchSnapshot(resources, transport, args, launchResult);
  return formatJsonResult({ ...payloadBase, snapshot });
}

async function launchAction(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  assertLaunchArguments(args);
  try {
    return await launchAndReport(resources, args);
  } catch (error) {
    resources.invalidateSnapshotCache(args.device);
    throw error;
  }
}

async function stopAction(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('app_manage action="stop"', {
    filter: args.filter,
    query: args.query,
    apkPath: args.apkPath,
    url: args.url,
    ...snapshotFields(args),
  });
  const { packageName } = args;
  if (packageName === undefined) {
    throw invalidArgumentsError(
      'Parameter "packageName" is required when app_manage action="stop".',
    );
  }
  const result = await invalidatingSnapshots(resources, args.device, async () =>
    stopApp(
      resources.getTransport(),
      args.device,
      packageName,
      envOptions(resources.deps.env),
    ));
  return formatJsonResult({ ...result, device: result.serial });
}

async function openUrlAction(
  resources: McpResources,
  args: AppManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('app_manage action="open-url"', {
    filter: args.filter,
    query: args.query,
    apkPath: args.apkPath,
    packageName: args.packageName,
    ...snapshotFields(args),
  });
  const { url } = args;
  if (url === undefined) {
    throw invalidArgumentsError(
      'Parameter "url" is required when app_manage action="open-url".',
    );
  }
  const result = await invalidatingSnapshots(resources, args.device, async () =>
    openUrl(
      resources.getTransport(),
      args.device,
      url,
      envOptions(resources.deps.env),
    ));
  return formatJsonResult({ ...result, device: result.serial });
}

const APP_ACTIONS = {
  list: listAction,
  install: installAction,
  launch: launchAction,
  stop: stopAction,
  "open-url": openUrlAction,
} satisfies Record<AppManageArgs["action"], unknown>;

export function registerAppTools(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  register({
    name: "app_manage",
    description:
      "Open with action=\"launch\", query=\"<app>\", thenSnapshot=true. Supply query or packageName exclusively. Also list, install, force-stop or open URLs.",
    schema: AppManageInputSchema,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (args) => APP_ACTIONS[args.action](resources, args),
  });
}
