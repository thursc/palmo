import { open, type FileHandle } from "node:fs/promises";

import type {
  Adb,
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
  AdbSyncWriteOptions,
} from "@yume-chan/adb";

import { buildShellCommand } from "../../adb/escape.js";
import type { AdbSessionLike, AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import { UPLOAD_CHUNK_BYTES } from "./dex-artifact.js";
import { UiDaemonSession } from "./session.js";
import { CLOSE_TIMEOUT_MS, settleWithinTimeout, withTimeout } from "./timeouts.js";
import {
  UI_DAEMON_MAIN_CLASS,
  UI_DAEMON_REMOTE_PATH,
  type UiDaemonManagerOptions,
  type VerifiedUiDaemonDex,
  type UiDaemonProcessLike,
  type UiDaemonSessionFactoryOptions,
} from "./types.js";

export function buildUiDaemonCommand(remotePath = UI_DAEMON_REMOTE_PATH): string {
  return `CLASSPATH=${remotePath} app_process / ${UI_DAEMON_MAIN_CLASS}`;
}

function adaptAdbSubprocess(
  adb: AdbSessionLike,
  proc: AdbShellProtocolProcess | AdbNoneProtocolProcess,
): UiDaemonProcessLike {
  const stdinWriter = proc.stdin.getWriter();
  const stdout = "stdout" in proc ? proc.stdout : proc.output;
  const stderr = "stderr" in proc ? proc.stderr : undefined;

  const base: UiDaemonProcessLike = {
    stdin: {
      write: (chunk) => stdinWriter.write(chunk),
      close: async () => {
        try {
          await stdinWriter.close();
        } finally {
          try {
            stdinWriter.releaseLock();
          } catch {
            // Ignore if already released.
          }
        }
      },
    },
    stdout,
    exited: proc.exited.then(
      (code) => (typeof code === "number" ? code : null),
      () => null,
    ),
    kill: async () => {
      await proc.kill();
    },
    closeAdb: () => adb.close(),
  };

  if (stderr !== undefined) {
    return { ...base, stderr };
  }
  return base;
}

export async function startDaemonSession(
  options: UiDaemonSessionFactoryOptions,
  upload: VerifiedUiDaemonDex | undefined,
  pushTimeoutMs: number,
  pushDex: UiDaemonManagerOptions["pushDex"],
  sessionFactory: UiDaemonManagerOptions["sessionFactory"],
): Promise<UiDaemonSession> {
  const { transport, serial, remotePath } = options;
  let adb: AdbSessionLike | undefined;
  if (upload) {
    const args = [transport, serial, upload.path, upload.sha256, remotePath, pushTimeoutMs] as const;
    if (pushDex) {
      await pushDex(...args);
    } else {
      adb = await transport.openAdbSession?.(serial, { timeoutMs: pushTimeoutMs });
      try {
        await defaultPushDex(adb, ...args);
      } catch (error) {
        if (adb) await settleWithinTimeout(() => adb!.close(), CLOSE_TIMEOUT_MS);
        throw error;
      }
      // A custom factory owns its connection. Some mocks only expose sync.
      const subprocess = adb?.subprocess;
      const protocol = subprocess?.shellProtocol?.isSupported
        ? subprocess.shellProtocol : subprocess?.noneProtocol;
      if (adb && (sessionFactory || typeof protocol?.spawn !== "function")) {
        await settleWithinTimeout(() => adb!.close(), CLOSE_TIMEOUT_MS);
        adb = undefined;
      }
    }
  }
  return sessionFactory ? sessionFactory(options) : defaultCreateDaemonSession(options, adb);
}

async function defaultPushDex(
  adb: AdbSessionLike | undefined,
  transport: AdbTransport,
  serial: string,
  localPath: string,
  sha256: string,
  remotePath: string,
  timeoutMs: number,
): Promise<void> {
  let fileHandle: FileHandle | null = null;
  let sync:
    | {
        write(options: AdbSyncWriteOptions): Promise<void>;
        dispose(): Promise<void>;
      }
    | undefined;

  const closeFile = async (): Promise<void> => {
    const handle = fileHandle;
    if (handle !== null) {
      fileHandle = null;
      await handle.close().catch(() => undefined);
    }
  };

  try {
    // Use the upload connection directly. A queued launch may be waiting for this DEX.
    const subprocess = (adb as Partial<Adb> | undefined)?.subprocess;
    const checkCmd = buildShellCommand(["sha256sum", remotePath]);
    const checkTimeout = Math.min(timeoutMs, 5_000);
    const check: Promise<{ stdout: string; exitCode?: number | null; truncated?: boolean }> =
      subprocess?.shellProtocol?.isSupported && typeof subprocess.shellProtocol.spawnWaitText === "function"
        ? subprocess.shellProtocol.spawnWaitText(checkCmd)
        : typeof subprocess?.noneProtocol?.spawnWaitText === "function"
          ? subprocess.noneProtocol.spawnWaitText(checkCmd).then((stdout) => ({ stdout }))
          : transport.shell(serial, checkCmd, { timeoutMs: checkTimeout, allowConcurrent: true });
    const checkRes = await withTimeout(check, checkTimeout, () => new PalmoError({
      code: "UI_DAEMON_TIMEOUT",
      message: `Checking UI daemon DEX timed out after ${checkTimeout}ms.`,
      retryable: true,
    })).catch(() => null);
    if (
      checkRes !== null &&
      (checkRes.exitCode === 0 || checkRes.exitCode === undefined) &&
      !checkRes.truncated &&
      checkRes.stdout.trim().toLowerCase().split(/\s+/, 1)[0] === sha256
    ) {
      return;
    }
    if (typeof adb?.sync !== "function") {
      throw new PalmoError({
        code: "UI_DAEMON_UNAVAILABLE",
        message: "ADB session does not expose sync() for uploading palmo-ui-daemon.dex.",
        retryable: false,
      });
    }
    fileHandle = await open(localPath, "r");
    sync = await withTimeout(
      adb.sync(),
      timeoutMs,
      () =>
        new PalmoError({
          code: "UI_DAEMON_TIMEOUT",
          message: `Opening ADB sync timed out after ${timeoutMs}ms while pushing UI daemon DEX.`,
          retryable: true,
        }),
    );

    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const handle = fileHandle;
        if (handle === null) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(UPLOAD_CHUNK_BYTES);
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
        if (bytesRead === 0) {
          await closeFile();
          controller.close();
          return;
        }
        controller.enqueue(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
      },
      async cancel() {
        await closeFile();
      },
    });

    await withTimeout(
      sync.write({
        filename: remotePath,
        file: readable as unknown as AdbSyncWriteOptions["file"],
        permission: 0o644,
      }),
      timeoutMs,
      () =>
        new PalmoError({
          code: "UI_DAEMON_TIMEOUT",
          message: `Uploading UI daemon DEX timed out after ${timeoutMs}ms.`,
          retryable: true,
        }),
    );
  } finally {
    await closeFile();
    if (sync !== undefined) {
      await settleWithinTimeout(() => sync!.dispose(), CLOSE_TIMEOUT_MS);
    }
  }
}

