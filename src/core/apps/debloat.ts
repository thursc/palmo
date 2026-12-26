import { buildShellCommand, validatePackageName } from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
  type ShellExecResult,
} from "../adb/transport.js";
import { normalizeOem, type NormalizedOem } from "../diag/diagnostics.js";
import {
  assertMutablePackage,
  isProtectedPackage,
  type ProtectedPackageOptions,
} from "../guard/guard.js";
import {
  generateHistoryId,
  type HistoryEntry,
  type HistoryRecord,
  type HistoryStore,
} from "../history/history.js";
import { PalmoError } from "../types.js";
import {
  invalidateAppResolveCache,
  isSystemApkPath,
  listAppsForSerial,
  type InstalledAppInfo,
} from "./apps.js";
import {
  lookupUadPackage,
  type EffectiveUadTier,
  type UadCatalog,
} from "./uad.js";

export const DEBLOAT_ACTIONS = ["disable", "suspend", "uninstall"] as const;
export type DebloatAction = (typeof DEBLOAT_ACTIONS)[number];

export type DebloatBlockReason =
  | "OEM_PROTECTED"
  | "UAD_UNSAFE"
  | "UAD_EXPERT"
  | "UAD_UNLISTED"
  | "NOT_SYSTEM_APK"
  | "INVALID_PACKAGE_NAME";

export type DebloatSkipReason =
  | "TIER_EXCLUDED"
  | "ALREADY_DISABLED"
  | "ALREADY_SUSPENDED"
  | "NOT_INSTALLED";

export interface DebloatCandidate {
  readonly packageName: string;
  readonly tier: "Recommended" | "Advanced";
  readonly list: string;
  readonly description: string;
  readonly action: DebloatAction;
  readonly codePath: string | null;
}

export interface DebloatAppliedItem extends DebloatCandidate {
  readonly command: string;
}

export interface DebloatBlockedItem {
  readonly packageName: string;
  readonly tier: EffectiveUadTier;
  readonly reason: DebloatBlockReason;
  readonly message: string;
  readonly codePath: string | null;
}

export interface DebloatSkippedItem {
  readonly packageName: string;
  readonly tier: EffectiveUadTier;
  readonly reason: DebloatSkipReason;
  readonly message: string;
}

export interface RunDebloatOptions {
  readonly serial?: string;
  readonly dryRun?: boolean;
  readonly includeAdvanced?: boolean;
  readonly action?: DebloatAction;
  readonly packages?: readonly string[];
  readonly policyOptions?: ProtectedPackageOptions;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface DebloatResult {
  readonly serial: string;
  readonly oem: NormalizedOem;
  readonly dryRun: boolean;
  readonly action: DebloatAction;
  readonly includeAdvanced: boolean;
  readonly historyId: string | null;
  readonly planned: readonly DebloatCandidate[];
  readonly applied: readonly DebloatAppliedItem[];
  readonly blocked: readonly DebloatBlockedItem[];
  readonly skipped: readonly DebloatSkippedItem[];
}

const OEM_PROP_KEYS = [
  "ro.product.manufacturer",
  "ro.product.brand",
  "ro.miui.ui.version.name",
] as const;

const VALID_ACTIONS: ReadonlySet<string> = new Set<DebloatAction>(DEBLOAT_ACTIONS);

const SIGNAL_OR_CRASH_LINE_RE = /^(?:Killed|Aborted|Segmentation fault|Terminated)\b/im;
const ANDROID_PROVEN_REJECTION_LINE_RE =
  /^(?:Failure\s*\[|SecurityException\b|Permission Denial\b|Permission denied\b|Operation not permitted\b|Unknown package:|Can't find service:|Usage:)/im;
const ANDROID_PROVEN_REJECTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|Permission Denial|Permission denied|Operation not permitted|inaccessible or not found|No such file or directory|not installed for user)\b/i;
const ANDROID_FAILURE_LINE_RE =
  /^(?:Error:|Failure\b|Exception\b|SecurityException\b|Permission Denial|Permission denied|Operation not permitted|Unknown package:|Can't find service:|Usage:|Killed|Aborted|Segmentation fault|Terminated|sh:)/im;
const ANDROID_EXCEPTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|IllegalStateException|RemoteException|Permission Denial|Permission denied|Operation not permitted|inaccessible or not found|No such file or directory|not installed for user)\b/i;

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  const line = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : trimmed;
}

function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
}

function isValidPackageNameSafe(pkg: string): boolean {
  try {
    validatePackageName(pkg);
    return true;
  } catch {
    return false;
  }
}

