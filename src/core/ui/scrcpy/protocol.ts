import { open, type FileHandle } from "node:fs/promises";
import type { Adb } from "@yume-chan/adb";
import {
  AdbScrcpyClient,
  AdbScrcpyOptions3_0,
  AdbScrcpyOptions3_0_1,
  AdbScrcpyOptions3_0_2,
  AdbScrcpyOptions3_1,
  AdbScrcpyOptions3_2,
  AdbScrcpyOptions3_3,
  AdbScrcpyOptions3_3_1,
  AdbScrcpyOptions3_3_2,
  AdbScrcpyOptions3_3_3,
  AdbScrcpyOptionsLatest,
  type AdbScrcpyOptions,
} from "@yume-chan/adb-scrcpy";
import { DefaultServerPath, type ScrcpyOptions1_15 } from "@yume-chan/scrcpy";
import type { AdbSessionLike, AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import type { ScrcpyScreenSize } from "./types.js";
import { withTimeout } from "./runtime.js";

export const SERVER_UPLOAD_CHUNK_BYTES = 64 * 1024;

const WM_OVERRIDE_SIZE_RE = /Override size:\s*(\d+)x(\d+)/i;
const WM_PHYSICAL_SIZE_RE = /Physical size:\s*(\d+)x(\d+)/i;

type PushServerStream = Parameters<typeof AdbScrcpyClient.pushServer>[1];
export type AnyScrcpyV3Options = AdbScrcpyOptions<Pick<ScrcpyOptions1_15.Init, "tunnelForward">>;

export function createScrcpyOptionsForVersion(
  version: string,
  video: boolean,
): AnyScrcpyV3Options {
  const init = {
    logLevel: "warn" as const,
    control: true,
    video,
    audio: false,
    clipboardAutosync: false,
    cleanup: true,
    powerOn: false,
    stayAwake: false,
    sendDeviceMeta: true,
    sendCodecMeta: true,
    sendFrameMeta: true,
    ...(video ? { videoCodec: "h264" as const, maxSize: 0 } : {}),
  };

  switch (version) {
    case "3.0":
      return new AdbScrcpyOptions3_0(init);
    case "3.0.1":
      return new AdbScrcpyOptions3_0_1(init);
    case "3.0.2":
      return new AdbScrcpyOptions3_0_2(init);
    case "3.1":
      return new AdbScrcpyOptions3_1(init);
    case "3.2":
      return new AdbScrcpyOptions3_2(init);
    case "3.3":
      return new AdbScrcpyOptions3_3(init);
    case "3.3.1":
      return new AdbScrcpyOptions3_3_1(init);
    case "3.3.2":
      return new AdbScrcpyOptions3_3_2(init);
    case "3.3.3":
      return new AdbScrcpyOptions3_3_3(init);
    default:
      return new AdbScrcpyOptionsLatest(init, { version });
  }
}

export function assertFullTangoAdbSession(
  session: AdbSessionLike,
  serial: string,
): Adb {
  const candidate = session as Partial<Adb>;
  if (
    typeof candidate.sync !== "function" ||
    typeof candidate.createSocket !== "function" ||
    candidate.reverse === undefined ||
    candidate.subprocess?.noneProtocol === undefined
  ) {
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `ADB session for device "${serial}" does not expose Tango ADB sockets required by scrcpy.`,
      retryable: false,
    });
  }
  return candidate as Adb;
}

export async function queryScreenSizeFromWm(
  adb: Adb,
  transport: AdbTransport,
  serial: string,
  timeoutMs: number,
): Promise<ScrcpyScreenSize> {
  // A queued launch may already be waiting for this session.
  const { shellProtocol, noneProtocol } = adb.subprocess;
  const query: Promise<{ stdout: string; exitCode: number | null }> =
    shellProtocol?.isSupported && typeof shellProtocol.spawnWaitText === "function"
      ? shellProtocol.spawnWaitText("wm size")
      : typeof noneProtocol?.spawnWaitText === "function"
        ? noneProtocol.spawnWaitText("wm size").then((stdout) => ({ stdout, exitCode: null }))
        : transport.shell(serial, ["wm", "size"], { timeoutMs, allowConcurrent: true });
  const res = await withTimeout(query, timeoutMs, () => new PalmoError({
    code: "SCRCPY_SESSION_ERROR",
    message: `Querying "wm size" timed out after ${timeoutMs}ms on device "${serial}".`,
    retryable: true,
  }));
  if (res.exitCode !== null && res.exitCode !== 0) {
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `Failed to query display dimensions via "wm size" on device "${serial}" (exit code ${res.exitCode}).`,
      retryable: true,
    });
  }

  const overrideMatch = WM_OVERRIDE_SIZE_RE.exec(res.stdout);
  const physicalMatch = WM_PHYSICAL_SIZE_RE.exec(res.stdout);
  const match = overrideMatch ?? physicalMatch;
  const width = Number.parseInt(match?.[1] ?? "", 10);
  const height = Number.parseInt(match?.[2] ?? "", 10);

  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `Unable to parse display dimensions from "wm size" on device "${serial}".`,
      retryable: true,
    });
  }

  return { width, height };
}

export async function pushScrcpyServerFile(
  adb: Adb,
  serverPath: string,
  timeoutMs: number,
): Promise<void> {
  let fileHandle: FileHandle | null = null;
  try {
    fileHandle = await open(serverPath, "r");
    const stats = await fileHandle.stat();
    if (!stats.isFile() || stats.size <= 0) {
      throw new PalmoError({
        code: "SCRCPY_UNAVAILABLE",
        message: `scrcpy-server path is not a valid non-empty regular file: "${serverPath}".`,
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
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_UNAVAILABLE",
      message: `Failed to open scrcpy-server binary "${serverPath}": ${detail}`,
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

  const readable = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const handle = fileHandle;
      if (handle === null) {
        controller.close();
        return;
      }
      const buffer = new Uint8Array(SERVER_UPLOAD_CHUNK_BYTES);
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null));
      } catch {
        if (fileHandle === null) {
          controller.close();
          return;
        }
        throw new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Failed reading scrcpy-server binary "${serverPath}" during upload.`,
          retryable: true,
        });
      }
      if (bytesRead === 0) {
        await closeFile();
        controller.close();
        return;
      }
      controller.enqueue(
        bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead),
      );
    },
    async cancel() {
      await closeFile();
    },
  });

  const pushPromise = AdbScrcpyClient.pushServer(
    adb,
    readable as unknown as PushServerStream,
    DefaultServerPath,
  );
  void pushPromise.catch(() => undefined);

  try {
    await withTimeout(
      pushPromise,
      timeoutMs,
      () =>
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Uploading scrcpy-server timed out after ${timeoutMs}ms.`,
          retryable: true,
        }),
    );
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `Failed to upload scrcpy-server: ${detail}`,
      retryable: true,
    });
  } finally {
    await closeFile();
  }
}
