import {
  execFile,
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptionsWithBufferEncoding,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  stat,
  unlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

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
import {
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
  AndroidMotionEventAction,
  DefaultServerPath,
  ScrcpyPointerId,
  ScrcpyVideoCodecId,
  type AndroidKeyCode,
  type ScrcpyControlMessageWriter,
  type ScrcpyMediaStreamPacket,
  type ScrcpyOptions1_15,
} from "@yume-chan/scrcpy";

import { validateSafeHttpUrl } from "../adb/escape.js";
import type { AdbSessionLike, AdbTransport } from "../adb/transport.js";
import {
  SCRCPY_SERVER_FILENAME,
  SCRCPY_SERVER_VERSION,
  resolveScrcpyServerCachePath,
} from "../paths.js";
import { PalmoError } from "../types.js";
import {
  PERSISTENT_DECODER_MAX_ATTEMPT_MS,
  PersistentH264Decoder,
  resolvePersistentDecoderEnabled,
  type SpawnLike,
} from "./video-decoder.js";

export { SCRCPY_SERVER_FILENAME, SCRCPY_SERVER_VERSION };

export const SCRCPY_SERVER_URL =
  "https://github.com/Genymobile/scrcpy/releases/download/v3.3.4/scrcpy-server-v3.3.4";
export const SCRCPY_SERVER_SHA256 =
  "8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e";

export const UI_DRIVERS = ["auto", "adb", "scrcpy"] as const;
export type UiDriver = (typeof UI_DRIVERS)[number];

export const DEFAULT_SCRCPY_SERVER_VERSION = SCRCPY_SERVER_VERSION;
export const DEFAULT_SCRCPY_SYNC_TIMEOUT_MS = 30_000;
export const DEFAULT_SCRCPY_SYNC_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_SCRCPY_TIMEOUT_MS = 15_000;
export const DEFAULT_CONTROL_TIMEOUT_MS = 5_000;
export const DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS = 5_000;
export const DEFAULT_FFMPEG_TIMEOUT_MS = 5_000;
export const DEFAULT_SWIPE_DURATION_MS = 300;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_SCRCPY_SYNC_REDIRECTS = 5;
const SYNC_BUFFER_SLAB_BYTES = 64 * 1024;
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const WHITESPACE_RE = /\s/;

const SERVER_UPLOAD_CHUNK_BYTES = 64 * 1024;
const CLOSE_TIMEOUT_MS = 3_000;
const FFMPEG_PROBE_TIMEOUT_MS = 3_000;
const FFMPEG_FORCE_KILL_GRACE_MS = 250;
const FFMPEG_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_GOP_PACKETS = 120;
const MAX_GOP_BYTES = 8 * 1024 * 1024;
const RESET_VIDEO_GOP_THRESHOLD = 60;
const RESET_VIDEO_WAIT_MS = 300;
const MAX_OUTPUT_TAIL_LINES = 20;
const MAX_SWIPE_STEPS = 30;
const MIN_SWIPE_STEPS = 2;
const SWIPE_FRAME_INTERVAL_MS = 16;

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCRCPY_VERSION_IN_NAME_RE = /(?:^|[-_v])(3\.\d+(?:\.\d+)?)(?:\.jar)?$/i;
const WM_OVERRIDE_SIZE_RE = /Override size:\s*(\d+)x(\d+)/i;
const WM_PHYSICAL_SIZE_RE = /Physical size:\s*(\d+)x(\d+)/i;
const NUMERIC_KEYCODE_RE = /^\d+$/;

const ANDROID_KEYCODE_MAP: Readonly<Record<string, number>> = {
  UNKNOWN: 0,
  SOFT_LEFT: 1,
  SOFT_RIGHT: 2,
  HOME: 3,
  BACK: 4,
  CALL: 5,
  ENDCALL: 6,
  "0": 7,
  "1": 8,
  "2": 9,
  "3": 10,
  "4": 11,
  "5": 12,
  "6": 13,
  "7": 14,
  "8": 15,
  "9": 16,
  STAR: 17,
  POUND: 18,
  DPAD_UP: 19,
  DPAD_DOWN: 20,
  DPAD_LEFT: 21,
  DPAD_RIGHT: 22,
  DPAD_CENTER: 23,
  VOLUME_UP: 24,
  VOLUME_DOWN: 25,
  POWER: 26,
  CAMERA: 27,
  CLEAR: 28,
  A: 29,
  B: 30,
  C: 31,
  D: 32,
  E: 33,
  F: 34,
  G: 35,
  H: 36,
  I: 37,
  J: 38,
  K: 39,
  L: 40,
  M: 41,
  N: 42,
  O: 43,
  P: 44,
  Q: 45,
  R: 46,
  S: 47,
  T: 48,
  U: 49,
  V: 50,
  W: 51,
  X: 52,
  Y: 53,
  Z: 54,
  COMMA: 55,
  PERIOD: 56,
  ALT_LEFT: 57,
  ALT_RIGHT: 58,
  SHIFT_LEFT: 59,
  SHIFT_RIGHT: 60,
  TAB: 61,
  SPACE: 62,
  SYM: 63,
  EXPLORER: 64,
  ENVELOPE: 65,
  ENTER: 66,
  DEL: 67,
  BACKSPACE: 67,
  GRAVE: 68,
  MINUS: 69,
  EQUALS: 70,
  LEFT_BRACKET: 71,
  RIGHT_BRACKET: 72,
  BACKSLASH: 73,
  SEMICOLON: 74,
  APOSTROPHE: 75,
  SLASH: 76,
  AT: 77,
  NUM: 78,
  HEADSETHOOK: 79,
  FOCUS: 80,
  PLUS: 81,
  MENU: 82,
  NOTIFICATION: 83,
  SEARCH: 84,
  MEDIA_PLAY_PAUSE: 85,
  MEDIA_STOP: 86,
  MEDIA_NEXT: 87,
  MEDIA_PREVIOUS: 88,
  MEDIA_REWIND: 89,
  MEDIA_FAST_FORWARD: 90,
  MUTE: 91,
  PAGE_UP: 92,
  PAGE_DOWN: 93,
  ESCAPE: 111,
  FORWARD_DEL: 112,
  DELETE: 112,
  CTRL_LEFT: 113,
  CTRL_RIGHT: 114,
  CAPS_LOCK: 115,
  SCROLL_LOCK: 116,
  META_LEFT: 117,
  META_RIGHT: 118,
  FUNCTION: 119,
  SYSRQ: 120,
  BREAK: 121,
  MOVE_HOME: 122,
  MOVE_END: 123,
  INSERT: 124,
  FORWARD: 125,
  MEDIA_PLAY: 126,
  MEDIA_PAUSE: 127,
  F1: 131,
  F2: 132,
  F3: 133,
  F4: 134,
  F5: 135,
  F6: 136,
  F7: 137,
  F8: 138,
  F9: 139,
  F10: 140,
  F11: 141,
  F12: 142,
  NUM_LOCK: 143,
  NUMPAD_0: 144,
  NUMPAD_1: 145,
  NUMPAD_2: 146,
  NUMPAD_3: 147,
  NUMPAD_4: 148,
  NUMPAD_5: 149,
  NUMPAD_6: 150,
  NUMPAD_7: 151,
  NUMPAD_8: 152,
  NUMPAD_9: 153,
  NUMPAD_DIVIDE: 154,
  NUMPAD_MULTIPLY: 155,
  NUMPAD_SUBTRACT: 156,
  NUMPAD_ADD: 157,
  NUMPAD_DOT: 158,
  NUMPAD_COMMA: 159,
  NUMPAD_ENTER: 160,
  NUMPAD_EQUALS: 161,
  NUMPAD_LEFT_PAREN: 162,
  NUMPAD_RIGHT_PAREN: 163,
  VOLUME_MUTE: 164,
  INFO: 165,
  APP_SWITCH: 187,
  ASSIST: 219,
  BRIGHTNESS_DOWN: 220,
  BRIGHTNESS_UP: 221,
  SLEEP: 223,
  WAKEUP: 224,
  SOFT_SLEEP: 276,
  CUT: 277,
  COPY: 278,
  PASTE: 279,
};

type PushServerStream = Parameters<typeof AdbScrcpyClient.pushServer>[1];
type AnyScrcpyV3Options = AdbScrcpyOptions<Pick<ScrcpyOptions1_15.Init, "tunnelForward">>;

export interface CaptureFramePngOptions {
  readonly timeoutMs?: number;
  readonly requireFresh?: boolean;
  readonly beforeDecode?: () => Promise<void>;
}

export interface FastUiSession {
  readonly serial: string;
  readonly isOpen: boolean;
  tap(x: number, y: number): Promise<void>;
  swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs?: number,
  ): Promise<void>;
  type(text: string): Promise<void>;
  key(key: string): Promise<void>;
  captureFramePng?(options?: CaptureFramePngOptions): Promise<Uint8Array>;
  invalidateDisplayCache?(): void;
  close(): Promise<void>;
}