function parsePackageSuspendedState(stdout: string, pkg: string): boolean | null {
  const normalized = stdout.replaceAll("\r\n", "\n");
  let currentSection: string | null = null;
  let currentPackage: string | null = null;
  let inTargetUser0 = false;
  let user0Indent = -1;

  for (const rawLine of normalized.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0 && trimmed.endsWith(":")) {
      currentSection = trimmed;
      currentPackage = null;
      inTargetUser0 = false;
      continue;
    }

    if (currentSection !== null && currentSection !== "Packages:") {
      continue;
    }

    const pkgHeader = /^Package \[([^\]]+)\]/.exec(trimmed);
    if (pkgHeader !== null) {
      currentPackage = pkgHeader[1] ?? null;
      inTargetUser0 = false;
      continue;
    }

    if (currentPackage !== pkg) {
      continue;
    }

    const userMatch = /^User (\d+):(.*)$/.exec(trimmed);
    if (userMatch !== null) {
      if (userMatch[1] === "0") {
        inTargetUser0 = true;
        user0Indent = indent;
        const flagMatch = /\bsuspended=(true|false)\b/i.exec(userMatch[2] ?? "");
        if (flagMatch !== null) {
          return flagMatch[1]?.toLowerCase() === "true";
        }
      } else {
        inTargetUser0 = false;
      }
      continue;
    }

    if (inTargetUser0) {
      if (indent <= user0Indent) {
        inTargetUser0 = false;
        continue;
      }
      const flagMatch = /\bsuspended=(true|false)\b/i.exec(trimmed);
      if (flagMatch !== null) {
        return flagMatch[1]?.toLowerCase() === "true";
      }
    }
  }

  return null;
}

async function isPackageSuspendedForUser0(
  transport: AdbTransport,
  serial: string,
  pkg: string,
  timeoutMs: number | undefined,
): Promise<boolean> {
  const cmd = buildShellCommand(["dumpsys", "package", pkg]);
  const res = await transport.shell(serial, cmd, buildShellOptions(timeoutMs));

  if (res.truncated) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Inspecting suspended state for "${pkg}" failed: command output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Inspecting suspended state for "${pkg}" failed: ${detail}`,
      retryable: false,
    });
  }

  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Inspecting suspended state for "${pkg}" failed: ${firstLine(trimmedStderr)}`,
      retryable: false,
    });
  }

  const trimmedStdout = res.stdout.trim();
  if (
    trimmedStdout.length > 0 &&
    (ANDROID_FAILURE_LINE_RE.test(trimmedStdout) ||
      ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout) ||
      /\bUnable to find package:/i.test(trimmedStdout))
  ) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Inspecting suspended state for "${pkg}" failed: ${firstLine(trimmedStdout)}`,
      retryable: false,
    });
  }

  const suspended = parsePackageSuspendedState(res.stdout, pkg);
  if (suspended === null) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Inspecting suspended state for "${pkg}" failed: dumpsys package did not report explicit User 0 suspended state for this package.`,
      retryable: false,
    });
  }

  return suspended;
}

interface DebloatPlan {
  readonly oem: NormalizedOem;
  readonly planned: readonly DebloatCandidate[];
  readonly blocked: readonly DebloatBlockedItem[];
  readonly skipped: readonly DebloatSkippedItem[];
}

