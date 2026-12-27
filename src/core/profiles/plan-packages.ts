import { buildShellCommand } from "../adb/escape.js";
import { isSystemApkPath, listAppsForSerial, type InstalledAppInfo } from "../apps/apps.js";
import { loadUadCatalog, lookupUadPackage, type UadCatalog } from "../apps/uad.js";
import { normalizeOem } from "../diag/diagnostics.js";
import { assertMutablePackage } from "../guard/guard.js";
import type { HistoryEntry } from "../history/history.js";
import { PalmoError } from "../types.js";
import type { PackagePolicyState, PlanContext } from "./plan-types.js";
import type { ProfilePlannedChange } from "./types.js";

const OEM_PROP_KEYS = [
  "ro.product.manufacturer",
  "ro.product.brand",
  "ro.miui.ui.version.name",
] as const;

export function assertNotUadUnsafe(pkg: string, catalog: UadCatalog): void {
  const entry = lookupUadPackage(catalog, pkg);
  if (entry?.removal === "Unsafe") {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Package "${pkg}" is classified as Unsafe in UAD-ng and cannot be modified by a profile.`,
      retryable: false,
    });
  }
}

async function enforcePackagePolicy(ctx: PlanContext): Promise<PackagePolicyState> {
  const { transport, serial, profile, options } = ctx;
  const props = await transport.getDeviceProps(serial, OEM_PROP_KEYS);
  const oem = normalizeOem({
    manufacturer: props["ro.product.manufacturer"],
    brand: props["ro.product.brand"],
    miuiVersion: props["ro.miui.ui.version.name"],
  });

  // Anti-bootloop OEM policy ALWAYS overrides profile YAML.
  for (const pkg of profile.packages.disable) {
    assertMutablePackage(pkg, oem, options.policyOptions);
  }
  for (const pkg of profile.packages.uninstallSystem) {
    assertMutablePackage(pkg, oem, options.policyOptions);
  }

  // UAD-ng Unsafe packages are ALWAYS blocked on package mutations (fail-closed).
  const uadCatalog = options.uadCatalog ?? (await loadUadCatalog(options.dataDir));
  for (const pkg of profile.packages.disable) {
    assertNotUadUnsafe(pkg, uadCatalog);
  }
  for (const pkg of profile.packages.uninstallSystem) {
    assertNotUadUnsafe(pkg, uadCatalog);
  }
  return { oem, uadCatalog };
}

function planPackageDisables(
  ctx: PlanContext,
  installedByName: ReadonlyMap<string, InstalledAppInfo>,
  disabledSet: ReadonlySet<string>,
): void {
  const { profile, steps, skippedNoop } = ctx;
  for (const pkg of profile.packages.disable) {
    const installed = installedByName.get(pkg);
    if (installed === undefined) {
      skippedNoop.push({
        kind: "package_disable",
        target: pkg,
        reason: "not_installed",
        current: "absent",
        desired: "disabled",
      });
      continue;
    }
    if (disabledSet.has(pkg)) {
      skippedNoop.push({
        kind: "package_disable",
        target: pkg,
        reason: "already_disabled",
        current: "disabled",
        desired: "disabled",
      });
      continue;
    }

    const command = buildShellCommand(["pm", "disable-user", "--user", "0", pkg]);
    steps.push({
      change: {
        kind: "package_disable",
        target: pkg,
        current: "enabled",
        desired: "disabled",
        command,
      },
      historyEntry: {
        type: "package_disable",
        pkg,
        previousState: "enabled",
      },
      driftMessage: `Package "${pkg}" is enabled (expected disabled).`,
      packageName: pkg,
    });
  }
}

function planSystemUninstalls(
  ctx: PlanContext,
  installedByName: ReadonlyMap<string, InstalledAppInfo>,
): void {
  const { profile, options, steps, skippedNoop } = ctx;
  for (const pkg of profile.packages.uninstallSystem) {
    const installed = installedByName.get(pkg);
    if (installed === undefined) {
      skippedNoop.push({
        kind: "package_uninstall_system",
        target: pkg,
        reason: "already_absent",
        current: "absent",
        desired: "uninstalled",
      });
      continue;
    }

    if (options.enforcePolicy && !isSystemApkPath(installed.codePath)) {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Package "${pkg}" is not a confirmed system APK under /system/, /product/, /vendor/, or /system_ext/ (codePath=${installed.codePath ?? "unknown"}); refusing uninstallSystem on user app.`,
        retryable: false,
      });
    }

    const command = buildShellCommand(["pm", "uninstall", "-k", "--user", "0", pkg]);
    const validSystemPath =
      installed.codePath !== null && isSystemApkPath(installed.codePath)
        ? installed.codePath
        : undefined;

    const step: {
      change: ProfilePlannedChange;
      historyEntry: HistoryEntry | null;
      driftMessage: string;
      packageName: string;
      systemCodePath?: string;
    } = {
      change: {
        kind: "package_uninstall_system",
        target: pkg,
        current: "installed",
        desired: "uninstalled",
        command,
      },
      historyEntry:
        validSystemPath !== undefined
          ? {
              type: "package_uninstall_system",
              pkg,
              systemCodePath: validSystemPath,
            }
          : null,
      driftMessage: `System package "${pkg}" is still installed for user 0 (expected uninstalled).`,
      packageName: pkg,
    };
    if (validSystemPath !== undefined) {
      step.systemCodePath = validSystemPath;
    }
    steps.push(step);
  }
}

export async function planPackageRules(ctx: PlanContext): Promise<PackagePolicyState> {
  const { transport, serial, profile, options } = ctx;
  if (profile.packages.disable.length === 0 && profile.packages.uninstallSystem.length === 0) {
    return { oem: null, uadCatalog: null };
  }

  const policy = options.enforcePolicy
    ? await enforcePackagePolicy(ctx)
    : { oem: null, uadCatalog: null };

  const listOpts = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {};
  const allApps = await listAppsForSerial(transport, serial, {
    ...listOpts,
    filter: "all",
    userId: 0,
  });
  const installedByName = new Map<string, InstalledAppInfo>();
  for (const app of allApps.apps) {
    installedByName.set(app.packageName, app);
  }

  const disabledSet = new Set<string>();
  if (profile.packages.disable.length > 0) {
    const disabledApps = await listAppsForSerial(transport, serial, {
      ...listOpts,
      filter: "disabled",
      userId: 0,
    });
    for (const app of disabledApps.apps) {
      disabledSet.add(app.packageName);
    }
  }

  planPackageDisables(ctx, installedByName, disabledSet);
  planSystemUninstalls(ctx, installedByName);
  return policy;
}