export type ExecFileCallback = (
  error: ExecFileException | null,
  stdout: Buffer,
  stderr: Buffer,
) => void;

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithBufferEncoding,
  callback: ExecFileCallback,
) => ChildProcess;

export interface ScrcpyScreenSize {
  readonly width: number;
  readonly height: number;
}

export interface ScrcpyReaderLike<T> {
  read(): Promise<{ readonly done: boolean; readonly value?: T | undefined }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
}

export interface ScrcpyReadableLike<T> {
  getReader(): ScrcpyReaderLike<T>;
}

export interface ScrcpyVideoStreamLike {
  readonly metadata: {
    readonly codec: ScrcpyVideoCodecId;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
  };
  readonly stream: ScrcpyReadableLike<ScrcpyMediaStreamPacket>;
  readonly width: number;
  readonly height: number;
  readonly sizeChanged?: (
    listener: (size: { readonly width: number; readonly height: number }) => void,
  ) => unknown;
}

export interface TangoScrcpySessionInit {
  readonly serial: string;
  readonly controller: ScrcpyControlMessageWriter;
  readonly output?: ScrcpyReadableLike<string>;
  readonly exited: Promise<void>;
  readonly disconnected?: Promise<void>;
  readonly videoStream?: ScrcpyVideoStreamLike;
  readonly screenSize: ScrcpyScreenSize;
  readonly transport?: AdbTransport;
  readonly closeClient: () => Promise<void>;
  readonly closeAdb?: () => Promise<void>;
  readonly ffmpegPath?: string;
  readonly execFileImpl?: ExecFileLike;
  readonly spawnImpl?: SpawnLike;
  readonly persistentDecoder?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly defaultFrameTimeoutMs?: number;
  readonly defaultControlTimeoutMs?: number;
  readonly controlDisplayCacheTtlMs?: number;
  readonly now?: () => number;
  readonly retainIdleFrames?: boolean;
}

export interface TangoScrcpyConnectOptions {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly serverPath: string;
  readonly video: boolean;
  readonly retainIdleFrames?: boolean;
  readonly ffmpegPath?: string;
  readonly timeoutMs?: number;
  readonly controlTimeoutMs?: number;
  readonly execFileImpl?: ExecFileLike;
  readonly spawnImpl?: SpawnLike;
  readonly persistentDecoder?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ScrcpySessionFactoryOptions {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly serverPath: string;
  readonly ffmpegPath: string;
  readonly video: boolean;
  readonly retainIdleFrames: boolean;
  readonly timeoutMs?: number;
  readonly execFileImpl?: ExecFileLike;
  readonly spawnImpl?: SpawnLike;
  readonly persistentDecoder?: boolean;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type FastUiSessionFactory = (
  options: ScrcpySessionFactoryOptions,
) => Promise<FastUiSession>;

export interface SyncScrcpyServerOptions {
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly force?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly expectedSha256?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export interface SyncScrcpyServerResult {
  readonly path: string;
  readonly url: string;
  readonly version: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly alreadyUpToDate: boolean;
  readonly syncedAt: string;
}

export interface ScrcpySessionManagerOptions {
  readonly serverPath?: string;
  readonly ffmpegPath?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultTimeoutMs?: number;
  readonly sessionFactory?: FastUiSessionFactory;
  readonly execFileImpl?: ExecFileLike;
  readonly spawnImpl?: SpawnLike;
  readonly persistentDecoder?: boolean;
  readonly checkFfmpeg?: (ffmpegPath: string, timeoutMs: number) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface GetScrcpySessionOptions {
  readonly requireVideo?: boolean;
  readonly retainIdleFrames?: boolean;
  readonly forceNewSession?: boolean;
  readonly timeoutMs?: number;
}

export interface DecodeVideoToPngOptions {
  readonly ffmpegPath?: string;
  readonly codec?: ScrcpyVideoCodecId;
  readonly timeoutMs?: number;
  readonly forceKillGraceMs?: number;
  readonly maxBufferBytes?: number;
  readonly execFileImpl?: ExecFileLike;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithBufferEncoding,
  callback: ExecFileCallback,
): ChildProcess {
  return execFile(file, [...args], options, callback);
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, ms);
  });
}

function settleWithinTimeout(
  operation: () => Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolveDone) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolveDone(false);
      }
    }, Math.max(1, timeoutMs));
    timer.unref();

    const finish = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveDone(true);
      }
    };

    Promise.resolve()
      .then(() => operation())
      .then(finish, finish);
  });
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => PalmoError,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(onTimeout());
    }, Math.max(1, timeoutMs));
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function isUiDriver(value: string): value is UiDriver {
  return value === "auto" || value === "adb" || value === "scrcpy";
}

export function detectScrcpyServerVersion(serverPath: string): string {
  const name = basename(serverPath.trim());
  const match = SCRCPY_VERSION_IN_NAME_RE.exec(name);
  const detected = match?.[1];
  return detected !== undefined && detected.length > 0
    ? detected
    : DEFAULT_SCRCPY_SERVER_VERSION;
}

async function validateExplicitScrcpyServerPath(raw: string): Promise<string | null> {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }

  const resolvedPath = resolve(trimmed);
  try {
    const fileStats = await stat(resolvedPath);
    if (!fileStats.isFile() || fileStats.size <= 0) {
      return null;
    }
    return resolvedPath;
  } catch {
    return null;
  }
}

export async function resolveScrcpyServerPath(options: {
  readonly serverPath?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<string | null> {
  if (options.serverPath !== undefined) {
    return validateExplicitScrcpyServerPath(options.serverPath);
  }

  const env = options.env ?? process.env;
  const envOverride = env.PALMO_SCRCPY_SERVER_PATH;
  if (envOverride !== undefined && envOverride.trim().length > 0) {
    return validateExplicitScrcpyServerPath(envOverride);
  }

  let cachePath: string;
  try {
    cachePath =
      options.dataDir !== undefined
        ? resolveScrcpyServerCachePath(options.dataDir)
        : resolveScrcpyServerCachePath(env);
  } catch {
    return null;
  }

  try {
    const fileStats = await lstat(cachePath);
    if (fileStats.isSymbolicLink() || !fileStats.isFile() || fileStats.size <= 0) {
      return null;
    }
    return cachePath;
  } catch {
    return null;
  }
}

function validateHttpsUrl(rawUrl: string): string {
  const validated = validateSafeHttpUrl(rawUrl);
  const parsed = new URL(validated);
  if (parsed.protocol !== "https:") {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Only https:// URLs are permitted for scrcpy-server downloads: "${rawUrl}".`,
      retryable: false,
    });
  }
  return validated;
}