async function inspectAndPlanDebloat(
  transport: AdbTransport,
  serial: string,
  catalog: UadCatalog,
  opts: {
    readonly includeAdvanced: boolean;
    readonly action: DebloatAction;
    readonly requestedPackages: readonly string[] | undefined;
    readonly policyOptions: ProtectedPackageOptions | undefined;
    readonly timeoutMs: number | undefined;
  },
): Promise<DebloatPlan> {
  const listOpts = opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {};
  const props = await transport.getDeviceProps(serial, OEM_PROP_KEYS);
  // Automatic mode inspects only system packages (`-s`, which includes Play-Store-updated
  // factory apps while excluding user-installed third-party apps). Explicit `--pkg`
  // queries all installed packages so every requested target still goes through full safety gates.
  const appsResult = await listAppsForSerial(transport, serial, {
    ...listOpts,
    filter: opts.requestedPackages !== undefined ? "all" : "system",
    userId: 0,
  });
  const disabledAppsResult =
    opts.action === "disable"
      ? await listAppsForSerial(transport, serial, {
          ...listOpts,
          filter: "disabled",
          userId: 0,
        })
      : null;

  const oem = normalizeOem({
    manufacturer: props["ro.product.manufacturer"],
    brand: props["ro.product.brand"],
    miuiVersion: props["ro.miui.ui.version.name"],
  });

  const installedByName = new Map<string, InstalledAppInfo>();
  for (const app of appsResult.apps) {
    installedByName.set(app.packageName, app);
  }
  const disabledSet = new Set<string>(
    disabledAppsResult !== null
      ? disabledAppsResult.apps.map((app) => app.packageName)
      : [],
  );

  const planned: DebloatCandidate[] = [];
  const blocked: DebloatBlockedItem[] = [];
  const skipped: DebloatSkippedItem[] = [];

  const targetNames: readonly string[] =
    opts.requestedPackages !== undefined
      ? opts.requestedPackages
      : appsResult.apps.map((app) => app.packageName);

  for (const pkg of targetNames) {
    const installed = installedByName.get(pkg);
    const uadEntry = lookupUadPackage(catalog, pkg);
    const tier: EffectiveUadTier = uadEntry?.removal ?? "Unlisted";

    if (installed === undefined) {
      skipped.push({
        packageName: pkg,
        tier,
        reason: "NOT_INSTALLED",
        message: `Package "${pkg}" is not installed on device "${serial}".`,
      });
      continue;
    }

    // Invariant 2: anti-bootloop OEM policy ALWAYS overrides UAD-ng catalog entries.
    if (isProtectedPackage(pkg, oem, opts.policyOptions)) {
      blocked.push({
        packageName: pkg,
        tier,
        reason: "OEM_PROTECTED",
        message: `Package "${pkg}" is protected by anti-bootloop policy (oem=${oem}) and cannot be debloated.`,
        codePath: installed.codePath,
      });
      continue;
    }

    if (!isValidPackageNameSafe(pkg)) {
      blocked.push({
        packageName: pkg,
        tier,
        reason: "INVALID_PACKAGE_NAME",
        message: `Package "${pkg}" is not a valid Android package identifier.`,
        codePath: installed.codePath,
      });
      continue;
    }

    // Invariant 1: Unsafe, Expert, and Unlisted packages are NEVER applied.
    if (tier === "Unsafe") {
      blocked.push({
        packageName: pkg,
        tier,
        reason: "UAD_UNSAFE",
        message: `Package "${pkg}" is classified as Unsafe in UAD-ng and is permanently blocked.`,
        codePath: installed.codePath,
      });
      continue;
    }

    if (tier === "Expert") {
      blocked.push({
        packageName: pkg,
        tier,
        reason: "UAD_EXPERT",
        message: `Package "${pkg}" is classified as Expert in UAD-ng and is blocked.`,
        codePath: installed.codePath,
      });
      continue;
    }

    if (tier === "Unlisted" || uadEntry === undefined) {
      blocked.push({
        packageName: pkg,
        tier: "Unlisted",
        reason: "UAD_UNLISTED",
        message: `Package "${pkg}" is not listed in the UAD-ng catalog and is blocked.`,
        codePath: installed.codePath,
      });
      continue;
    }

    if (tier === "Advanced" && !opts.includeAdvanced) {
      skipped.push({
        packageName: pkg,
        tier,
        reason: "TIER_EXCLUDED",
        message: `Package "${pkg}" is tier Advanced; pass --include-advanced to include it.`,
      });
      continue;
    }

    // Invariant 3: uninstall requires confirmed system APK path (/system/, /product/, /vendor/, /system_ext/).
    if (opts.action === "uninstall" && !isSystemApkPath(installed.codePath)) {
      blocked.push({
        packageName: pkg,
        tier,
        reason: "NOT_SYSTEM_APK",
        message: `Package "${pkg}" is not confirmed under /system/, /product/, /vendor/, or /system_ext/ (codePath=${installed.codePath ?? "unknown"}); refusing reversible uninstall.`,
        codePath: installed.codePath,
      });
      continue;
    }

    if (opts.action === "disable" && disabledSet.has(pkg)) {
      skipped.push({
        packageName: pkg,
        tier,
        reason: "ALREADY_DISABLED",
        message: `Package "${pkg}" is already disabled.`,
      });
      continue;
    }

    if (
      opts.action === "suspend" &&
      (await isPackageSuspendedForUser0(transport, serial, pkg, opts.timeoutMs))
    ) {
      skipped.push({
        packageName: pkg,
        tier,
        reason: "ALREADY_SUSPENDED",
        message: `Package "${pkg}" is already suspended.`,
      });
      continue;
    }

    planned.push({
      packageName: pkg,
      tier,
      list: uadEntry.list,
      description: uadEntry.description,
      action: opts.action,
      codePath: installed.codePath,
    });
  }

  return {
    oem,
    planned,
    blocked,
    skipped,
  };
}

