import {
  buildAtomicStorageMoveCommand,
  foldStoragePath,
  getParentStoragePath,
  parseAtomicStorageMoveOutcome,
  STORAGE_ROOT,
  storagePathsOverlap,
  type StorageProbeKind,
} from "../adb/escape.js";
import { type AdbTransport, resolveDevice } from "../adb/transport.js";
import {
  generateHistoryId,
  type HistoryStore,
  type StorageMoveHistoryEntry,
} from "../history/history.js";
import { PalmoError } from "../types.js";
import { assertStorageMutationAllowed, validateGuardMode } from "./policy.js";
import {
  confirmNoEffectForMoveOutcome,
  ensureStorageDirectoryCreated,
} from "./mutation.js";
import { buildShellOptions, probeStoragePath } from "./shell.js";
import type { MoveStorageOptions, MoveStorageResult } from "./types.js";

export async function moveStorage(
  transport: AdbTransport,
  historyStore: HistoryStore,
  opts: MoveStorageOptions,
): Promise<MoveStorageResult> {
  const dryRun = opts.dryRun ?? true;
  const guardMode = validateGuardMode(opts.guardMode, opts.env);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  const from = assertStorageMutationAllowed(opts.from, guardMode, opts.env);
  const to = assertStorageMutationAllowed(opts.to, guardMode, opts.env);

  if (foldStoragePath(from) === foldStoragePath(to)) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Source and destination paths cannot be the same: "${from}".`,
      retryable: false,
    });
  }
  if (storagePathsOverlap(from, to)) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Cannot move "${from}" into an overlapping ancestor or descendant path "${to}".`,
      retryable: false,
    });
  }

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const fromKind = await probeStoragePath(transport, device.serial, from, shellOpts);
    if (fromKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to move symlink path "${from}".`,
        retryable: false,
      });
    }
    if (fromKind === "missing") {
      throw new PalmoError({
        code: "STORAGE_NOT_FOUND",
        message: `Source storage path "${from}" does not exist.`,
        retryable: false,
      });
    }
    if (fromKind !== "file" && fromKind !== "dir") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to move unsupported storage entry "${from}".`,
        retryable: false,
      });
    }

    const toKind = await probeStoragePath(transport, device.serial, to, shellOpts);
    if (toKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Destination path "${to}" (or an ancestor) is a symlink; refusing to move.`,
        retryable: false,
      });
    }
    if (toKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_TARGET_EXISTS",
        message: `Destination path "${to}" already exists; refusing to overwrite.`,
        retryable: false,
      });
    }

    const toParent = getParentStoragePath(to);
    let toParentKind: StorageProbeKind = "dir";
    if (toParent !== STORAGE_ROOT) {
      toParentKind = await probeStoragePath(transport, device.serial, toParent, shellOpts);
      if (toParentKind === "symlink") {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Destination parent "${toParent}" is a symlink; refusing to move.`,
          retryable: false,
        });
      }
      if (toParentKind !== "dir" && toParentKind !== "missing") {
        throw new PalmoError({
          code: "STORAGE_NOT_DIRECTORY",
          message: `Destination parent "${toParent}" exists and is not a directory.`,
          retryable: false,
        });
      }
    }

    if (dryRun) {
      return {
        serial: device.serial,
        dryRun: true,
        guardMode,
        from,
        to,
        kind: fromKind,
        historyId: null,
        moved: false,
        command: null,
      };
    }

    if (toParent !== STORAGE_ROOT && toParentKind === "missing") {
      await ensureStorageDirectoryCreated(transport, device.serial, toParent, shellOpts);
    }

    const historyId = generateHistoryId("storage_move");
    const createdAt = new Date().toISOString();
    const confirmedEntry: StorageMoveHistoryEntry = {
      type: "storage_move",
      fromPath: from,
      toPath: to,
    };
    const uncertainInFlightEntry: StorageMoveHistoryEntry = {
      ...confirmedEntry,
      uncertain: true,
    };

    let persistedRecord = await historyStore.save({
      id: historyId,
      createdAt,
      serial: device.serial,
      source: "storage:move",
      entries: [uncertainInFlightEntry],
    });

    let provenNoEffect = false;
    const moveCmd = buildAtomicStorageMoveCommand(from, to);

    try {
      const moveRes = await transport.shell(device.serial, moveCmd, shellOpts);
      const moveOutcome = parseAtomicStorageMoveOutcome(moveRes);
      if (!moveOutcome.ok) {
        provenNoEffect = await confirmNoEffectForMoveOutcome(
          transport,
          device.serial,
          from,
          to,
          fromKind,
          moveOutcome.kind,
          shellOpts,
        );
        if (moveOutcome.kind === "exists_dst") {
          throw new PalmoError({
            code: "STORAGE_TARGET_EXISTS",
            message: `Destination path "${to}" already exists; refusing to overwrite.`,
            retryable: false,
          });
        }
        if (moveOutcome.kind === "symlink") {
          throw new PalmoError({
            code: "POLICY_BLOCKED",
            message: `Refusing to move symlink path "${from}" or "${to}".`,
            retryable: false,
          });
        }
        if (moveOutcome.kind === "missing_src") {
          throw new PalmoError({
            code: "STORAGE_NOT_FOUND",
            message: `Source storage path "${from}" does not exist.`,
            retryable: false,
          });
        }
        throw new PalmoError({
          code: "STORAGE_STEP_FAILED",
          message: `Failed to move "${from}" to "${to}": ${moveOutcome.detail}`,
          retryable: false,
        });
      }

      const postFromKind = await probeStoragePath(transport, device.serial, from, shellOpts);
      const postToKind = await probeStoragePath(transport, device.serial, to, shellOpts);
      if (postFromKind !== "missing" || postToKind !== fromKind) {
        provenNoEffect = postFromKind === fromKind && postToKind === "missing";
        throw new PalmoError({
          code: "STORAGE_STEP_FAILED",
          message: `Post-move verification failed for "${from}" -> "${to}" (source=${postFromKind}, dest=${postToKind}, expected=${fromKind}).`,
          retryable: false,
        });
      }

      persistedRecord = await historyStore.update({
        ...persistedRecord,
        entries: [confirmedEntry],
      });
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "STORAGE_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      if (provenNoEffect) {
        try {
          await historyStore.remove(persistedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No move was confirmed, and removing pre-move history "${persistedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      throw new PalmoError({
        code: baseError.code,
        message: `${baseError.message} Move outcome is uncertain; preserved history "${persistedRecord.id}" (run "palmo undo ${persistedRecord.id}" if needed).`,
        retryable: baseError.retryable,
      });
    }

    return {
      serial: device.serial,
      dryRun: false,
      guardMode,
      from,
      to,
      kind: fromKind,
      historyId: persistedRecord.id,
      moved: true,
      command: moveCmd,
    };
  });
}