async function defaultCreateDaemonSession(
  options: UiDaemonSessionFactoryOptions,
  existing: AdbSessionLike | undefined,
): Promise<UiDaemonSession> {
  if (typeof options.transport.openAdbSession !== "function") {
    throw new PalmoError({
      code: "UI_DAEMON_UNAVAILABLE",
      message: "ADB transport does not support spawning persistent UI daemon sessions.",
      retryable: false,
    });
  }

  const adb = existing ?? await options.transport.openAdbSession(options.serial, {
    timeoutMs: options.timeoutMs,
  });

  try {
    const abortController = new AbortController();
    const timer = setTimeout(() => {
      abortController.abort(new Error("UI daemon spawn timed out"));
    }, options.timeoutMs);
    timer.unref();

    let proc: UiDaemonProcessLike;
    try {
      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol?.isSupported) {
        const spawned = await shellProtocol.spawn(
          [options.command],
          abortController.signal,
        );
        proc = adaptAdbSubprocess(adb, spawned);
      } else {
        const spawned = await adb.subprocess.noneProtocol.spawn(
          [options.command],
          abortController.signal,
        );
        proc = adaptAdbSubprocess(adb, spawned);
      }
    } finally {
      clearTimeout(timer);
    }

    return new UiDaemonSession({
      serial: options.serial,
      process: proc,
      defaultTimeoutMs: options.timeoutMs,
    });
  } catch (error) {
    await settleWithinTimeout(() => adb.close(), CLOSE_TIMEOUT_MS);
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UI_DAEMON_FAILED",
      message: `Failed to spawn UI daemon on device "${options.serial}": ${detail}`,
      retryable: true,
    });
  }
}