function hasPositiveMutationSignal(
  action: DebloatAction,
  pkg: string,
  stdout: string,
): boolean {
  const normalizedStdout = stdout.replaceAll("\r\n", "\n");
  if (action === "uninstall") {
    return /^\s*Success(?:\s|$)/im.test(normalizedStdout);
  }
  if (action === "suspend") {
    const confirmedSuspended = new RegExp(
      `^\\s*(?:Package\\s+${escapeRegExp(pkg)}\\s+)?new suspended state:\\s*true\\b`,
      "im",
    );
    return confirmedSuspended.test(normalizedStdout);
  }
  const confirmedDisabled = new RegExp(
    `^\\s*(?:Package\\s+${escapeRegExp(pkg)}\\s+)?new state:\\s*disabled(?:-user)?\\b`,
    "im",
  );
  return confirmedDisabled.test(normalizedStdout);
}

function getMutationFailureDetail(
  action: DebloatAction,
  pkg: string,
  res: ShellExecResult,
): string | null {
  if (res.truncated) {
    return "command output exceeded the safe buffer limit.";
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout);
    return detail.length > 0 ? `exit code ${res.exitCode}: ${detail}` : `exit code ${res.exitCode}`;
  }

  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    return firstLine(trimmedStderr);
  }

  const normalizedStdout = res.stdout.replaceAll("\r\n", "\n");
  const trimmedStdout = normalizedStdout.trim();
  if (
    trimmedStdout.length > 0 &&
    (ANDROID_FAILURE_LINE_RE.test(trimmedStdout) ||
      ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout))
  ) {
    return firstLine(trimmedStdout);
  }

  if (action === "uninstall") {
    if (!/^\s*Success\s*$/m.test(normalizedStdout)) {
      return firstLine(res.stdout) || "pm uninstall did not confirm Success.";
    }
    return null;
  }

  if (action === "suspend") {
    const explicitlyNotSuspended = new RegExp(
      `^\\s*(?:Package\\s+${escapeRegExp(pkg)}\\s+)?new suspended state:\\s*false\\b`,
      "im",
    );
    if (explicitlyNotSuspended.test(trimmedStdout)) {
      return (
        firstLine(res.stdout) ||
        `pm suspend reported suspended state false for "${pkg}".`
      );
    }
    const expectedSuspended = new RegExp(
      `^Package ${escapeRegExp(pkg)} new suspended state:\\s*true[ \\t]*$`,
      "im",
    );
    if (!expectedSuspended.test(trimmedStdout)) {
      return (
        firstLine(res.stdout) ||
        `pm suspend did not confirm suspended state for "${pkg}".`
      );
    }
    return null;
  }

  const expectedDisabled = new RegExp(
    `^Package ${escapeRegExp(pkg)} new state:\\s*disabled(?:-user)?[ \\t]*$`,
    "im",
  );
  if (!expectedDisabled.test(trimmedStdout)) {
    return (
      firstLine(res.stdout) ||
      `pm disable-user did not confirm disabled state for "${pkg}".`
    );
  }

  return null;
}

