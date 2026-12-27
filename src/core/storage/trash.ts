import {
  buildAtomicStorageMoveCommand,
  buildShellCommand,
  foldStoragePath,
  parseAtomicStorageMoveOutcome,
  STORAGE_TRASH_ROOT,
  storagePathsOverlap,
} from "../adb/escape.js";
import { type AdbTransport, resolveDevice } from "../adb/transport.js";
import {
  generateHistoryId,
  type HistoryRecord,
  type HistoryStore,
  type StorageTrashHistoryEntry,
} from "../history/history.js";
import { PalmoError } from "../types.js";
import {
  assertStorageMutationAllowed,
  sanitizeTrashBasename,
  validateGuardMode,
} from "./policy.js";
import {
  confirmNoEffectForMoveOutcome,
  ensureStorageDirectoryCreated,
} from "./mutation.js";
import { buildShellOptions, probeStoragePath } from "./shell.js";
import {
  MAX_STORAGE_TRASH_PATHS,
  type MovedTrashItem,
  type PlannedTrashItem,
  type SkippedStorageItem,
  type TrashStorageOptions,
  type TrashStorageResult,
} from "./types.js";

export async function trashStorage(
  transport: AdbTransport,
  historyStore: HistoryStore,
  opts: TrashStorageOptions,
): Promise<TrashStorageResult> {
  const dryRun = opts.dryRun ?? true;
  const guardMode = validateGuardMode(opts.guardMode, opts.env);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  if (opts.paths.length === 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "At least one /sdcard path is required for storage trash.",
      retryable: false,
    });
  }
  if (opts.paths.length > MAX_STORAGE_TRASH_PATHS) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `At most ${MAX_STORAGE_TRASH_PATHS} paths can be quarantined in a single operation.`,
      retryable: false,
    });
  }

  const normalizedTargets: string[] = [];
  const seenFolded = new Set<string>();
  const skipped: SkippedStorageItem[] = [];

  for (const rawPath of opts.paths) {
    const canonical = assertStorageMutationAllowed(rawPath, guardMode, opts.env);
    const folded = foldStoragePath(canonical);
    if (seenFolded.has(folded)) {
      skipped.push({
        path: canonical,
        reason: "DUPLICATE_TARGET",
        message: `Duplicate target path "${canonical}" was skipped.`,
      });
      continue;
    }
    for (const existing of normalizedTargets) {
      if (storagePathsOverlap(existing, canonical)) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Overlapping storage paths "${existing}" and "${canonical}" cannot be trashed together.`,
          retryable: false,
        });
      }
    }
    seenFolded.add(folded);
    normalizedTargets.push(canonical);
  }

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const trashRootKind = await probeStoragePath(
      transport,
      device.serial,
      STORAGE_TRASH_ROOT,
      shellOpts,
    );
    if (trashRootKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Quarantine root "${STORAGE_TRASH_ROOT}" is a symlink; refusing to proceed.`,
        retryable: false,
      });
    }
    if (trashRootKind !== "dir" && trashRootKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_OPERATION_FAILED",
        message: `Quarantine root "${STORAGE_TRASH_ROOT}" exists and is not a directory.`,
        retryable: false,
      });
    }

    const historyId = dryRun ? null : generateHistoryId("storage_trash");
    const batchLabel = historyId ?? "preview";
    const planned: PlannedTrashItem[] = [];

    for (const target of normalizedTargets) {
      const kind = await probeStoragePath(transport, device.serial, target, shellOpts);
      if (kind === "symlink") {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Refusing to quarantine symlink path "${target}".`,
          retryable: false,
        });
      }
      if (kind === "missing") {
        skipped.push({
          path: target,
          reason: "NOT_FOUND",
          message: `Storage path "${target}" does not exist.`,
        });
        continue;
      }
      if (kind !== "file" && kind !== "dir") {
        skipped.push({
          path: target,
          reason: "UNSUPPORTED_TYPE",
          message: `Storage path "${target}" is not a regular file or directory.`,
        });
        continue;
      }

      const index = planned.length;
      const trashPath = `${STORAGE_TRASH_ROOT}/${batchLabel}/${index}_${sanitizeTrashBasename(target)}`;
      planned.push({
        originalPath: target,
        trashPath,
        kind,
      });
    }

    if (dryRun || planned.length === 0 || historyId === null) {
      return {
        serial: device.serial,
        dryRun,
        guardMode,
        trashRoot: STORAGE_TRASH_ROOT,
        historyId: null,
        planned,
        moved: [],
        skipped,
      };
    }

    const trashBatchDir = `${STORAGE_TRASH_ROOT}/${historyId}`;
    const batchDirKind = await probeStoragePath(transport, device.serial, trashBatchDir, shellOpts);
    if (batchDirKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_TARGET_EXISTS",
        message: `Quarantine batch directory "${trashBatchDir}" already exists.`,
        retryable: false,
      });
    }

    await ensureStorageDirectoryCreated(transport, device.serial, trashBatchDir, shellOpts);

    const createdAt = new Date().toISOString();
    const moved: MovedTrashItem[] = [];
    const recordedEntries: StorageTrashHistoryEntry[] = [];
    let persistedRecord: HistoryRecord | null = null;
    let inFlightEntry: StorageTrashHistoryEntry | null = null;
    let inFlightProvenNoEffect = false;

    try {
      for (const item of planned) {
        // Belt-and-suspenders guard right before every move.
        assertStorageMutationAllowed(item.originalPath, guardMode, opts.env);

        const sourceKind = await probeStoragePath(
          transport,
          device.serial,
          item.originalPath,
          shellOpts,
        );
        if (sourceKind === "symlink") {
          throw new PalmoError({
            code: "POLICY_BLOCKED",
            message: `Refusing to quarantine symlink path "${item.originalPath}".`,
            retryable: false,
          });
        }
        if (sourceKind !== "file" && sourceKind !== "dir") {
          throw new PalmoError({
            code: "STORAGE_NOT_FOUND",
            message: `Source path "${item.originalPath}" is no longer a regular file or directory.`,
            retryable: false,
          });
        }

        const destKind = await probeStoragePath(
          transport,
          device.serial,
          item.trashPath,
          shellOpts,
        );
        if (destKind !== "missing") {
          throw new PalmoError({
            code: "STORAGE_TARGET_EXISTS",
            message: `Quarantine destination "${item.trashPath}" already exists; refusing to overwrite.`,
            retryable: false,
          });
        }

        const confirmedEntry: StorageTrashHistoryEntry = {
          type: "storage_trash",
          originalPath: item.originalPath,
          trashPath: item.trashPath,
        };
        const uncertainInFlightEntry: StorageTrashHistoryEntry = {
          ...confirmedEntry,
          uncertain: true,
        };

        // Persist incrementally BEFORE moving with uncertain=true so disk always reflects
        // confirmed entries plus the step about to execute (never unstarted items).
        const nextEntries = [...recordedEntries, uncertainInFlightEntry];
        if (persistedRecord === null) {
          persistedRecord = await historyStore.save({
            id: historyId,
            createdAt,
            serial: device.serial,
            source: "storage:trash",
            entries: nextEntries,
          });
        } else {
          persistedRecord = await historyStore.update({
            ...persistedRecord,
            entries: nextEntries,
          });
        }

        inFlightEntry = uncertainInFlightEntry;
        inFlightProvenNoEffect = false;
        const moveCmd = buildAtomicStorageMoveCommand(item.originalPath, item.trashPath);
        const moveRes = await transport.shell(device.serial, moveCmd, shellOpts);
        const moveOutcome = parseAtomicStorageMoveOutcome(moveRes);
        if (!moveOutcome.ok) {
          inFlightProvenNoEffect = await confirmNoEffectForMoveOutcome(
            transport,
            device.serial,
            item.originalPath,
            item.trashPath,
            sourceKind,
            moveOutcome.kind,
            shellOpts,
          );
          if (moveOutcome.kind === "exists_dst") {
            throw new PalmoError({
              code: "STORAGE_TARGET_EXISTS",
              message: `Quarantine destination "${item.trashPath}" already exists; refusing to overwrite.`,
              retryable: false,
            });
          }
          if (moveOutcome.kind === "symlink") {
            throw new PalmoError({
              code: "POLICY_BLOCKED",
              message: `Refusing to quarantine symlink path "${item.originalPath}".`,
              retryable: false,
            });
          }
          if (moveOutcome.kind === "missing_src") {
            throw new PalmoError({
              code: "STORAGE_NOT_FOUND",
              message: `Source path "${item.originalPath}" no longer exists.`,
              retryable: false,
            });
          }
          throw new PalmoError({
            code: "STORAGE_STEP_FAILED",
            message: `Failed to quarantine "${item.originalPath}": ${moveOutcome.detail}`,
            retryable: false,
          });
        }

        // Confirm post-conditions before clearing uncertain flag (guards exitCode=null
        // and Toybox mv -n silent no-op on destination collision race).
        const postSourceKind = await probeStoragePath(
          transport,
          device.serial,
          item.originalPath,
          shellOpts,
        );
        const postDestKind = await probeStoragePath(
          transport,
          device.serial,
          item.trashPath,
          shellOpts,
        );
        if (postSourceKind !== "missing" || postDestKind !== sourceKind) {
          inFlightProvenNoEffect = postSourceKind === sourceKind && postDestKind === "missing";
          throw new PalmoError({
            code: "STORAGE_STEP_FAILED",
            message: `Quarantine post-move verification failed for "${item.originalPath}" (source=${postSourceKind}, dest=${postDestKind}, expected=${sourceKind}).`,
            retryable: false,
          });
        }

        inFlightEntry = null;
        recordedEntries.push(confirmedEntry);
        moved.push({
          ...item,
          command: moveCmd,
        });
      }

      if (persistedRecord !== null) {
        persistedRecord = await historyStore.update({
          ...persistedRecord,
          entries: recordedEntries,
        });
      }
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "STORAGE_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      if (persistedRecord === null) {
        await transport
          .shell(device.serial, buildShellCommand(["rmdir", trashBatchDir]), shellOpts)
          .catch(() => undefined);
        throw baseError;
      }

      const uncertainEntry =
        inFlightEntry !== null && !inFlightProvenNoEffect ? inFlightEntry : null;
      const entriesToKeep =
        uncertainEntry !== null ? [...recordedEntries, uncertainEntry] : recordedEntries;

      if (entriesToKeep.length === 0) {
        await transport
          .shell(device.serial, buildShellCommand(["rmdir", trashBatchDir]), shellOpts)
          .catch(() => undefined);
        try {
          await historyStore.remove(persistedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No items were confirmed quarantined, and removing pre-move history "${persistedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      const progressNote =
        uncertainEntry !== null
          ? `Confirmed ${recordedEntries.length} item(s) and preserved 1 uncertain in-flight move before failure`
          : `Quarantined ${recordedEntries.length} item(s) before failure`;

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
            message: `${baseError.message} ${progressNote}; reconciling history "${persistedRecord.id}" failed (${reconcileDetail}), but pre-mutation history "${persistedRecord.id}" remains intact (run "palmo undo ${persistedRecord.id}" to revert).`,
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
      dryRun: false,
      guardMode,
      trashRoot: STORAGE_TRASH_ROOT,
      historyId: persistedRecord?.id ?? null,
      planned,
      moved,
      skipped,
    };
  });
}
