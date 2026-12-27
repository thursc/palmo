import type { ChildProcess } from "node:child_process";
import { ScrcpyVideoCodecId } from "@yume-chan/scrcpy";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_FFMPEG_TIMEOUT_MS,
  type ExecFileLike,
  type DecodeVideoToPngOptions,
} from "./types.js";
import { getErrorCode, defaultExecFile } from "./runtime.js";

export const FFMPEG_PROBE_TIMEOUT_MS = 3_000;
const FFMPEG_FORCE_KILL_GRACE_MS = 250;
const FFMPEG_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function resolveFfmpegPath(options: {
  readonly ffmpegPath?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env ?? process.env;
  const raw = options.ffmpegPath ?? env.PALMO_FFMPEG_PATH;
  if (raw === undefined) {
    return "ffmpeg";
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return "ffmpeg";
  }
  if (trimmed.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "PALMO_FFMPEG_PATH cannot contain NUL bytes.",
      retryable: false,
    });
  }
  return trimmed;
}

function hasPngMagicAt(bytes: Uint8Array, offset: number): boolean {
  if (offset + PNG_MAGIC.byteLength > bytes.byteLength) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[offset + i] !== PNG_MAGIC[i]) {
      return false;
    }
  }
  return true;
}

export function extractLastPngFromBuffer(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 24) {
    return null;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let lastStart = -1;
  let lastEnd = -1;

  while (hasPngMagicAt(bytes, offset)) {
    let pos = offset + PNG_MAGIC.byteLength;
    let foundIend = false;

    while (pos + 12 <= bytes.byteLength) {
      const chunkLength = view.getUint32(pos, false);
      const nextPos = pos + 12 + chunkLength;
      if (nextPos > bytes.byteLength || nextPos <= pos) {
        break;
      }

      const isIend =
        bytes[pos + 4] === 0x49 &&
        bytes[pos + 5] === 0x45 &&
        bytes[pos + 6] === 0x4e &&
        bytes[pos + 7] === 0x44;

      if (isIend) {
        if (chunkLength !== 0) {
          break;
        }
        lastStart = offset;
        lastEnd = nextPos;
        offset = nextPos;
        foundIend = true;
        break;
      }

      pos = nextPos;
    }

    if (!foundIend) {
      break;
    }
  }

  if (lastStart >= 0 && lastEnd > lastStart) {
    return bytes.slice(lastStart, lastEnd);
  }
  return null;
}

function terminateChildProcessCleanly(
  child: ChildProcess,
  forceKillGraceMs = FFMPEG_FORCE_KILL_GRACE_MS,
): void {
  let exited = child.exitCode !== null || child.signalCode !== null;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

  const markExited = (): void => {
    exited = true;
    if (forceKillTimer !== undefined) {
      clearTimeout(forceKillTimer);
      forceKillTimer = undefined;
    }
    child.off("exit", markExited);
    child.off("close", markExited);
  };

  child.once("exit", markExited);
  child.once("close", markExited);

  try {
    child.stdin?.destroy();
  } catch {
    // Best-effort stdin cleanup.
  }

  if (exited) {
    markExited();
    return;
  }

  try {
    child.kill("SIGTERM");
  } catch {
    // Process may already have exited.
  }

  if (exited || child.exitCode !== null || child.signalCode !== null) {
    markExited();
    return;
  }

  forceKillTimer = setTimeout(() => {
    const stillRunning =
      !exited && child.exitCode === null && child.signalCode === null;
    markExited();
    if (stillRunning) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }, Math.max(1, forceKillGraceMs));
  forceKillTimer.unref();
}

function codecToFfmpegInputFormat(codec: ScrcpyVideoCodecId): string {
  switch (codec) {
    case ScrcpyVideoCodecId.H264:
      return "h264";
    case ScrcpyVideoCodecId.H265:
      return "hevc";
    case ScrcpyVideoCodecId.AV1:
      return "obu";
    default:
      return "h264";
  }
}