function isProvenNoEffectMutationFailure(
  action: DebloatAction,
  pkg: string,
  res: ShellExecResult,
): boolean {
  if (res.truncated) {
    return false;
  }
  // Contradictory outcome: stdout indicates a positive mutation despite non-zero exit,
  // stderr, or a trailing error line — keep in undo history as uncertain.
  if (hasPositiveMutationSignal(action, pkg, res.stdout)) {
    return false;
  }

  const normalizedStdout = res.stdout.replaceAll("\r\n", "\n").trim();
  const normalizedStderr = res.stderr.replaceAll("\r\n", "\n").trim();

  // Interrupted/crashed process (signal exit >= 128 or crash banner) may have died
  // after PackageManagerService applied the mutation and before confirmation printed.
  if (
    (res.exitCode !== null && res.exitCode >= 128) ||
    SIGNAL_OR_CRASH_LINE_RE.test(normalizedStdout) ||
    SIGNAL_OR_CRASH_LINE_RE.test(normalizedStderr)
  ) {
    return false;
  }

  if ((res.exitCode === 0 || res.exitCode === null) && normalizedStderr.length === 0) {
    if (action === "disable") {
      const confirmedStillEnabled = new RegExp(
        `^Package ${escapeRegExp(pkg)} new state:\\s*enabled[ \\t]*$`,
        "im",
      );
      if (confirmedStillEnabled.test(normalizedStdout)) {
        return true;
      }
    }

    if (action === "suspend") {
      const confirmedNotSuspended = new RegExp(
        `^Package ${escapeRegExp(pkg)} new suspended state:\\s*false[ \\t]*$`,
        "im",
      );
      if (confirmedNotSuspended.test(normalizedStdout)) {
        return true;
      }
    }
  }

  if (
    (normalizedStdout.length > 0 &&
      (ANDROID_PROVEN_REJECTION_LINE_RE.test(normalizedStdout) ||
        ANDROID_PROVEN_REJECTION_TOKEN_RE.test(normalizedStdout))) ||
    (normalizedStderr.length > 0 &&
      (ANDROID_PROVEN_REJECTION_LINE_RE.test(normalizedStderr) ||
        ANDROID_PROVEN_REJECTION_TOKEN_RE.test(normalizedStderr)))
  ) {
    return true;
  }

  return false;
}