function normalizeExpectedSha256(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid expectedSha256 value: expected a 64-character hex SHA-256 digest.`,
      retryable: false,
    });
  }
  return normalized;
}

async function assertTargetPathRegularOrMissing(targetPath: string): Promise<{
  readonly exists: boolean;
  readonly size: number;
}> {
  try {
    const existingStats = await lstat(targetPath);
    if (existingStats.isSymbolicLink() || !existingStats.isFile()) {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to use or overwrite non-regular file at "${targetPath}". Remove it manually and retry.`,
        retryable: false,
      });
    }
    return { exists: true, size: existingStats.size };
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    if (getErrorCode(error) === "ENOENT") {
      return { exists: false, size: 0 };
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to inspect scrcpy-server target path "${targetPath}": ${detail}`,
      retryable: false,
    });
  }
}

async function hashExistingRegularFile(
  targetPath: string,
  maxBytes: number,
): Promise<{ readonly sha256: string; readonly sizeBytes: number } | null> {
  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: FileHandle | undefined;
  try {
    handle = await open(targetPath, fsConstants.O_RDONLY | noFollowFlag);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to read non-regular file at "${targetPath}".`,
        retryable: false,
      });
    }
    if (stats.size <= 0 || stats.size > maxBytes) {
      return null;
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(SERVER_UPLOAD_CHUNK_BYTES, stats.size));
    let totalBytes = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return null;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }

    if (totalBytes <= 0) {
      return null;
    }
    return {
      sha256: hash.digest("hex"),
      sizeBytes: totalBytes,
    };
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const code = getErrorCode(error);
    if (code === "ENOENT") {
      return null;
    }
    if (code === "ELOOP") {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to use or overwrite symbolic link at "${targetPath}". Remove it manually and retry.`,
        retryable: false,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to read existing scrcpy-server at "${targetPath}": ${detail}`,
      retryable: false,
    });
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  // Prevent late unhandled rejections if abort wins the race.
  promise.catch(() => undefined);

  if (signal.aborted) {
    const reason =
      signal.reason instanceof Error
        ? signal.reason
        : new Error("scrcpy-server download timed out");
    throw reason;
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new Error("scrcpy-server download timed out");
      reject(reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function cancelStreamBestEffort(
  cancelable: { cancel(reason?: unknown): Promise<void> } | null | undefined,
): void {
  if (cancelable === null || cancelable === undefined) {
    return;
  }
  try {
    void Promise.resolve(cancelable.cancel()).catch(() => undefined);
  } catch {
    // Ignore synchronous cancellation failures.
  }
}

async function readResponseBytesWithLimitAndSha256(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const contentLengthHeader = response.headers?.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      cancelStreamBestEffort(response.body);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `scrcpy-server payload (${declaredBytes} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        retryable: false,
      });
    }
  }

  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const hash = createHash("sha256");
    const slabs: Uint8Array[] = [];
    let currentSlab: Uint8Array | undefined;
    let currentSlabOffset = 0;
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await raceWithAbort(reader.read(), signal);
        if (done) {
          break;
        }
        if (value === undefined || value.byteLength === 0) {
          continue;
        }
        if (totalBytes + value.byteLength > maxBytes) {
          cancelStreamBestEffort(reader);
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `scrcpy-server payload exceeded maximum allowed size (${maxBytes} bytes).`,
            retryable: false,
          });
        }

        hash.update(value);
        let srcOffset = 0;
        while (srcOffset < value.byteLength) {
          if (currentSlab === undefined || currentSlabOffset === currentSlab.byteLength) {
            const remainingBudget = maxBytes - totalBytes;
            const slabSize = Math.min(SYNC_BUFFER_SLAB_BYTES, remainingBudget);
            currentSlab = new Uint8Array(slabSize);
            currentSlabOffset = 0;
            slabs.push(currentSlab);
          }
          const copyLen = Math.min(
            value.byteLength - srcOffset,
            currentSlab.byteLength - currentSlabOffset,
          );
          currentSlab.set(
            value.subarray(srcOffset, srcOffset + copyLen),
            currentSlabOffset,
          );
          currentSlabOffset += copyLen;
          srcOffset += copyLen;
          totalBytes += copyLen;
        }
      }

      if (totalBytes === 0) {
        throw new PalmoError({
          code: "SCRCPY_SYNC_FAILED",
          message: "Downloaded scrcpy-server payload is empty.",
          retryable: false,
        });
      }

      let bytes: Uint8Array;
      if (slabs.length === 1) {
        const single = slabs[0];
        if (single === undefined) {
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: "Downloaded scrcpy-server payload is empty.",
            retryable: false,
          });
        }
        bytes =
          currentSlabOffset === single.byteLength
            ? single
            : single.subarray(0, currentSlabOffset);
      } else {
        bytes = new Uint8Array(totalBytes);
        let dstOffset = 0;
        for (let i = 0; i < slabs.length; i += 1) {
          const slab = slabs[i];
          if (slab === undefined) {
            continue;
          }
          const validLen = i === slabs.length - 1 ? currentSlabOffset : slab.byteLength;
          bytes.set(slab.subarray(0, validLen), dstOffset);
          dstOffset += validLen;
        }
      }

      return {
        bytes,
        sha256: hash.digest("hex"),
      };
    } catch (error) {
      if (signal.aborted) {
        cancelStreamBestEffort(reader);
      }
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader is already canceling after abort/error.
      }
    }
  }

  const rawBuffer = await raceWithAbort(response.arrayBuffer(), signal);
  const bytes = new Uint8Array(rawBuffer);
  if (bytes.byteLength > maxBytes) {
    throw new PalmoError({
      code: "SCRCPY_SYNC_FAILED",
      message: `scrcpy-server payload exceeded maximum allowed size (${maxBytes} bytes).`,
      retryable: false,
    });
  }
  if (bytes.byteLength === 0) {
    throw new PalmoError({
      code: "SCRCPY_SYNC_FAILED",
      message: "Downloaded scrcpy-server payload is empty.",
      retryable: false,
    });
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

function hasDisallowedLocationChars(value: string): boolean {
  if (WHITESPACE_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function resolveHttpsRedirectTarget(currentUrl: string, rawLocation: string): string {
  const trimmed = rawLocation.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    hasDisallowedLocationChars(trimmed)
  ) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Disallowed or malformed redirect Location from "${currentUrl}".`,
      retryable: false,
    });
  }

  let resolvedHref: string;
  try {
    resolvedHref = new URL(trimmed, currentUrl).href;
  } catch {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Malformed redirect Location "${trimmed}" from "${currentUrl}".`,
      retryable: false,
    });
  }

  return validateHttpsUrl(resolvedHref);
}

export async function syncScrcpyServer(
  options: SyncScrcpyServerOptions = {},
): Promise<SyncScrcpyServerResult> {
  const targetUrl = validateHttpsUrl(options.url ?? SCRCPY_SERVER_URL);
  const expectedSha256 = normalizeExpectedSha256(
    options.expectedSha256 ?? SCRCPY_SERVER_SHA256,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCRCPY_SYNC_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_SCRCPY_SYNC_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid scrcpy sync timeoutMs: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }

  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid scrcpy sync maxBytes: ${String(maxBytes)}.`,
      retryable: false,
    });
  }

  const targetPath = resolveScrcpyServerCachePath(
    options.dataDir !== undefined ? options.dataDir : options.env,
  );

  const existingInfo = await assertTargetPathRegularOrMissing(targetPath);
  if (
    existingInfo.exists &&
    options.force !== true &&
    existingInfo.size > 0 &&
    existingInfo.size <= maxBytes
  ) {
    const hashed = await hashExistingRegularFile(targetPath, maxBytes);
    if (hashed !== null && hashed.sha256 === expectedSha256) {
      return {
        path: targetPath,
        url: targetUrl,
        version: SCRCPY_SERVER_VERSION,
        sha256: hashed.sha256,
        sizeBytes: hashed.sizeBytes,
        alreadyUpToDate: true,
        syncedAt: new Date().toISOString(),
      };
    }
  }

  const abortController = new AbortController();
  const timer = setTimeout(() => {
    abortController.abort(new Error("scrcpy-server download timed out"));
  }, timeoutMs);

  let downloaded: { readonly bytes: Uint8Array; readonly sha256: string };
  try {
    let currentUrl = targetUrl;
    let response: Response;

    for (let redirectCount = 0; ; redirectCount += 1) {
      try {
        response = await raceWithAbort(
          fetchImpl(currentUrl, {
            method: "GET",
            headers: {
              accept: "application/octet-stream",
            },
            redirect: "manual",
            signal: abortController.signal,
          }),
          abortController.signal,
        );
      } catch (error) {
        if (error instanceof PalmoError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new PalmoError({
          code: "SCRCPY_SYNC_FAILED",
          message: `Failed to download scrcpy-server from "${currentUrl}": ${detail}`,
          retryable: true,
        });
      }

      if (typeof response.url === "string" && response.url.length > 0) {
        try {
          validateHttpsUrl(response.url);
        } catch (error) {
          cancelStreamBestEffort(response.body);
          throw error;
        }
      }

      if (REDIRECT_STATUS_CODES.has(response.status)) {
        cancelStreamBestEffort(response.body);
        if (redirectCount >= MAX_SCRCPY_SYNC_REDIRECTS) {
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `Too many redirects while downloading scrcpy-server (limit: ${MAX_SCRCPY_SYNC_REDIRECTS}).`,
            retryable: false,
          });
        }
        const rawLocation = response.headers?.get("location");
        if (rawLocation === null || rawLocation === undefined || rawLocation.trim().length === 0) {
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `Redirect response (HTTP ${response.status}) from "${currentUrl}" is missing a Location header.`,
            retryable: false,
          });
        }
        currentUrl = resolveHttpsRedirectTarget(currentUrl, rawLocation);
        continue;
      }

      break;
    }

    if (!response.ok) {
      cancelStreamBestEffort(response.body);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `Failed to download scrcpy-server from "${currentUrl}" (HTTP ${response.status}).`,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    try {
      downloaded = await readResponseBytesWithLimitAndSha256(
        response,
        maxBytes,
        abortController.signal,
      );
    } catch (error) {
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `Failed while reading scrcpy-server response: ${detail}`,
        retryable: true,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  if (downloaded.sha256 !== expectedSha256) {
    throw new PalmoError({
      code: "SCRCPY_CHECKSUM_MISMATCH",
      message: `SHA-256 checksum mismatch for scrcpy-server: expected ${expectedSha256}, got ${downloaded.sha256}. File was not written.`,
      retryable: false,
    });
  }

  const binDir = dirname(targetPath);
  const tmpPath = join(
    binDir,
    `.${SCRCPY_SERVER_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  let renamed = false;
  try {
    await mkdir(binDir, { recursive: true });
    await assertTargetPathRegularOrMissing(targetPath);
    await writeFile(tmpPath, downloaded.bytes, { flag: "wx", mode: 0o644 });
    await rename(tmpPath, targetPath);
    renamed = true;
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to save scrcpy-server to "${targetPath}": ${detail}`,
      retryable: false,
    });
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  return {
    path: targetPath,
    url: targetUrl,
    version: SCRCPY_SERVER_VERSION,
    sha256: downloaded.sha256,
    sizeBytes: downloaded.bytes.byteLength,
    alreadyUpToDate: false,
    syncedAt: new Date().toISOString(),
  };
}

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