export async function checkFfmpegAvailable(
  ffmpegPath: string,
  timeoutMs = FFMPEG_PROBE_TIMEOUT_MS,
  execFileImpl: ExecFileLike = defaultExecFile,
  forceKillGraceMs = FFMPEG_FORCE_KILL_GRACE_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolveAvailable) => {
    let settled = false;

    const finish = (available: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveAvailable(available);
    };

    let child: ChildProcess;
    try {
      child = execFileImpl(
        ffmpegPath,
        ["-version"],
        {
          encoding: "buffer",
          maxBuffer: 256 * 1024,
          windowsHide: true,
          shell: false,
        },
        (error) => {
          finish(error === null);
        },
      );
    } catch {
      resolveAvailable(false);
      return;
    }

    const timer = setTimeout(() => {
      terminateChildProcessCleanly(child, forceKillGraceMs);
      finish(false);
    }, Math.max(1, timeoutMs));
    timer.unref();
  });
}
function ffmpegNotFound(ffmpegPath: string): PalmoError {
  return new PalmoError({
    code: "FFMPEG_UNAVAILABLE",
    message: `ffmpeg binary "${ffmpegPath}" was not found. Install ffmpeg or set PALMO_FFMPEG_PATH.`,
    retryable: false,
  });
}

function frameDecodeError(error: Error, stderr: Buffer, ffmpegPath: string): PalmoError {
  if (getErrorCode(error) === "ENOENT") {
    return ffmpegNotFound(ffmpegPath);
  }
  const stderrText = Buffer.isBuffer(stderr)
    ? stderr.toString("utf8").trim()
    : "";
  const detail =
    stderrText.length > 0
      ? stderrText.split("\n")[0]?.trim() ?? error.message
      : error.message;
  return new PalmoError({
    code: "SCRCPY_SESSION_ERROR",
    message: `ffmpeg frame decode failed: ${detail}`,
    retryable: true,
  });
}

export async function decodeVideoBufferToPngWithFfmpeg(
  videoBytes: Uint8Array,
  options: DecodeVideoToPngOptions = {},
): Promise<Uint8Array> {
  if (videoBytes.byteLength === 0) {
    throw new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: "Cannot decode an empty scrcpy video buffer.",
      retryable: true,
    });
  }

  const ffmpegPath = options.ffmpegPath ?? "ffmpeg";
  const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  const forceKillGraceMs = options.forceKillGraceMs ?? FFMPEG_FORCE_KILL_GRACE_MS;
  const maxBuffer = options.maxBufferBytes ?? FFMPEG_MAX_BUFFER_BYTES;
  const execFileImpl = options.execFileImpl ?? defaultExecFile;
  const inputFormat = codecToFfmpegInputFormat(options.codec ?? ScrcpyVideoCodecId.H264);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid ffmpeg timeoutMs value: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }

  const args = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    inputFormat,
    "-i",
    "pipe:0",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "pipe:1",
  ] as const;

  return new Promise<Uint8Array>((resolvePng, rejectPng) => {
    let settled = false;

    const fail = (err: PalmoError): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      rejectPng(err);
    };

    const succeed = (png: Uint8Array): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolvePng(png);
    };

    let child: ChildProcess;
    try {
      child = execFileImpl(
        ffmpegPath,
        args,
        {
          encoding: "buffer",
          maxBuffer,
          windowsHide: true,
          shell: false,
        },
        (error, stdout, stderr) => {
          if (settled) {
            return;
          }

          if (error !== null) {
            fail(frameDecodeError(error, stderr, ffmpegPath));
            return;
          }

          const rawStdout = new Uint8Array(
            stdout.buffer,
            stdout.byteOffset,
            stdout.byteLength,
          );
          const png = extractLastPngFromBuffer(rawStdout);
          if (png === null) {
            fail(
              new PalmoError({
                code: "SCRCPY_SESSION_ERROR",
                message: "ffmpeg did not emit a valid PNG frame from scrcpy video stream.",
                retryable: true,
              }),
            );
            return;
          }

          succeed(png);
        },
      );
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") {
        rejectPng(ffmpegNotFound(ffmpegPath));
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      rejectPng(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Failed to start ffmpeg: ${detail}`,
          retryable: true,
        }),
      );
      return;
    }

    const timer = setTimeout(() => {
      terminateChildProcessCleanly(child, forceKillGraceMs);
      fail(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `ffmpeg frame decode timed out after ${timeoutMs}ms.`,
          retryable: true,
        }),
      );
    }, Math.max(1, timeoutMs));

    if (child.stdin !== null) {
      child.stdin.on("error", () => undefined);
      child.stdin.end(
        Buffer.from(videoBytes.buffer, videoBytes.byteOffset, videoBytes.byteLength),
      );
    }
  });
}
