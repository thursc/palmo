import { AdbScrcpyClient } from "@yume-chan/adb-scrcpy";
import { DefaultServerPath, type ScrcpyControlMessageWriter } from "@yume-chan/scrcpy";
import type { AdbSessionLike, AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_SCRCPY_TIMEOUT_MS,
  type ExecFileLike,
  type ScrcpyScreenSize,
  type ScrcpyReadableLike,
  type ScrcpyVideoStreamLike,
  type TangoScrcpySessionInit,
  type TangoScrcpyConnectOptions,
} from "./types.js";
import { CLOSE_TIMEOUT_MS, settleWithinTimeout, withTimeout } from "./runtime.js";
import { detectScrcpyServerVersion } from "./server-files.js";
import {
  type AnyScrcpyV3Options,
  createScrcpyOptionsForVersion,
  assertFullTangoAdbSession,
  queryScreenSizeFromWm,
  pushScrcpyServerFile,
} from "./protocol.js";

export async function connectScrcpy<T>(
  options: TangoScrcpyConnectOptions,
  createSession: (init: TangoScrcpySessionInit) => T,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCRCPY_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid scrcpy timeoutMs value: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }

  if (typeof options.transport.openAdbSession !== "function") {
    throw new PalmoError({
      code: "SCRCPY_UNAVAILABLE",
      message: "Current ADB transport does not support opening Tango ADB sessions for scrcpy.",
      retryable: false,
    });
  }

  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(1, deadline - Date.now());

  let rawSession: AdbSessionLike | undefined;
  let client: AdbScrcpyClient<AnyScrcpyV3Options> | undefined;

  try {
    rawSession = await options.transport.openAdbSession(options.serial, {
      timeoutMs: remaining(),
    });
    const adb = assertFullTangoAdbSession(rawSession, options.serial);

    await pushScrcpyServerFile(adb, options.serverPath, remaining());

    const version = detectScrcpyServerVersion(options.serverPath);
    const scrcpyOptions = createScrcpyOptionsForVersion(version, options.video);

    let startTimedOut = false;
    const startPromise = AdbScrcpyClient.start(adb, DefaultServerPath, scrcpyOptions);
    void startPromise.then(
      (lateClient) => {
        if (startTimedOut) {
          void lateClient.close().catch(() => undefined);
        }
      },
      () => undefined,
    );

    client = await withTimeout(
      startPromise,
      remaining(),
      () => {
        startTimedOut = true;
        return new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Starting scrcpy-server v${version} timed out after ${timeoutMs}ms on device "${options.serial}".`,
          retryable: true,
        });
      },
    );

    const controller = client.controller;
    if (controller === undefined) {
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `scrcpy-server started without a control socket on device "${options.serial}".`,
        retryable: true,
      });
    }

    let videoStream: ScrcpyVideoStreamLike | undefined;
    if (options.video && client.videoStream !== undefined) {
      const videoStreamPromise = client.videoStream;
      void videoStreamPromise.catch(() => undefined);
      videoStream = await withTimeout(
        videoStreamPromise,
        remaining(),
        () =>
          new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `Waiting for scrcpy video metadata timed out after ${timeoutMs}ms on device "${options.serial}".`,
            retryable: true,
          }),
      );
    }

    let screenSize: ScrcpyScreenSize;
    if (
      videoStream !== undefined &&
      videoStream.width > 0 &&
      videoStream.height > 0
    ) {
      screenSize = { width: videoStream.width, height: videoStream.height };
    } else if (
      videoStream !== undefined &&
      videoStream.metadata.width !== undefined &&
      videoStream.metadata.width > 0 &&
      videoStream.metadata.height !== undefined &&
      videoStream.metadata.height > 0
    ) {
      screenSize = {
        width: videoStream.metadata.width,
        height: videoStream.metadata.height,
      };
    } else {
      screenSize = await queryScreenSizeFromWm(
        adb,
        options.transport,
        options.serial,
        remaining(),
      );
    }

    const activeClient = client;
    const activeAdb = adb;
    const init: {
      serial: string;
      controller: ScrcpyControlMessageWriter;
      output: ScrcpyReadableLike<string>;
      exited: Promise<void>;
      disconnected: Promise<void>;
      videoStream?: ScrcpyVideoStreamLike;
      screenSize: ScrcpyScreenSize;
      transport: AdbTransport;
      closeClient: () => Promise<void>;
      closeAdb: () => Promise<void>;
      ffmpegPath?: string;
      execFileImpl?: ExecFileLike;
      sleep?: (ms: number) => Promise<void>;
      defaultControlTimeoutMs?: number;
      retainIdleFrames?: boolean;
    } = {
      serial: options.serial,
      controller,
      output: activeClient.output as unknown as ScrcpyReadableLike<string>,
      exited: activeClient.exited,
      disconnected: activeAdb.disconnected,
      transport: options.transport,
      screenSize,
      closeClient: () => activeClient.close(),
      closeAdb: () => activeAdb.close(),
    };

    if (videoStream !== undefined) {
      init.videoStream = videoStream;
    }
    if (options.ffmpegPath !== undefined) {
      init.ffmpegPath = options.ffmpegPath;
    }
    if (options.execFileImpl !== undefined) {
      init.execFileImpl = options.execFileImpl;
    }
    if (options.sleep !== undefined) {
      init.sleep = options.sleep;
    }
    if (options.controlTimeoutMs !== undefined) {
      init.defaultControlTimeoutMs = options.controlTimeoutMs;
    }
    if (options.retainIdleFrames !== undefined) {
      init.retainIdleFrames = options.retainIdleFrames;
    }

    return createSession(init);
  } catch (error) {
    if (client !== undefined) {
      await settleWithinTimeout(() => client!.close(), CLOSE_TIMEOUT_MS);
    }
    if (rawSession !== undefined) {
      await settleWithinTimeout(() => rawSession!.close(), CLOSE_TIMEOUT_MS);
    }
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `Failed to start scrcpy session on device "${options.serial}": ${detail}`,
      retryable: true,
    });
  }
}
