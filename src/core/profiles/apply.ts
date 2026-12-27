import { resolveDevice, type AdbTransport, type ShellExecOptions } from "../adb/transport.js";
import { invalidateAppResolveCache, isSystemApkPath } from "../apps/apps.js";
import { assertMutablePackage, type ProtectedPackageOptions } from "../guard/guard.js";
import {
  generateHistoryId,
  type HistoryEntry,
  type HistoryStore,
} from "../history/history.js";
import { PalmoError } from "../types.js";
import { parseProfile } from "./loader.js";
import { getMutationFailureDetail, isProvenNoEffectFailure } from "./mutation-result.js";
import { assertNotUadUnsafe } from "./plan-packages.js";
import type { InternalPlannedStep, PackagePolicyState } from "./plan-types.js";
import { inspectProfileAgainstDevice } from "./planner.js";
import { buildShellOptions } from "./shell-output.js";
import type {
  ApplyProfileOptions,
  ApplyProfileResult,
  DeviceProfileInput,
  ProfilePlannedChange,
} from "./types.js";

type SavedHistoryRecord = Awaited<ReturnType<HistoryStore["save"]>>;

/** Updated as each step runs so a failure can keep undo history for everything that may have changed. */
interface ApplyProgress {
  readonly applied: ProfilePlannedChange[];
  readonly recordedEntries: HistoryEntry[];
  inFlightEntry: HistoryEntry | null;
  inFlightProvenNoEffect: boolean;
}

function isPackageMutation(step: InternalPlannedStep): boolean {
  return (
    step.change.kind === "package_disable" || step.change.kind === "package_uninstall_system"
  );
}