export function resolveAndroidKeyCode(key: string): number | null {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (NUMERIC_KEYCODE_RE.test(trimmed)) {
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 999 ? parsed : null;
  }

  const normalized = trimmed.startsWith("KEYCODE_")
    ? trimmed.slice("KEYCODE_".length)
    : trimmed;

  const mapped = ANDROID_KEYCODE_MAP[normalized];
  return mapped !== undefined ? mapped : null;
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
          return lastStart >= 0 && lastEnd > lastStart
            ? bytes.slice(lastStart, lastEnd)
            : null;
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
            if (getErrorCode(error) === "ENOENT") {
              fail(
                new PalmoError({
                  code: "FFMPEG_UNAVAILABLE",
                  message: `ffmpeg binary "${ffmpegPath}" was not found. Install ffmpeg or set PALMO_FFMPEG_PATH.`,
                  retryable: false,
                }),
              );
              return;
            }

            const stderrText = Buffer.isBuffer(stderr)
              ? stderr.toString("utf8").trim()
              : "";
            const detail =
              stderrText.length > 0
                ? stderrText.split("\n")[0]?.trim() ?? error.message
                : error.message;
            fail(
              new PalmoError({
                code: "SCRCPY_SESSION_ERROR",
                message: `ffmpeg frame decode failed: ${detail}`,
                retryable: true,
              }),
            );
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
        rejectPng(
          new PalmoError({
            code: "FFMPEG_UNAVAILABLE",
            message: `ffmpeg binary "${ffmpegPath}" was not found. Install ffmpeg or set PALMO_FFMPEG_PATH.`,
            retryable: false,
          }),
        );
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

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function createScrcpyOptionsForVersion(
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

function assertFullTangoAdbSession(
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

async function queryScreenSizeFromWm(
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

async function pushScrcpyServerFile(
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

interface FrameWaiter {
  readonly minKeyframeSeq: number;
  readonly resolve: () => void;
  readonly reject: (error: PalmoError) => void;
}

export class TangoScrcpySession implements FastUiSession {
  readonly serial: string;
  readonly captureFramePng?: (options?: CaptureFramePngOptions) => Promise<Uint8Array>;

  readonly #controller: ScrcpyControlMessageWriter;
  readonly #closeClient: () => Promise<void>;
  readonly #closeAdb?: () => Promise<void>;
  readonly #ffmpegPath: string;
  readonly #execFileImpl: ExecFileLike;
  readonly #spawnImpl?: SpawnLike;
  readonly #persistentDecoderEnabled: boolean;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #defaultFrameTimeoutMs: number;
  readonly #defaultControlTimeoutMs: number;
  readonly #retainIdleFrames: boolean;

  #open = true;
  readonly #controlTransport?: AdbTransport;
  readonly #naturalSize: ScrcpyScreenSize;
  readonly #controlDisplayCacheTtlMs: number;
  readonly #now: () => number;
  #controlDisplayCachedAtMs: number | null = null;
  #controlDisplayRefreshPromise: Promise<void> | null = null;
  #screenWidth: number;
  #screenHeight: number;
  #closePromise: Promise<void> | undefined;
  #outputReader: ScrcpyReaderLike<string> | undefined;
  #videoReader: ScrcpyReaderLike<ScrcpyMediaStreamPacket> | undefined;
  #videoCodec: ScrcpyVideoCodecId = ScrcpyVideoCodecId.H264;
  #latestConfig: Uint8Array | null = null;
  #configVersion = 0;
  #latestGopPackets: Uint8Array[] = [];
  #latestGopBytes = 0;
  #videoFrameVersion = 0;
  #lastDecodedVersion: number | null = null;
  #lastDecodedPng: Uint8Array | null = null;
  #persistentDecoder: PersistentH264Decoder | null = null;
  #persistentDecoderConfigVersion: number | null = null;
  #persistentDecoderSentGopCount = 0;
  #persistentDecoderFailed = false;
  #keyframeSeq = 0;
  #capturingFrame = false;
  #awaitingKeyframe = false;
  #frameWaiters = new Set<FrameWaiter>();
  readonly #outputTail: string[] = [];

  static fromClient(init: TangoScrcpySessionInit): TangoScrcpySession {
    return new TangoScrcpySession(init);
  }

  static async connect(
    options: TangoScrcpyConnectOptions,
  ): Promise<TangoScrcpySession> {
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
        spawnImpl?: SpawnLike;
        persistentDecoder?: boolean;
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
      if (options.spawnImpl !== undefined) {
        init.spawnImpl = options.spawnImpl;
      }
      if (options.persistentDecoder !== undefined) {
        init.persistentDecoder = options.persistentDecoder;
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

      return new TangoScrcpySession(init);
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

  private constructor(init: TangoScrcpySessionInit) {
    this.serial = init.serial;
    this.#controller = init.controller;
    this.#naturalSize = init.screenSize;
    if (!init.videoStream && init.transport) this.#controlTransport = init.transport;
    this.#closeClient = init.closeClient;
    if (init.closeAdb !== undefined) {
      this.#closeAdb = init.closeAdb;
    }
    this.#ffmpegPath = init.ffmpegPath ?? "ffmpeg";
    this.#execFileImpl = init.execFileImpl ?? defaultExecFile;
    if (init.spawnImpl !== undefined) {
      this.#spawnImpl = init.spawnImpl;
    }
    this.#persistentDecoderEnabled = init.persistentDecoder === true;
    this.#sleep = init.sleep ?? defaultSleep;
    this.#defaultFrameTimeoutMs =
      init.defaultFrameTimeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
    this.#defaultControlTimeoutMs =
      init.defaultControlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    const displayCacheTtlMs =
      init.controlDisplayCacheTtlMs ?? DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS;
    if (!Number.isFinite(displayCacheTtlMs) || displayCacheTtlMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid controlDisplayCacheTtlMs value: ${String(displayCacheTtlMs)}.`,
        retryable: false,
      });
    }
    this.#controlDisplayCacheTtlMs = displayCacheTtlMs;
    this.#now = init.now ?? Date.now;
    this.#retainIdleFrames = init.retainIdleFrames ?? false;
    this.#screenWidth = Math.min(65_535, Math.max(1, Math.round(init.screenSize.width)));
    this.#screenHeight = Math.min(65_535, Math.max(1, Math.round(init.screenSize.height)));

    const markClosed = (): void => {
      this.#markDisconnected();
    };

    void init.exited.then(markClosed, markClosed);
    if (init.disconnected !== undefined) {
      void init.disconnected.then(markClosed, markClosed);
    }

    if (init.output !== undefined) {
      this.#startOutputPump(init.output);
    }

    if (init.videoStream !== undefined) {
      this.#videoCodec = init.videoStream.metadata.codec;
      if (init.videoStream.width > 0 && init.videoStream.height > 0) {
        this.#updateScreenSize(init.videoStream.width, init.videoStream.height);
      }
      init.videoStream.sizeChanged?.(({ width, height }) => {
        this.#updateScreenSize(width, height);
      });
      this.#startVideoPump(init.videoStream.stream);
      this.captureFramePng = (options) => this.#captureFramePng(options);
    }
  }

  get isOpen(): boolean {
    return this.#open;
  }

  get outputTail(): readonly string[] {
    return this.#outputTail;
  }

  invalidateDisplayCache(): void {
    this.#controlDisplayCachedAtMs = null;
  }

  async tap(x: number, y: number): Promise<void> {
    this.#assertOpen();
    if (this.#controlTransport) {
      await this.#ensureControlDisplayFresh(this.#controlTransport, [{ x, y }]);
    }
    const { px, py, width, height } = this.#clampPoint(x, y);

    await this.#runControlOperation("tap", async () => {
      await this.#controller.injectTouch({
        action: AndroidMotionEventAction.Down,
        pointerId: ScrcpyPointerId.Finger,
        pointerX: px,
        pointerY: py,
        videoWidth: width,
        videoHeight: height,
        pressure: 1,
        actionButton: 0,
        buttons: 0,
      });
      await this.#controller.injectTouch({
        action: AndroidMotionEventAction.Up,
        pointerId: ScrcpyPointerId.Finger,
        pointerX: px,
        pointerY: py,
        videoWidth: width,
        videoHeight: height,
        pressure: 0,
        actionButton: 0,
        buttons: 0,
      });
    });
  }

  async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs = DEFAULT_SWIPE_DURATION_MS,
  ): Promise<void> {
    this.#assertOpen();
    if (this.#controlTransport) {
      await this.#ensureControlDisplayFresh(this.#controlTransport, [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ]);
    }
    const effectiveDuration = Math.max(1, Math.round(durationMs));
    const steps = Math.max(
      MIN_SWIPE_STEPS,
      Math.min(MAX_SWIPE_STEPS, Math.round(effectiveDuration / SWIPE_FRAME_INTERVAL_MS)),
    );
    const stepDelayMs = Math.max(1, Math.round(effectiveDuration / steps));
    const start = this.#clampPoint(x1, y1);
    const end = this.#clampPoint(x2, y2);

    const swipeTimeoutMs = Math.max(
      this.#defaultControlTimeoutMs,
      effectiveDuration + this.#defaultControlTimeoutMs,
    );

    await this.#runControlOperation(
      "swipe",
      async () => {
        await this.#controller.injectTouch({
          action: AndroidMotionEventAction.Down,
          pointerId: ScrcpyPointerId.Finger,
          pointerX: start.px,
          pointerY: start.py,
          videoWidth: start.width,
          videoHeight: start.height,
          pressure: 1,
          actionButton: 0,
          buttons: 0,
        });

        for (let step = 1; step <= steps; step += 1) {
          await this.#sleep(stepDelayMs);
          this.#assertOpen();
          const progress = step / steps;
          const curX = Math.round(start.px + (end.px - start.px) * progress);
          const curY = Math.round(start.py + (end.py - start.py) * progress);
          const cur = this.#clampPoint(curX, curY);

          await this.#controller.injectTouch({
            action: AndroidMotionEventAction.Move,
            pointerId: ScrcpyPointerId.Finger,
            pointerX: cur.px,
            pointerY: cur.py,
            videoWidth: cur.width,
            videoHeight: cur.height,
            pressure: 1,
            actionButton: 0,
            buttons: 0,
          });
        }

        const finalPt = this.#clampPoint(x2, y2);
        await this.#controller.injectTouch({
          action: AndroidMotionEventAction.Up,
          pointerId: ScrcpyPointerId.Finger,
          pointerX: finalPt.px,
          pointerY: finalPt.py,
          videoWidth: finalPt.width,
          videoHeight: finalPt.height,
          pressure: 0,
          actionButton: 0,
          buttons: 0,
        });
      },
      { timeoutMs: swipeTimeoutMs },
    );
  }

  async type(text: string): Promise<void> {
    this.#assertOpen();
    if (text.length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Action "type" requires non-empty text.',
        retryable: false,
      });
    }

    await this.#runControlOperation(
      "type",
      async () => {
        await this.#controller.injectText(text);
      },
      { redactErrorDetail: true },
    );
  }

  async key(key: string): Promise<void> {
    this.#assertOpen();
    const keyCode = resolveAndroidKeyCode(key);
    if (keyCode === null) {
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `Unsupported Android keycode "${key}" for scrcpy binary injection.`,
        retryable: false,
      });
    }

    await this.#runControlOperation("key", async () => {
      await this.#controller.injectKeyCode({
        action: AndroidKeyEventAction.Down,
        keyCode: keyCode as AndroidKeyCode,
        repeat: 0,
        metaState: AndroidKeyEventMeta.None,
      });
      await this.#controller.injectKeyCode({
        action: AndroidKeyEventAction.Up,
        keyCode: keyCode as AndroidKeyCode,
        repeat: 0,
        metaState: AndroidKeyEventMeta.None,
      });
    });
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }

    this.#closePromise = (async () => {
      this.#markDisconnected();
      this.#latestConfig = null;
      this.#latestGopPackets = [];
      this.#latestGopBytes = 0;

      const tasks: Promise<unknown>[] = [];
      if (this.#videoReader !== undefined) {
        const reader = this.#videoReader;
        this.#videoReader = undefined;
        tasks.push(settleWithinTimeout(() => reader.cancel(), CLOSE_TIMEOUT_MS));
      }
      if (this.#outputReader !== undefined) {
        const reader = this.#outputReader;
        this.#outputReader = undefined;
        tasks.push(settleWithinTimeout(() => reader.cancel(), CLOSE_TIMEOUT_MS));
      }
      tasks.push(settleWithinTimeout(() => this.#closeClient(), CLOSE_TIMEOUT_MS));
      if (this.#closeAdb !== undefined) {
        const closeAdb = this.#closeAdb;
        tasks.push(settleWithinTimeout(() => closeAdb(), CLOSE_TIMEOUT_MS));
      }

      await Promise.allSettled(tasks);
    })();

    return this.#closePromise;
  }

  #assertOpen(): void {
    if (!this.#open) {
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `scrcpy session for device "${this.serial}" is closed or disconnected.`,
        retryable: true,
      });
    }
  }

  async #ensureControlDisplayFresh(
    transport: AdbTransport,
    points?: readonly { readonly x: number; readonly y: number }[],
  ): Promise<void> {
    const hasOutOfBounds =
      points !== undefined &&
      points.some(
        (pt) =>
          pt.x < 0 ||
          pt.y < 0 ||
          pt.x > this.#screenWidth ||
          pt.y > this.#screenHeight,
      );

    if (
      !hasOutOfBounds &&
      this.#controlDisplayCacheTtlMs > 0 &&
      this.#controlDisplayCachedAtMs !== null
    ) {
      const elapsed = this.#now() - this.#controlDisplayCachedAtMs;
      if (elapsed >= 0 && elapsed < this.#controlDisplayCacheTtlMs) {
        return;
      }
    }

    if (hasOutOfBounds) {
      this.#controlDisplayCachedAtMs = null;
    }

    if (this.#controlDisplayRefreshPromise !== null) {
      await this.#controlDisplayRefreshPromise;
      this.#assertOpen();
      return;
    }

    const refresh = this.#refreshControlDisplay(transport);
    this.#controlDisplayRefreshPromise = refresh;
    try {
      await refresh;
    } finally {
      if (this.#controlDisplayRefreshPromise === refresh) {
        this.#controlDisplayRefreshPromise = null;
      }
    }
  }

  async #refreshControlDisplay(transport: AdbTransport): Promise<void> {
    let res;
    try {
      res = await transport.shell(this.serial, ["dumpsys", "window", "displays"], {
        timeoutMs: this.#defaultControlTimeoutMs,
      });
    } catch (error) {
      this.#controlDisplayCachedAtMs = null;
      throw error;
    }
    this.#assertOpen();
    if (res.truncated || (res.exitCode !== null && res.exitCode !== 0)) {
      this.#controlDisplayCachedAtMs = null;
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: "Failed to read current display dimensions via dumpsys window displays.",
        retryable: true,
      });
    }
    const sections = res.stdout.split(/^[ \t]*Display:/m);
    const primary = sections.length === 1 ? res.stdout :
      sections.slice(1).find(section => /^\s*mDisplayId=0\b/.test(section)) ?? "";
    const current = /\bcur=(\d+)x(\d+)\b/.exec(primary);
    if (current && Number(current[1]) > 0 && Number(current[2]) > 0) {
      this.#updateScreenSize(Number(current[1]), Number(current[2]));
      this.#controlDisplayCachedAtMs = this.#now();
      return;
    }
    const rotation = /\b(?:mCurrentRotation|curRotation|displayRotation|mRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/.exec(primary);
    if (!rotation) {
      this.#controlDisplayCachedAtMs = null;
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: "Unable to determine size or rotation of display 0.",
        retryable: true,
      });
    }
    // Always rotate the original wm size, never the previous gesture's dimensions.
    const swap = [1, 3, 90, 270].includes(Number(rotation[1]));
    const { width, height } = this.#naturalSize;
    this.#updateScreenSize(swap ? height : width, swap ? width : height);
    this.#controlDisplayCachedAtMs = this.#now();
  }

  #updateScreenSize(width: number, height: number): void {
    if (width > 0 && height > 0) {
      this.#screenWidth = Math.min(65_535, Math.max(1, Math.round(width)));
      this.#screenHeight = Math.min(65_535, Math.max(1, Math.round(height)));
    }
  }

  #clampPoint(
    x: number,
    y: number,
  ): {
    readonly px: number;
    readonly py: number;
    readonly width: number;
    readonly height: number;
  } {
    const width = this.#screenWidth;
    const height = this.#screenHeight;
    const px = Math.min(width, Math.max(0, Math.round(x)));
    const py = Math.min(height, Math.max(0, Math.round(y)));
    return { px, py, width, height };
  }

  async #runControlOperation(
    opName: string,
    fn: () => Promise<void>,
    options?: { readonly timeoutMs?: number; readonly redactErrorDetail?: boolean },
  ): Promise<void> {
    const timeoutMs = options?.timeoutMs ?? this.#defaultControlTimeoutMs;
    const redactErrorDetail = options?.redactErrorDetail === true;
    const operationPromise = Promise.resolve().then(fn);
    void operationPromise.catch(() => undefined);

    try {
      await withTimeout(operationPromise, timeoutMs, () => {
        return new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `scrcpy ${opName} timed out after ${timeoutMs}ms on device "${this.serial}".`,
          retryable: true,
        });
      });
    } catch (error) {
      this.#controlDisplayCachedAtMs = null;
      this.#markDisconnected();
      void this.close().catch(() => undefined);
      if (redactErrorDetail) {
        const isTimeout =
          error instanceof PalmoError && error.message.includes("timed out");
        throw new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: isTimeout
            ? `scrcpy ${opName} timed out after ${timeoutMs}ms on device "${this.serial}".`
            : `scrcpy ${opName} failed on device "${this.serial}" (input text redacted).`,
          retryable: true,
        });
      }
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `scrcpy ${opName} failed on device "${this.serial}": ${detail}`,
        retryable: true,
      });
    }
  }

  #markDisconnected(): void {
    this.#controlDisplayCachedAtMs = null;
    this.#lastDecodedVersion = null;
    this.#lastDecodedPng = null;
    this.#closePersistentDecoder();
    if (!this.#open) {
      return;
    }
    this.#open = false;
    const err = new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `scrcpy session disconnected on device "${this.serial}".`,
      retryable: true,
    });
    for (const waiter of this.#frameWaiters) {
      waiter.reject(err);
    }
    this.#frameWaiters.clear();
  }

  #startOutputPump(stream: ScrcpyReadableLike<string>): void {
    const reader = stream.getReader();
    this.#outputReader = reader;

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value !== undefined && value.trim().length > 0) {
            this.#outputTail.push(value.trim());
            if (this.#outputTail.length > MAX_OUTPUT_TAIL_LINES) {
              this.#outputTail.shift();
            }
          }
        }
      } catch {
        // Output stream closed/aborted during shutdown.
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already released.
        }
      }
    })();
  }

  #startVideoPump(stream: ScrcpyReadableLike<ScrcpyMediaStreamPacket>): void {
    const reader = stream.getReader();
    this.#videoReader = reader;

    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          if (value === undefined) {
            continue;
          }

          if (value.type === "configuration") {
            this.#latestConfig = value.data.slice();
            this.#configVersion += 1;
            this.#persistentDecoderSentGopCount = 0;
            this.#videoFrameVersion += 1;
            this.#notifyFrameWaiters();
            continue;
          }

          const isKeyframe = value.keyframe !== false;
          if (!this.#retainIdleFrames && !this.#capturingFrame) {
            if (isKeyframe || this.#keyframeSeq === 0) {
              this.#keyframeSeq += 1;
            }
            continue;
          }

          if (this.#awaitingKeyframe && !isKeyframe) {
            continue;
          }

          if (isKeyframe || this.#latestGopPackets.length === 0) {
            this.#latestGopPackets = [value.data.slice()];
            this.#latestGopBytes = value.data.byteLength;
            this.#persistentDecoderSentGopCount = 0;
            this.#videoFrameVersion += 1;
            this.#keyframeSeq += 1;
            this.#awaitingKeyframe = false;
          } else if (
            this.#latestGopPackets.length < MAX_GOP_PACKETS &&
            this.#latestGopBytes + value.data.byteLength <= MAX_GOP_BYTES
          ) {
            this.#latestGopPackets.push(value.data.slice());
            this.#latestGopBytes += value.data.byteLength;
            this.#videoFrameVersion += 1;
          }

          this.#notifyFrameWaiters();
        }
      } catch {
        // Video stream errored/closed.
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore if already released.
        }
        this.#markDisconnected();
      }
    })();
  }

  #hasDecodableFrame(): boolean {
    if (this.#latestGopPackets.length === 0) {
      return false;
    }
    if (this.#videoCodec === ScrcpyVideoCodecId.AV1) {
      return true;
    }
    return this.#latestConfig !== null;
  }

  #notifyFrameWaiters(): void {
    if (!this.#hasDecodableFrame()) {
      return;
    }
    for (const waiter of [...this.#frameWaiters]) {
      if (this.#keyframeSeq >= waiter.minKeyframeSeq) {
        this.#frameWaiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  #waitForFrame(minKeyframeSeq: number, timeoutMs: number): Promise<void> {
    if (this.#hasDecodableFrame() && this.#keyframeSeq >= minKeyframeSeq) {
      return Promise.resolve();
    }
    if (!this.#open) {
      return Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `scrcpy session for device "${this.serial}" is closed.`,
          retryable: true,
        }),
      );
    }

    return new Promise<void>((resolveWait, rejectWait) => {
      let settled = false;
      const waiter: FrameWaiter = {
        minKeyframeSeq,
        resolve: () => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolveWait();
        },
        reject: (err) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          rejectWait(err);
        },
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.#frameWaiters.delete(waiter);
        rejectWait(
          new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `Timed out waiting for a scrcpy video frame on device "${this.serial}" after ${timeoutMs}ms.`,
            retryable: true,
          }),
        );
      }, Math.max(1, timeoutMs));

      this.#frameWaiters.add(waiter);
    });
  }

  #closePersistentDecoder(): void {
    const decoder = this.#persistentDecoder;
    this.#persistentDecoder = null;
    this.#persistentDecoderConfigVersion = null;
    this.#persistentDecoderSentGopCount = 0;
    if (decoder !== null) {
      void decoder.close().catch(() => undefined);
    }
  }

  #clearFrameBuffer(): void {
    this.#latestGopPackets = [];
    this.#latestGopBytes = 0;
    this.#lastDecodedVersion = null;
    this.#lastDecodedPng = null;
    this.#closePersistentDecoder();
  }

  async #resetVideoWithTimeout(timeoutMs: number): Promise<void> {
    const budget = Math.min(this.#defaultControlTimeoutMs, Math.max(1, timeoutMs));
    await this.#runControlOperation(
      "resetVideo",
      async () => {
        await this.#controller.resetVideo();
      },
      { timeoutMs: budget },
    );
  }

  async #captureFramePng(options?: CaptureFramePngOptions): Promise<Uint8Array> {
    this.#assertOpen();
    const timeoutMs = options?.timeoutMs ?? this.#defaultFrameTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid captureFramePng timeoutMs value: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    const requireFresh = options?.requireFresh === true || !this.#retainIdleFrames;
    const deadline = Date.now() + timeoutMs;
    let bitstream: Uint8Array;
    let capturedVersion = this.#videoFrameVersion;

    try {
      if (requireFresh) {
        // Discard any pre-authorization frame data. If packets were already seen on this
        // session, send resetVideo() BEFORE arming frame capture so stale in-flight
        // keyframes arriving while resetVideo() is pending are discarded.
        this.#capturingFrame = false;
        this.#awaitingKeyframe = false;
        this.#clearFrameBuffer();

        if (this.#keyframeSeq > 0) {
          await this.#resetVideoWithTimeout(Math.max(1, deadline - Date.now()));
          this.#clearFrameBuffer();
        }

        const targetKeyframeSeq = this.#keyframeSeq + 1;
        this.#capturingFrame = true;
        this.#awaitingKeyframe = true;
        await this.#waitForFrame(targetKeyframeSeq, Math.max(1, deadline - Date.now()));
      } else {
        this.#capturingFrame = true;
        if (
          this.#retainIdleFrames &&
          options?.beforeDecode === undefined &&
          this.#hasDecodableFrame() &&
          this.#lastDecodedPng !== null &&
          this.#lastDecodedVersion === this.#videoFrameVersion
        ) {
          this.#assertOpen();
          return this.#lastDecodedPng.slice();
        }
        if (!this.#hasDecodableFrame()) {
          this.#awaitingKeyframe = true;
          await this.#waitForFrame(1, Math.max(1, deadline - Date.now()));
        } else if (this.#latestGopPackets.length > RESET_VIDEO_GOP_THRESHOLD) {
          // Keep ffmpeg decoding fast by requesting a fresh IDR keyframe when a long GOP accumulated.
          await this.#resetVideoWithTimeout(
            Math.min(RESET_VIDEO_WAIT_MS, Math.max(1, deadline - Date.now())),
          );
          const nextKeyframeSeq = this.#keyframeSeq + 1;
          const resetBudget = Math.min(RESET_VIDEO_WAIT_MS, Math.max(1, deadline - Date.now()));
          await this.#waitForFrame(nextKeyframeSeq, resetBudget).catch(() => undefined);
        }
      }

      this.#assertOpen();
      capturedVersion = this.#videoFrameVersion;
      const chunks: Uint8Array[] = [];
      if (this.#latestConfig !== null) {
        chunks.push(this.#latestConfig);
      }
      for (const packet of this.#latestGopPackets) {
        chunks.push(packet);
      }
      bitstream = concatUint8Arrays(chunks);
    } finally {
      this.#capturingFrame = false;
      this.#awaitingKeyframe = false;
      if (requireFresh || !this.#retainIdleFrames) {
        this.#clearFrameBuffer();
      }
    }

    // Run post-flight privacy guard BEFORE spawning ffmpeg or decoding any pixel data.
    if (options?.beforeDecode !== undefined) {
      await options.beforeDecode();
    }

    let png: Uint8Array | undefined;
    // Persistent H.264 decoder is strictly opt-in and restricted to open mode (never strict).
    const canUsePersistent =
      !requireFresh &&
      this.#retainIdleFrames &&
      options?.beforeDecode === undefined &&
      this.#persistentDecoderEnabled &&
      !this.#persistentDecoderFailed &&
      this.#videoCodec === ScrcpyVideoCodecId.H264 &&
      (this.#spawnImpl !== undefined || this.#execFileImpl === defaultExecFile);

    if (canUsePersistent) {
      try {
        const configChanged =
          this.#persistentDecoder !== null &&
          this.#persistentDecoderConfigVersion !== null &&
          this.#persistentDecoderConfigVersion !== this.#configVersion;
        if (
          this.#persistentDecoder === null ||
          !this.#persistentDecoder.isAlive ||
          configChanged
        ) {
          this.#closePersistentDecoder();
          const decoderOpts: {
            ffmpegPath: string;
            codec: ScrcpyVideoCodecId;
            frameTimeoutMs: number;
            spawnImpl?: SpawnLike;
          } = {
            ffmpegPath: this.#ffmpegPath,
            codec: this.#videoCodec,
            frameTimeoutMs: this.#defaultFrameTimeoutMs,
          };
          if (this.#spawnImpl !== undefined) {
            decoderOpts.spawnImpl = this.#spawnImpl;
          }
          this.#persistentDecoder = new PersistentH264Decoder(decoderOpts);
        }

        const needsConfigAndFullGop =
          !this.#persistentDecoder.hasSentConfig ||
          this.#persistentDecoderConfigVersion !== this.#configVersion ||
          this.#persistentDecoderSentGopCount === 0 ||
          this.#persistentDecoderSentGopCount > this.#latestGopPackets.length;

        const packetsToSend = needsConfigAndFullGop
          ? this.#latestGopPackets
          : this.#latestGopPackets.slice(this.#persistentDecoderSentGopCount);
        const sentCount = this.#latestGopPackets.length;
        const sentConfigVersion = this.#configVersion;
        const sentKeyframeSeq = this.#keyframeSeq;
        const remainingBeforeDecode = Math.max(1, deadline - Date.now());
        // Cap persistent attempt budget so the one-shot fallback always keeps
        // meaningful time (never 1 ms left) if the open pipe stalls.
        const persistentBudgetMs = Math.max(
          1,
          Math.min(
            PERSISTENT_DECODER_MAX_ATTEMPT_MS,
            Math.floor(remainingBeforeDecode * 0.4),
          ),
        );
        const decodeOpts: {
          timeoutMs: number;
          config?: Uint8Array | null;
          expectedFrames: number;
        } = {
          timeoutMs: persistentBudgetMs,
          expectedFrames: Math.max(
            1,
            packetsToSend.filter((packet) => packet.byteLength > 0).length,
          ),
        };
        if (needsConfigAndFullGop) {
          decodeOpts.config = this.#latestConfig;
        }
        png = await this.#persistentDecoder.decode(packetsToSend, decodeOpts);
        const configUnchanged = this.#configVersion === sentConfigVersion;
        const keyframeUnchanged = this.#keyframeSeq === sentKeyframeSeq;
        if (
          this.#persistentDecoder !== null &&
          configUnchanged &&
          keyframeUnchanged &&
          this.#latestGopPackets.length >= sentCount
        ) {
          this.#persistentDecoderConfigVersion = sentConfigVersion;
          this.#persistentDecoderSentGopCount = sentCount;
        } else if (!configUnchanged) {
          // Resolution/SPS/PPS changed mid-decode; force a fresh decoder on next frame.
          this.#closePersistentDecoder();
        }
      } catch (error) {
        this.#closePersistentDecoder();
        if (error instanceof PalmoError && error.code === "FFMPEG_UNAVAILABLE") {
          throw error;
        }
        // Disable persistent decoder for this session and fall back cleanly to one-shot ffmpeg.
        this.#persistentDecoderFailed = true;
        png = undefined;
      }
    }

    if (png === undefined) {
      const decodeBudget = Math.max(1, deadline - Date.now());
      png = await decodeVideoBufferToPngWithFfmpeg(bitstream, {
        ffmpegPath: this.#ffmpegPath,
        codec: this.#videoCodec,
        timeoutMs: decodeBudget,
        execFileImpl: this.#execFileImpl,
      });
    }
    if (
      !requireFresh &&
      this.#retainIdleFrames &&
      this.#open &&
      this.#videoFrameVersion === capturedVersion
    ) {
      this.#lastDecodedVersion = capturedVersion;
      this.#lastDecodedPng = png.slice();
    }
    return png;
  }
}

export class ScrcpySessionManager {
  readonly #explicitServerPath?: string;
  readonly #explicitFfmpegPath?: string;
  readonly #dataDir?: string;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #defaultTimeoutMs: number;
  readonly #sessionFactory?: FastUiSessionFactory;
  readonly #execFileImpl?: ExecFileLike;
  readonly #spawnImpl?: SpawnLike;
  readonly #persistentDecoder?: boolean;
  readonly #checkFfmpegImpl?: (ffmpegPath: string, timeoutMs: number) => Promise<boolean>;
  readonly #sleep?: (ms: number) => Promise<void>;

  readonly #sessions = new Map<string, FastUiSession>();
  readonly #pendingBySerial = new Map<string, Promise<FastUiSession>>();
  readonly #ffmpegAvailabilityCache = new Map<string, Promise<boolean>>();
  #closed = false;

  constructor(options: ScrcpySessionManagerOptions = {}) {
    if (options.serverPath !== undefined) {
      this.#explicitServerPath = options.serverPath;
    }
    if (options.ffmpegPath !== undefined) {
      this.#explicitFfmpegPath = options.ffmpegPath;
    }
    if (options.dataDir !== undefined) {
      this.#dataDir = options.dataDir;
    }
    if (options.env !== undefined) {
      this.#env = options.env;
    }
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_SCRCPY_TIMEOUT_MS;
    if (options.sessionFactory !== undefined) {
      this.#sessionFactory = options.sessionFactory;
    }
    if (options.execFileImpl !== undefined) {
      this.#execFileImpl = options.execFileImpl;
    }
    if (options.spawnImpl !== undefined) {
      this.#spawnImpl = options.spawnImpl;
    }
    if (options.persistentDecoder !== undefined) {
      this.#persistentDecoder = resolvePersistentDecoderEnabled(
        undefined,
        options.persistentDecoder,
      );
    }
    if (options.checkFfmpeg !== undefined) {
      this.#checkFfmpegImpl = options.checkFfmpeg;
    }
    if (options.sleep !== undefined) {
      this.#sleep = options.sleep;
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  getActiveSession(serial: string): FastUiSession | undefined {
    const existing = this.#sessions.get(serial);
    return existing !== undefined && existing.isOpen ? existing : undefined;
  }

  hasActiveSession(serial: string): boolean {
    return this.getActiveSession(serial) !== undefined;
  }

  hasActiveVideoSession(serial: string): boolean {
    const existing = this.#sessions.get(serial);
    return (
      existing !== undefined &&
      existing.isOpen &&
      typeof existing.captureFramePng === "function"
    );
  }

  async isAvailable(transport?: AdbTransport): Promise<boolean> {
    if (this.#closed) {
      return false;
    }

    if (this.#sessionFactory !== undefined) {
      if (this.#explicitServerPath !== undefined) {
        const resolved = await resolveScrcpyServerPath({
          serverPath: this.#explicitServerPath,
          ...(this.#env !== undefined ? { env: this.#env } : {}),
        });
        return resolved !== null;
      }
      return true;
    }

    if (transport !== undefined && typeof transport.openAdbSession !== "function") {
      return false;
    }

    const serverPath = await this.#resolveServerPath();
    return serverPath !== null;
  }

  async isVideoAvailable(transport?: AdbTransport): Promise<boolean> {
    if (!(await this.isAvailable(transport))) {
      return false;
    }

    if (this.#sessionFactory !== undefined && this.#checkFfmpegImpl === undefined) {
      return true;
    }

    const ffmpegPath = this.#resolveFfmpegPath();
    return this.#isFfmpegAvailable(ffmpegPath);
  }

  /** Optional launch optimization. Normal callers still get errors from getSession. */
  async warmUp(
    serial: string,
    options?: { readonly transport: AdbTransport; readonly timeoutMs?: number },
  ): Promise<boolean> {
    try {
      if (!options || !(await this.isAvailable(options.transport))) return false;
      await this.getSession(options.transport, serial, {
        requireVideo: false,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      return this.hasActiveSession(serial);
    } catch {
      return false;
    }
  }

  async getSession(
    transport: AdbTransport,
    serial: string,
    options: GetScrcpySessionOptions = {},
  ): Promise<FastUiSession> {
    const requireVideo = options.requireVideo === true;
    const retainIdleFrames = options.retainIdleFrames === true;
    const forceNewSession = options.forceNewSession === true;

    while (true) {
      if (this.#closed) {
        throw new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: "Scrcpy session manager has been closed.",
          retryable: false,
        });
      }

      const inFlight = this.#pendingBySerial.get(serial);
      if (inFlight !== undefined) {
        await inFlight.catch(() => undefined);
        continue;
      }

      const existing = this.#sessions.get(serial);
      if (
        !forceNewSession &&
        existing !== undefined &&
        existing.isOpen &&
        (!requireVideo || typeof existing.captureFramePng === "function")
      ) {
        return existing;
      }

      // Register transition synchronously BEFORE awaiting existing.close() or session creation
      // so concurrent callers for the same serial cannot open duplicate sessions.
      const transition = (async (): Promise<FastUiSession> => {
        if (existing !== undefined) {
          if (this.#sessions.get(serial) === existing) {
            this.#sessions.delete(serial);
          }
          await existing.close().catch(() => undefined);
        }

        const session = await this.#createSession(transport, serial, {
          requireVideo,
          retainIdleFrames,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        });
        if (this.#closed) {
          await session.close().catch(() => undefined);
          throw new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: "Scrcpy session manager was closed while starting session.",
            retryable: false,
          });
        }
        this.#sessions.set(serial, session);
        return session;
      })();

      this.#pendingBySerial.set(serial, transition);
      try {
        return await transition;
      } finally {
        if (this.#pendingBySerial.get(serial) === transition) {
          this.#pendingBySerial.delete(serial);
        }
      }
    }
  }

  async invalidateSession(
    serial: string,
    expectedSession?: FastUiSession,
  ): Promise<void> {
    const current = this.#sessions.get(serial);
    if (current === undefined) {
      if (expectedSession !== undefined) {
        await expectedSession.close().catch(() => undefined);
      }
      return;
    }

    if (expectedSession !== undefined && current !== expectedSession) {
      await expectedSession.close().catch(() => undefined);
      return;
    }

    this.#sessions.delete(serial);
    await current.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    this.#closed = true;

    const pending = [...this.#pendingBySerial.values()];
    const active = [...this.#sessions.values()];
    this.#sessions.clear();

    await Promise.allSettled(active.map((session) => session.close()));

    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending);
      const lateSessions: FastUiSession[] = [];
      for (const item of settled) {
        if (item.status === "fulfilled") {
          lateSessions.push(item.value);
        }
      }
      if (lateSessions.length > 0) {
        await Promise.allSettled(lateSessions.map((session) => session.close()));
      }
    }

    const remaining = [...this.#sessions.values()];
    this.#sessions.clear();
    if (remaining.length > 0) {
      await Promise.allSettled(remaining.map((session) => session.close()));
    }
  }

  async #resolveServerPath(): Promise<string | null> {
    const opts: { serverPath?: string; dataDir?: string; env?: NodeJS.ProcessEnv } = {};
    if (this.#explicitServerPath !== undefined) {
      opts.serverPath = this.#explicitServerPath;
    }
    if (this.#dataDir !== undefined) {
      opts.dataDir = this.#dataDir;
    }
    if (this.#env !== undefined) {
      opts.env = this.#env;
    }
    return resolveScrcpyServerPath(opts);
  }

  #resolveFfmpegPath(): string {
    const opts: { ffmpegPath?: string; env?: NodeJS.ProcessEnv } = {};
    if (this.#explicitFfmpegPath !== undefined) {
      opts.ffmpegPath = this.#explicitFfmpegPath;
    }
    if (this.#env !== undefined) {
      opts.env = this.#env;
    }
    return resolveFfmpegPath(opts);
  }

  #isFfmpegAvailable(ffmpegPath: string): Promise<boolean> {
    const cached = this.#ffmpegAvailabilityCache.get(ffmpegPath);
    if (cached !== undefined) {
      return cached;
    }

    const probe =
      this.#checkFfmpegImpl !== undefined
        ? this.#checkFfmpegImpl(ffmpegPath, FFMPEG_PROBE_TIMEOUT_MS).catch(() => false)
        : checkFfmpegAvailable(
            ffmpegPath,
            FFMPEG_PROBE_TIMEOUT_MS,
            this.#execFileImpl,
          );

    this.#ffmpegAvailabilityCache.set(ffmpegPath, probe);
    return probe;
  }

  async #createSession(
    transport: AdbTransport,
    serial: string,
    options: {
      readonly requireVideo: boolean;
      readonly retainIdleFrames: boolean;
      readonly timeoutMs?: number;
    },
  ): Promise<FastUiSession> {
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    const ffmpegPath = this.#resolveFfmpegPath();

    let serverPath: string | null;
    if (
      this.#sessionFactory !== undefined &&
      this.#explicitServerPath === undefined &&
      this.#dataDir === undefined &&
      this.#env === undefined
    ) {
      serverPath = "<mock-scrcpy-server>";
    } else {
      serverPath = await this.#resolveServerPath();
      if (serverPath === null) {
        if (this.#sessionFactory !== undefined && this.#explicitServerPath === undefined) {
          serverPath = "<mock-scrcpy-server>";
        } else {
          throw new PalmoError({
            code: "SCRCPY_UNAVAILABLE",
            message:
              'scrcpy-server binary is not configured or not found. Run "palmo scrcpy sync" or set PALMO_SCRCPY_SERVER_PATH to a valid local scrcpy-server v3.x file.',
            retryable: false,
          });
        }
      }
    }

    if (options.requireVideo) {
      const shouldCheckFfmpeg =
        this.#sessionFactory === undefined || this.#checkFfmpegImpl !== undefined;
      if (shouldCheckFfmpeg && !(await this.#isFfmpegAvailable(ffmpegPath))) {
        throw new PalmoError({
          code: "FFMPEG_UNAVAILABLE",
          message: `ffmpeg binary "${ffmpegPath}" is unavailable. Install ffmpeg or set PALMO_FFMPEG_PATH to capture scrcpy video frames.`,
          retryable: false,
        });
      }
    }

    const persistentDecoder =
      this.#persistentDecoder !== undefined
        ? this.#persistentDecoder
        : resolvePersistentDecoderEnabled(this.#env);

    if (this.#sessionFactory !== undefined) {
      const factoryOpts: {
        transport: AdbTransport;
        serial: string;
        serverPath: string;
        ffmpegPath: string;
        video: boolean;
        retainIdleFrames: boolean;
        timeoutMs: number;
        execFileImpl?: ExecFileLike;
        spawnImpl?: SpawnLike;
        persistentDecoder: boolean;
        sleep?: (ms: number) => Promise<void>;
      } = {
        transport,
        serial,
        serverPath,
        ffmpegPath,
        video: options.requireVideo,
        retainIdleFrames: options.retainIdleFrames,
        timeoutMs,
        persistentDecoder,
      };
      if (this.#execFileImpl !== undefined) {
        factoryOpts.execFileImpl = this.#execFileImpl;
      }
      if (this.#spawnImpl !== undefined) {
        factoryOpts.spawnImpl = this.#spawnImpl;
      }
      if (this.#sleep !== undefined) {
        factoryOpts.sleep = this.#sleep;
      }
      return this.#sessionFactory(factoryOpts);
    }

    const connectOpts: {
      transport: AdbTransport;
      serial: string;
      serverPath: string;
      video: boolean;
      retainIdleFrames: boolean;
      ffmpegPath: string;
      timeoutMs: number;
      execFileImpl?: ExecFileLike;
      spawnImpl?: SpawnLike;
      persistentDecoder: boolean;
      sleep?: (ms: number) => Promise<void>;
    } = {
      transport,
      serial,
      serverPath,
      video: options.requireVideo,
      retainIdleFrames: options.retainIdleFrames,
      ffmpegPath,
      timeoutMs,
      persistentDecoder,
    };
    if (this.#execFileImpl !== undefined) {
      connectOpts.execFileImpl = this.#execFileImpl;
    }
    if (this.#spawnImpl !== undefined) {
      connectOpts.spawnImpl = this.#spawnImpl;
    }
    if (this.#sleep !== undefined) {
      connectOpts.sleep = this.#sleep;
    }

    return TangoScrcpySession.connect(connectOpts);
  }
}
