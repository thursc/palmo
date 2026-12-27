import type {
  ChildProcess,
  ExecFileException,
  ExecFileOptionsWithBufferEncoding,
} from "node:child_process";
import type {
  ScrcpyVideoCodecId,
  ScrcpyControlMessageWriter,
  ScrcpyMediaStreamPacket,
} from "@yume-chan/scrcpy";
import type { AdbTransport } from "../../adb/transport.js";
import { SCRCPY_SERVER_VERSION } from "../../paths.js";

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

export interface CaptureFramePngOptions {
  readonly timeoutMs?: number;
  readonly requireFresh?: boolean;
  readonly beforeDecode?: () => Promise<void>;
}

export interface ControlDisplayHint {
  readonly width?: number;
  readonly height?: number;
  readonly rotation?: number;
}

export interface FastUiSession {
  readonly serial: string;
  readonly isOpen: boolean;
  tap(x: number, y: number, displayHint?: ControlDisplayHint): Promise<void>;
  swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs?: number,
    displayHint?: ControlDisplayHint,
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

export function isUiDriver(value: string): value is UiDriver {
  return value === "auto" || value === "adb" || value === "scrcpy";
}