/** Re-checks the package gates immediately before a package mutation runs. */
function assertPackageMutationAllowed(
  step: InternalPlannedStep,
  policy: PackagePolicyState,
  policyOptions: ProtectedPackageOptions | undefined,
): void {
  const pkg = step.packageName ?? step.change.target;
  assertMutablePackage(pkg, policy.oem ?? undefined, policyOptions);
  if (policy.uadCatalog !== null) {
    assertNotUadUnsafe(pkg, policy.uadCatalog);
  }
  if (
    step.change.kind === "package_uninstall_system" &&
    !isSystemApkPath(step.systemCodePath ?? null)
  ) {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Refusing to uninstall non-system package "${pkg}".`,
      retryable: false,
    });
  }
}

async function runPlannedStep(
  transport: AdbTransport,
  serial: string,
  step: InternalPlannedStep,
  entry: HistoryEntry,
  progress: ApplyProgress,
  shellOpts: ShellExecOptions | undefined,
): Promise<void> {
  progress.inFlightEntry = entry;
  progress.inFlightProvenNoEffect = false;
  let res;
  try {
    res = await transport.shell(serial, step.change.command, shellOpts);
  } finally {
    if (isPackageMutation(step)) invalidateAppResolveCache(transport, serial);
  }
  const failureDetail = getMutationFailureDetail(step, res);
  if (failureDetail !== null) {
    progress.inFlightProvenNoEffect = isProvenNoEffectFailure(step, res);
    throw new PalmoError({
      code: "PROFILE_STEP_FAILED",
      message: `Failed to apply ${step.change.kind} on "${step.change.target}": ${failureDetail}`,
      retryable: false,
    });
  }

  progress.inFlightEntry = null;
  progress.recordedEntries.push(entry);
  progress.applied.push(step.change);
}

/** Trims saved history to the steps that may have taken effect and returns the error to throw. */
async function reconcileFailedApply(
  error: unknown,
  historyStore: HistoryStore,
  savedRecord: SavedHistoryRecord,
  progress: ApplyProgress,
): Promise<PalmoError> {
  const { recordedEntries } = progress;
  const baseError =
    error instanceof PalmoError
      ? error
      : new PalmoError({
          code: "PROFILE_STEP_FAILED",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });

  const uncertainEntry =
    progress.inFlightEntry !== null && !progress.inFlightProvenNoEffect
      ? progress.inFlightEntry
      : null;
  const entriesToKeep =
    uncertainEntry !== null ? [...recordedEntries, uncertainEntry] : recordedEntries;

  if (entriesToKeep.length === 0) {
    try {
      await historyStore.remove(savedRecord.id);
    } catch (cleanupError) {
      const cleanupDetail =
        cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      return new PalmoError({
        code: baseError.code,
        message: `${baseError.message} No changes were confirmed, and cleaning up pre-apply history "${savedRecord.id}" failed: ${cleanupDetail}`,
        retryable: baseError.retryable,
      });
    }
    return baseError;
  }

  const progressNote =
    uncertainEntry !== null
      ? `Confirmed ${recordedEntries.length} change(s) and preserved 1 uncertain in-flight step before failure`
      : `Applied ${recordedEntries.length} change(s) before failure`;

  if (entriesToKeep.length < savedRecord.entries.length) {
    try {
      await historyStore.update({
        ...savedRecord,
        entries: entriesToKeep,
      });
    } catch (reconcileError) {
      const reconcileDetail =
        reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
      return new PalmoError({
        code: baseError.code,
        message: `${baseError.message} ${progressNote}; reconciling history "${savedRecord.id}" failed (${reconcileDetail}), but the pre-apply backup "${savedRecord.id}" remains intact on disk (run "palmo undo ${savedRecord.id}" to revert).`,
        retryable: baseError.retryable,
      });
    }
  }

  return new PalmoError({
    code: baseError.code,
    message: `${baseError.message} ${progressNote}; preserved history "${savedRecord.id}" (run "palmo undo ${savedRecord.id}" to revert).`,
    retryable: baseError.retryable,
  });
}

export async function applyProfile(
  transport: AdbTransport,
  profileInput: DeviceProfileInput,
  historyStore: HistoryStore,
  options: ApplyProfileOptions = {},
): Promise<ApplyProfileResult> {
  const profile = parseProfile(profileInput, profileInput?.name ?? "profile");
  const dryRun = options.dryRun ?? false;
  const device = await resolveDevice(transport, options.serial, options.env);

  if (dryRun) {
    const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
      enforcePolicy: true,
      policyOptions: options.policyOptions,
      uadCatalog: options.uadCatalog,
      dataDir: historyStore.dataDir,
      timeoutMs: options.timeoutMs,
    });
    return {
      serial: device.serial,
      profileName: profile.name,
      guardMode: profile.guardMode,
      dryRun: true,
      planned: inspection.steps.map((s) => s.change),
      applied: [],
      skippedNoop: inspection.skippedNoop,
      historyId: null,
    };
  }

  return transport.enqueue(device.serial, async () => {
    const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
      enforcePolicy: true,
      policyOptions: options.policyOptions,
      uadCatalog: options.uadCatalog,
      dataDir: historyStore.dataDir,
      timeoutMs: options.timeoutMs,
    });

    if (inspection.steps.length === 0) {
      return {
        serial: device.serial,
        profileName: profile.name,
        guardMode: profile.guardMode,
        dryRun: false,
        planned: [],
        applied: [],
        skippedNoop: inspection.skippedNoop,
        historyId: null,
      };
    }

    const plannedEntries: HistoryEntry[] = [];
    for (const step of inspection.steps) {
      if (step.historyEntry === null) {
        throw new PalmoError({
          code: "INTERNAL_ERROR",
          message: `Missing undo history entry for planned step ${step.change.kind} on "${step.change.target}".`,
          retryable: false,
        });
      }
      plannedEntries.push(step.historyEntry);
    }

    const historySource = `profile:${profile.name}`.slice(0, 256);

    // Persist previous device state BEFORE executing any mutating ADB command.
    const savedRecord = await historyStore.save({
      id: generateHistoryId("profile"),
      createdAt: new Date().toISOString(),
      serial: device.serial,
      source: historySource,
      entries: plannedEntries,
    });

    const shellOpts = buildShellOptions(options.timeoutMs);
    const progress: ApplyProgress = {
      applied: [],
      recordedEntries: [],
      inFlightEntry: null,
      inFlightProvenNoEffect: false,
    };

    try {
      for (let i = 0; i < inspection.steps.length; i += 1) {
        const step = inspection.steps[i]!;
        const entry = plannedEntries[i]!;
        if (isPackageMutation(step)) {
          assertPackageMutationAllowed(step, inspection, options.policyOptions);
        }
        await runPlannedStep(transport, device.serial, step, entry, progress, shellOpts);
      }
    } catch (error) {
      throw await reconcileFailedApply(error, historyStore, savedRecord, progress);
    }

    return {
      serial: device.serial,
      profileName: profile.name,
      guardMode: profile.guardMode,
      dryRun: false,
      planned: inspection.steps.map((s) => s.change),
      applied: progress.applied,
      skippedNoop: inspection.skippedNoop,
      historyId: savedRecord.id,
    };
  });
}
