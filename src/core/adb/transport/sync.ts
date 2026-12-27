import { open, type FileHandle } from "node:fs/promises";
import type { AdbSyncWriteOptions } from "@yume-chan/adb";
import { PalmoError } from "../../types.js";
import type { AdbSyncLike, AdbSessionLike } from "./types.js";
import { getErrorCode, isServerUnavailableError } from "./errors.js";
import { DEFAULT_DISPOSE_TIMEOUT_MS, waitOrAbort, settleWithinTimeout } from "./streams.js";
import type { AdbSessions } from "./sessions.js";

const APK_UPLOAD_CHUNK_BYTES = 64 * 1024;

export async function uploadApkAttempt(
  sessions: AdbSessions,
  serial: string,
  apkPath: string,
  remotePath: string,
  remainingMs: number,
  totalTimeoutMs: number,
  markUploadStarted: () => void,
): Promise<void> {
  let fileHandle: FileHandle | null = null;
  try {
    fileHandle = await open(apkPath, "r");
    const stats = await fileHandle.stat();
    if (!stats.isFile()) {
      throw new PalmoError({
        code: "INVALID_APK",
        message: `APK path is not a regular file: "${apkPath}".`,
        retryable: false,
      });
    }
  } catch (error) {
    if (fileHandle !== null) {
      await fileHandle.close().catch(() => undefined);
    }
    if (error instanceof PalmoError) {
      throw error;
    }
    const code = getErrorCode(error);
    const detail = error instanceof Error ? error.message : String(error);
    if (code === "ENOENT") {
      throw new PalmoError({
        code: "APK_NOT_FOUND",
        message: `APK file not found: "${apkPath}".`,
        retryable: false,
      });
    }
    throw new PalmoError({
      code: "INVALID_APK",
      message: `Failed to open APK file "${apkPath}": ${detail}`,
      retryable: false,
    });
  }

  const closeFile = async (): Promise<void> => {
    const handle = fileHandle;
    if (handle !== null) {
      fileHandle = null;
      await handle.close().catch(() => undefined);
    }
  };

  const abortController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort(new Error("APK upload timed out"));
  }, remainingMs);

  let adb: AdbSessionLike | undefined;
  let sync: AdbSyncLike | undefined;

  try {
    adb = await sessions.getOrCreateSession(serial, abortController.signal, totalTimeoutMs);
    sessions.assertActiveSession(serial, adb);
    if (typeof adb.sync !== "function") {
      throw new PalmoError({
        code: "UNSUPPORTED_TRANSPORT",
        message: "ADB session does not support file sync for APK upload.",
        retryable: false,
      });
    }

    const syncPromise = adb.sync();
    void syncPromise.then(
      (lateSync) => {
        if (abortController.signal.aborted) {
          void lateSync.dispose().catch(() => undefined);
        }
      },
      () => undefined,
    );

    const openedSync = await waitOrAbort(syncPromise, abortController.signal);
    if (!openedSync.settled) {
      throw new PalmoError({
        code: "INSTALL_TIMEOUT",
        message: `APK upload timed out after ${totalTimeoutMs}ms while opening sync on device "${serial}".`,
        retryable: true,
      });
    }

    sync = openedSync.value;
    const activeSync = sync;
    const onAbort = (): void => {
      void activeSync.dispose().catch(() => undefined);
      void closeFile();
    };
    abortController.signal.addEventListener("abort", onAbort, { once: true });

    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const handle = fileHandle;
        if (abortController.signal.aborted || handle === null) {
          controller.close();
          return;
        }
        const buffer = new Uint8Array(APK_UPLOAD_CHUNK_BYTES);
        let bytesRead: number;
        try {
          ({ bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null));
        } catch (readError) {
          if (abortController.signal.aborted) {
            controller.close();
            return;
          }
          throw readError;
        }
        if (bytesRead === 0) {
          await closeFile();
          controller.close();
          return;
        }
        controller.enqueue(bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead));
      },
      async cancel() {
        await closeFile();
      },
    });

    markUploadStarted();
    const writePromise = activeSync.write({
      filename: remotePath,
      file: readable as unknown as AdbSyncWriteOptions["file"],
      permission: 0o644,
    });
    void writePromise.catch(() => undefined);

    try {
      const writeOutcome = await waitOrAbort(writePromise, abortController.signal);
      if (!writeOutcome.settled || timedOut) {
        throw new PalmoError({
          code: "INSTALL_TIMEOUT",
          message: `APK upload timed out after ${totalTimeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }
    } finally {
      abortController.signal.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    if (adb !== undefined && isServerUnavailableError(error)) {
      await sessions.evictSession(serial, adb);
    }
    if (timedOut) {
      throw new PalmoError({
        code: "INSTALL_TIMEOUT",
        message: `APK upload timed out after ${totalTimeoutMs}ms on device "${serial}".`,
        retryable: true,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await closeFile();
    if (sync !== undefined) {
      const activeSync = sync;
      const disposeBudgetMs = Math.min(
        DEFAULT_DISPOSE_TIMEOUT_MS,
        Math.max(1, Math.floor(totalTimeoutMs / 2)),
      );
      const disposed = await settleWithinTimeout(
        () => activeSync.dispose(),
        disposeBudgetMs,
      );
      if (!disposed && adb !== undefined) {
          sessions.detach(serial, adb);
        void adb.close().catch(() => undefined);
      }
    }
  }
}