export async function runDebloat(
  transport: AdbTransport,
  catalog: UadCatalog,
  historyStore: HistoryStore,
  opts: RunDebloatOptions = {},
): Promise<DebloatResult> {
  const dryRun = opts.dryRun ?? true;
  const includeAdvanced = opts.includeAdvanced ?? false;
  const action = opts.action ?? "disable";

  if (!VALID_ACTIONS.has(action)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid debloat action "${String(action)}". Expected "disable", "suspend", or "uninstall".`,
      retryable: false,
    });
  }

  let requestedPackages: readonly string[] | undefined;
  if (opts.packages !== undefined) {
    const deduped = new Set<string>();
    for (const rawPkg of opts.packages) {
      deduped.add(validatePackageName(rawPkg));
    }
    requestedPackages = [...deduped];
  }

  const device = await resolveDevice(transport, opts.serial, opts.env);
  const planArgs = {
    includeAdvanced,
    action,
    requestedPackages,
    policyOptions: opts.policyOptions,
    timeoutMs: opts.timeoutMs,
  };

  // Invariant 4: dry-run never sends any mutating commands and never writes history.
  if (dryRun) {
    const plan = await inspectAndPlanDebloat(transport, device.serial, catalog, planArgs);
    return {
      serial: device.serial,
      oem: plan.oem,
      dryRun: true,
      action,
      includeAdvanced,
      historyId: null,
      planned: plan.planned,
      applied: [],
      blocked: plan.blocked,
      skipped: plan.skipped,
    };
  }

  // Invariant 5: apply runs inside transport.enqueue and persists pre-mutation undo history
  // BEFORE any mutating ADB command, reconciling partial/uncertain failures so `palmo undo <id>` stays reliable.
  return transport.enqueue(device.serial, async () => {
    const plan = await inspectAndPlanDebloat(transport, device.serial, catalog, planArgs);

    if (plan.planned.length === 0) {
      return {
        serial: device.serial,
        oem: plan.oem,
        dryRun: false,
        action,
        includeAdvanced,
        historyId: null,
        planned: [],
        applied: [],
        blocked: plan.blocked,
        skipped: plan.skipped,
      };
    }

    interface PlannedDebloatStep {
      readonly candidate: DebloatCandidate;
      readonly command: string;
      readonly historyEntry: HistoryEntry;
    }

    const plannedSteps: PlannedDebloatStep[] = [];
    for (const candidate of plan.planned) {
      assertMutablePackage(candidate.packageName, plan.oem, opts.policyOptions);

      if (candidate.action === "uninstall") {
        if (candidate.codePath === null || !isSystemApkPath(candidate.codePath)) {
          throw new PalmoError({
            code: "POLICY_BLOCKED",
            message: `Refusing to uninstall non-system package "${candidate.packageName}".`,
            retryable: false,
          });
        }
        plannedSteps.push({
          candidate,
          command: buildShellCommand([
            "pm",
            "uninstall",
            "-k",
            "--user",
            "0",
            candidate.packageName,
          ]),
          historyEntry: {
            type: "package_uninstall_system",
            pkg: candidate.packageName,
            systemCodePath: candidate.codePath,
          },
        });
      } else if (candidate.action === "suspend") {
        plannedSteps.push({
          candidate,
          command: buildShellCommand([
            "pm",
            "suspend",
            "--user",
            "0",
            candidate.packageName,
          ]),
          historyEntry: {
            type: "package_suspend",
            pkg: candidate.packageName,
            previousState: "unsuspended",
          },
        });
      } else {
        plannedSteps.push({
          candidate,
          command: buildShellCommand([
            "pm",
            "disable-user",
            "--user",
            "0",
            candidate.packageName,
          ]),
          historyEntry: {
            type: "package_disable",
            pkg: candidate.packageName,
            previousState: "enabled",
          },
        });
      }
    }

    const historyId = generateHistoryId("debloat");
    const createdAt = new Date().toISOString();
    const shellOpts = buildShellOptions(opts.timeoutMs);
    const applied: DebloatAppliedItem[] = [];
    const recordedEntries: HistoryEntry[] = [];
    let persistedRecord: HistoryRecord | null = null;
    let inFlightEntry: HistoryEntry | null = null;
    let inFlightProvenNoEffect = false;

    try {
      for (const step of plannedSteps) {
        // Belt-and-suspenders anti-bootloop check right before every write.
        assertMutablePackage(step.candidate.packageName, plan.oem, opts.policyOptions);

        // Persist incrementally BEFORE each mutating ADB command so disk contains only
        // confirmed/uncertain entries plus the step about to run (never unstarted packages).
        const nextEntries = [...recordedEntries, step.historyEntry];
        if (persistedRecord === null) {
          persistedRecord = await historyStore.save({
            id: historyId,
            createdAt,
            serial: device.serial,
            source: "debloat",
            entries: nextEntries,
          });
        } else {
          persistedRecord = await historyStore.update({
            ...persistedRecord,
            entries: nextEntries,
          });
        }

        inFlightEntry = step.historyEntry;
        inFlightProvenNoEffect = false;
        let res;
        try {
          res = await transport.shell(device.serial, step.command, shellOpts);
        } finally {
          invalidateAppResolveCache(transport, device.serial);
        }
        const failureDetail = getMutationFailureDetail(
          step.candidate.action,
          step.candidate.packageName,
          res,
        );
        if (failureDetail !== null) {
          inFlightProvenNoEffect = isProvenNoEffectMutationFailure(
            step.candidate.action,
            step.candidate.packageName,
            res,
          );
          throw new PalmoError({
            code: "DEBLOAT_STEP_FAILED",
            message: `Failed to ${step.candidate.action} "${step.candidate.packageName}": ${failureDetail}`,
            retryable: false,
          });
        }

        inFlightEntry = null;
        recordedEntries.push(step.historyEntry);
        applied.push({
          ...step.candidate,
          command: step.command,
        });
      }
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "DEBLOAT_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      if (persistedRecord === null) {
        throw baseError;
      }

      const uncertainEntry =
        inFlightEntry !== null && !inFlightProvenNoEffect ? inFlightEntry : null;
      const entriesToKeep =
        uncertainEntry !== null ? [...recordedEntries, uncertainEntry] : recordedEntries;

      if (entriesToKeep.length === 0) {
        try {
          await historyStore.remove(persistedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No changes were confirmed, and cleaning up pre-apply history "${persistedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      const progressNote =
        uncertainEntry !== null
          ? `Confirmed ${recordedEntries.length} change(s) and preserved 1 uncertain in-flight step before failure`
          : `Applied ${recordedEntries.length} change(s) before failure`;

      if (entriesToKeep.length < persistedRecord.entries.length) {
        try {
          await historyStore.update({
            ...persistedRecord,
            entries: entriesToKeep,
          });
        } catch (reconcileError) {
          const reconcileDetail =
            reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} ${progressNote}; reconciling history "${persistedRecord.id}" failed (${reconcileDetail}), but the incremental pre-mutation backup "${persistedRecord.id}" remains intact on disk (run "palmo undo ${persistedRecord.id}" to revert).`,
            retryable: baseError.retryable,
          });
        }
      }

      throw new PalmoError({
        code: baseError.code,
        message: `${baseError.message} ${progressNote}; preserved history "${persistedRecord.id}" (run "palmo undo ${persistedRecord.id}" to revert).`,
        retryable: baseError.retryable,
      });
    }

    return {
      serial: device.serial,
      oem: plan.oem,
      dryRun: false,
      action,
      includeAdvanced,
      historyId: persistedRecord?.id ?? null,
      planned: plan.planned,
      applied,
      blocked: plan.blocked,
      skipped: plan.skipped,
    };
  });
}
