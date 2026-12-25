import {
  spawn,
  type ChildProcess,
  type SpawnOptionsWithoutStdio,
} from "node:child_process";

import { ScrcpyVideoCodecId } from "@yume-chan/scrcpy";

import { PalmoError } from "../types.js";

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const PERSISTENT_DECODER_MAX_ATTEMPT_MS = 1_500;
const DEFAULT_FRAME_TIMEOUT_MS = 5_000;
const DEFAULT_FORCE_KILL_GRACE_MS = 250;
const DEFAULT_MAX_BUFFER_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_MAX_PENDING_FRAMES = 8;

/**
 * Resolve whether the persistent `ffmpeg` H.264 pipe decoder is enabled.
 * Defaults to `false` (opt-in only via `PALMO_PERSISTENT_DECODER=on` or
 * explicit option) because raw H.264 pipes in real `ffmpeg` can buffer
 * packets before emitting PNG frames.
 */
export function resolvePersistentDecoderEnabled(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: boolean,
): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const raw = env.PALMO_PERSISTENT_DECODER;
  if (raw === undefined || raw.trim().length === 0) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "on" || normalized === "true" || normalized === "1") {
    return true;
  }
  if (normalized === "off" || normalized === "false" || normalized === "0") {
    return false;
  }
  throw new PalmoError({
    code: "INVALID_ARGUMENTS",
    message: `Invalid PALMO_PERSISTENT_DECODER value "${raw}". Expected "on" or "off".`,
    retryable: false,
  });
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
) => ChildProcess;

export interface PersistentH264DecoderOptions {
  readonly ffmpegPath?: string;
  readonly codec?: ScrcpyVideoCodecId;
  readonly frameTimeoutMs?: number;
  readonly forceKillGraceMs?: number;
  readonly maxBufferBytes?: number;
  readonly maxStderrBytes?: number;
  readonly maxPendingFrames?: number;
  readonly spawnImpl?: SpawnLike;
}

interface FrameWaiter {
  remainingFrames: number;
  latestFrame: Uint8Array | null;
  readonly resolve: (png: Uint8Array) => void;
  readonly reject: (error: PalmoError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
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

function findPngMagic(buffer: Uint8Array, fromOffset = 0): number {
  const limit = buffer.byteLength - PNG_MAGIC.byteLength;
  for (let i = fromOffset; i <= limit; i += 1) {
    let matched = true;
    for (let j = 0; j < PNG_MAGIC.byteLength; j += 1) {
      if (buffer[i + j] !== PNG_MAGIC[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return i;
    }
  }
  return -1;
}

function trailingPngMagicPrefixLength(buffer: Uint8Array): number {
  const maxCheck = Math.min(PNG_MAGIC.byteLength - 1, buffer.byteLength);
  for (let len = maxCheck; len >= 1; len -= 1) {
    let matched = true;
    const start = buffer.byteLength - len;
    for (let i = 0; i < len; i += 1) {
      if (buffer[start + i] !== PNG_MAGIC[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return len;
    }
  }
  return 0;
}

/**
 * Incremental binary PNG framer using exact chunk lengths and zero-length IEND
 * boundaries. Bounded by `maxBufferBytes` to prevent unbounded memory growth.
 */
export class PngStreamFramer {
  readonly #maxBufferBytes: number;
  #buffer = new Uint8Array(0);

  constructor(maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES) {
    if (!Number.isInteger(maxBufferBytes) || maxBufferBytes < 64) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid PNG framer maxBufferBytes: ${String(maxBufferBytes)}.`,
        retryable: false,
      });
    }
    this.#maxBufferBytes = maxBufferBytes;
  }

  get bufferedBytes(): number {
    return this.#buffer.byteLength;
  }

  reset(): void {
    this.#buffer = new Uint8Array(0);
  }

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength === 0) {
      return [];
    }

    const totalLen = this.#buffer.byteLength + chunk.byteLength;
    if (totalLen > this.#maxBufferBytes) {
      this.#buffer = new Uint8Array(0);
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `Persistent ffmpeg output buffer exceeded ${this.#maxBufferBytes} bytes.`,
        retryable: true,
      });
    }

    const merged = new Uint8Array(totalLen);
    merged.set(this.#buffer, 0);
    merged.set(chunk, this.#buffer.byteLength);
    this.#buffer = merged;

    const frames: Uint8Array[] = [];

    while (this.#buffer.byteLength > 0) {
      const magicIdx = findPngMagic(this.#buffer);
      if (magicIdx === -1) {
        const keepLen = trailingPngMagicPrefixLength(this.#buffer);
        this.#buffer =
          keepLen > 0
            ? this.#buffer.slice(this.#buffer.byteLength - keepLen)
            : new Uint8Array(0);
        break;
      }

      if (magicIdx > 0) {
        this.#buffer = this.#buffer.subarray(magicIdx);
      }

      if (this.#buffer.byteLength < PNG_MAGIC.byteLength + 12) {
        break;
      }

      const view = new DataView(
        this.#buffer.buffer,
        this.#buffer.byteOffset,
        this.#buffer.byteLength,
      );
      let pos = PNG_MAGIC.byteLength;
      let completeEnd = -1;

      while (pos + 12 <= this.#buffer.byteLength) {
        const chunkLength = view.getUint32(pos, false);
        if (chunkLength > this.#maxBufferBytes) {
          this.#buffer = new Uint8Array(0);
          throw new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `Persistent ffmpeg emitted malformed PNG chunk length (${chunkLength}).`,
            retryable: true,
          });
        }
        const nextPos = pos + 12 + chunkLength;
        if (nextPos <= pos || nextPos > this.#maxBufferBytes) {
          this.#buffer = new Uint8Array(0);
          throw new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: "Persistent ffmpeg emitted PNG chunk exceeding buffer limits.",
            retryable: true,
          });
        }
        if (nextPos > this.#buffer.byteLength) {
          // Wait for more bytes.
          break;
        }

        const isIend =
          this.#buffer[pos + 4] === 0x49 &&
          this.#buffer[pos + 5] === 0x45 &&
          this.#buffer[pos + 6] === 0x4e &&
          this.#buffer[pos + 7] === 0x44;

        if (isIend) {
          if (chunkLength !== 0) {
            this.#buffer = new Uint8Array(0);
            throw new PalmoError({
              code: "SCRCPY_SESSION_ERROR",
              message: "Persistent ffmpeg emitted malformed PNG IEND chunk.",
              retryable: true,
            });
          }
          completeEnd = nextPos;
          break;
        }

        pos = nextPos;
      }

      if (completeEnd === -1) {
        break;
      }

      frames.push(this.#buffer.slice(0, completeEnd));
      this.#buffer = this.#buffer.slice(completeEnd);
    }

    return frames;
  }
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithoutStdio,
): ChildProcess {
  return spawn(command, [...args], options);
}

function terminateChildCleanly(
  child: ChildProcess,
  forceKillGraceMs: number,
): void {
  let exited = child.exitCode !== null || child.signalCode !== null;
  let forceTimer: ReturnType<typeof setTimeout> | undefined;

  const markExited = (): void => {
    exited = true;
    if (forceTimer !== undefined) {
      clearTimeout(forceTimer);
      forceTimer = undefined;
    }
    child.off("exit", markExited);
    child.off("close", markExited);
  };

  child.once("exit", markExited);
  child.once("close", markExited);

  try {
    child.stdin?.destroy();
  } catch {
    // Best-effort cleanup.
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

  forceTimer = setTimeout(() => {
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
  forceTimer.unref();
}

function concatPackets(packets: readonly Uint8Array[]): Uint8Array {
  if (packets.length === 1 && packets[0] !== undefined) {
    return packets[0];
  }
  let total = 0;
  for (const packet of packets) {
    total += packet.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const packet of packets) {
    out.set(packet, offset);
    offset += packet.byteLength;
  }
  return out;
}

/**
 * Persistent `ffmpeg` H.264-to-PNG pipe decoder for **open** mode only.
 *
 * Keeps a single `ffmpeg` process warm across frames to eliminate per-frame
 * process spawns when the screen updates. Never use this class in `strict`
 * mode (strict captures must remain one-shot with `beforeDecode` gating and
 * buffer wiping in `finally`).
 */
export class PersistentH264Decoder {
  readonly #ffmpegPath: string;
  readonly #codec: ScrcpyVideoCodecId;
  readonly #frameTimeoutMs: number;
  readonly #forceKillGraceMs: number;
  readonly #maxBufferBytes: number;
  readonly #maxStderrBytes: number;
  readonly #maxPendingFrames: number;
  readonly #spawnImpl: SpawnLike;
  readonly #framer: PngStreamFramer;

  #child: ChildProcess | null = null;
  #waiters: FrameWaiter[] = [];
  #stderrChunks: Buffer[] = [];
  #stderrBytes = 0;
  #configSent = false;
  #closed = false;
  #failed = false;

  constructor(options: PersistentH264DecoderOptions = {}) {
    this.#ffmpegPath = options.ffmpegPath ?? "ffmpeg";
    this.#codec = options.codec ?? ScrcpyVideoCodecId.H264;
    this.#frameTimeoutMs = options.frameTimeoutMs ?? DEFAULT_FRAME_TIMEOUT_MS;
    this.#forceKillGraceMs = options.forceKillGraceMs ?? DEFAULT_FORCE_KILL_GRACE_MS;
    this.#maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    this.#maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
    this.#maxPendingFrames = options.maxPendingFrames ?? DEFAULT_MAX_PENDING_FRAMES;
    this.#spawnImpl = options.spawnImpl ?? defaultSpawn;

    if (!Number.isFinite(this.#frameTimeoutMs) || this.#frameTimeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid persistent decoder frameTimeoutMs: ${String(this.#frameTimeoutMs)}.`,
        retryable: false,
      });
    }
    if (!Number.isInteger(this.#maxPendingFrames) || this.#maxPendingFrames < 1) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid persistent decoder maxPendingFrames: ${String(this.#maxPendingFrames)}.`,
        retryable: false,
      });
    }

    this.#framer = new PngStreamFramer(this.#maxBufferBytes);
  }

  get isAlive(): boolean {
    return (
      !this.#closed &&
      !this.#failed &&
      this.#child !== null &&
      this.#child.exitCode === null &&
      this.#child.signalCode === null
    );
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get hasSentConfig(): boolean {
    return this.#configSent;
  }

  /**
   * Decode one or more H.264 video packets (plus optional SPS/PPS `config`)
   * and resolve with the **last** PNG frame emitted for the batch so callers
   * never receive stale intermediate frames or leak buffered PNGs into later
   * calls.
   */
  decode(
    input: Uint8Array | readonly Uint8Array[],
    options: {
      readonly timeoutMs?: number;
      readonly config?: Uint8Array | null;
      readonly expectedFrames?: number;
    } = {},
  ): Promise<Uint8Array> {
    if (this.#closed || this.#failed) {
      return Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: "Persistent H.264 decoder is closed or unavailable.",
          retryable: true,
        }),
      );
    }

    const timeoutMs = options.timeoutMs ?? this.#frameTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid persistent decoder timeoutMs: ${String(timeoutMs)}.`,
          retryable: false,
        }),
      );
    }

    if (this.#waiters.length >= this.#maxPendingFrames) {
      return Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Persistent H.264 decoder exceeded max pending frame waiters (${this.#maxPendingFrames}).`,
          retryable: true,
        }),
      );
    }

    const parts: Uint8Array[] = [];
    const hasConfig =
      options.config !== undefined && options.config !== null && options.config.byteLength > 0;
    if (hasConfig) {
      parts.push(options.config!);
    }
    let videoPacketCount = 0;
    if (input instanceof Uint8Array) {
      if (input.byteLength > 0) {
        parts.push(input);
        videoPacketCount = 1;
      }
    } else {
      for (const packet of input) {
        if (packet.byteLength > 0) {
          parts.push(packet);
          videoPacketCount += 1;
        }
      }
    }

    const expectedFrames =
      options.expectedFrames !== undefined
        ? options.expectedFrames
        : Math.max(1, videoPacketCount);
    if (!Number.isInteger(expectedFrames) || expectedFrames < 1) {
      return Promise.reject(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid persistent decoder expectedFrames: ${String(expectedFrames)}.`,
          retryable: false,
        }),
      );
    }

    if (parts.length === 0) {
      return Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: "Cannot decode an empty H.264 packet batch.",
          retryable: true,
        }),
      );
    }

    const payload = concatPackets(parts);
    if (payload.byteLength > this.#maxBufferBytes) {
      return Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `H.264 packet batch (${payload.byteLength} bytes) exceeds buffer limit (${this.#maxBufferBytes} bytes).`,
          retryable: true,
        }),
      );
    }

    let child: ChildProcess;
    try {
      child = this.#ensureProcess();
    } catch (error) {
      return Promise.reject(error);
    }
    if (hasConfig) {
      this.#configSent = true;
    }

    const stdin = child.stdin;
    if (stdin === null || stdin.destroyed || !stdin.writable) {
      const err = new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: "Persistent ffmpeg stdin pipe is not writable.",
        retryable: true,
      });
      this.#fail(err);
      return Promise.reject(err);
    }

    if (stdin.writableLength + payload.byteLength > this.#maxBufferBytes) {
      const err = new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `Persistent ffmpeg stdin backlog exceeded ${this.#maxBufferBytes} bytes.`,
        retryable: true,
      });
      this.#fail(err);
      return Promise.reject(err);
    }

    return new Promise<Uint8Array>((resolvePng, rejectPng) => {
      const timer = setTimeout(() => {
        const timeoutErr = new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Persistent ffmpeg frame decode timed out after ${timeoutMs}ms.`,
          retryable: true,
        });
        this.#fail(timeoutErr);
      }, Math.max(1, timeoutMs));
      timer.unref();

      const waiter: FrameWaiter = {
        remainingFrames: expectedFrames,
        latestFrame: null,
        resolve: (png) => {
          clearTimeout(timer);
          resolvePng(png);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPng(err);
        },
        timer,
      };
      this.#waiters.push(waiter);

      try {
        stdin.write(
          Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
          (writeErr) => {
            if (writeErr !== undefined && writeErr !== null && !this.#closed && !this.#failed) {
              this.#fail(
                new PalmoError({
                  code: "SCRCPY_SESSION_ERROR",
                  message: `Persistent ffmpeg stdin write failed: ${writeErr.message}`,
                  retryable: true,
                }),
              );
            }
          },
        );
      } catch (writeErr) {
        const detail = writeErr instanceof Error ? writeErr.message : String(writeErr);
        this.#fail(
          new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `Persistent ffmpeg stdin write failed: ${detail}`,
            retryable: true,
          }),
        );
      }
    });
  }

  close(): Promise<void> {
    if (this.#closed) {
      return Promise.resolve();
    }
    this.#closed = true;

    const closeErr = new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: "Persistent H.264 decoder was closed.",
      retryable: true,
    });
    this.#rejectAllWaiters(closeErr);
    this.#framer.reset();
    this.#stderrChunks = [];
    this.#stderrBytes = 0;

    const child = this.#child;
    this.#child = null;
    if (child !== null) {
      terminateChildCleanly(child, this.#forceKillGraceMs);
    }

    return Promise.resolve();
  }

  #ensureProcess(): ChildProcess {
    if (this.#child !== null) {
      return this.#child;
    }

    const inputFormat = codecToFfmpegInputFormat(this.#codec);
    const args = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-fflags",
      "nobuffer",
      "-flags",
      "low_delay",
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

    let child: ChildProcess;
    try {
      child = this.#spawnImpl(this.#ffmpegPath, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (error) {
      this.#failed = true;
      if (getErrorCode(error) === "ENOENT") {
        throw new PalmoError({
          code: "FFMPEG_UNAVAILABLE",
          message: `ffmpeg binary "${this.#ffmpegPath}" was not found. Install ffmpeg or set PALMO_FFMPEG_PATH.`,
          retryable: false,
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `Failed to start persistent ffmpeg decoder: ${detail}`,
        retryable: true,
      });
    }

    this.#child = child;
    this.#configSent = false;

    child.stdin?.on("error", (err) => {
      if (!this.#closed && !this.#failed) {
        this.#fail(
          new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `Persistent ffmpeg stdin error: ${err.message}`,
            retryable: true,
          }),
        );
      }
    });

    child.stdout?.on("data", (chunk: Buffer | Uint8Array) => {
      if (this.#closed || this.#failed) {
        return;
      }
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let frames: Uint8Array[];
      try {
        frames = this.#framer.push(bytes);
      } catch (error) {
        const err =
          error instanceof PalmoError
            ? error
            : new PalmoError({
                code: "SCRCPY_SESSION_ERROR",
                message: `Persistent ffmpeg PNG framing error: ${error instanceof Error ? error.message : String(error)}`,
                retryable: true,
              });
        this.#fail(err);
        return;
      }

      if (frames.length === 0) {
        return;
      }

      for (const frame of frames) {
        const waiter = this.#waiters[0];
        if (waiter === undefined) {
          break;
        }
        waiter.latestFrame = frame;
        waiter.remainingFrames -= 1;
        if (waiter.remainingFrames <= 0) {
          this.#waiters.shift();
          waiter.resolve(waiter.latestFrame);
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | Uint8Array) => {
      if (this.#closed || this.#failed) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (this.#stderrBytes + buf.byteLength > this.#maxStderrBytes) {
        // Keep a bounded tail for error diagnostics.
        const keep = Math.max(0, this.#maxStderrBytes - buf.byteLength);
        if (keep === 0) {
          this.#stderrChunks = [buf.subarray(buf.byteLength - this.#maxStderrBytes)];
          this.#stderrBytes = this.#maxStderrBytes;
          return;
        }
        const combined = Buffer.concat([...this.#stderrChunks, buf]);
        this.#stderrChunks = [combined.subarray(combined.byteLength - this.#maxStderrBytes)];
        this.#stderrBytes = this.#maxStderrBytes;
        return;
      }
      this.#stderrChunks.push(buf);
      this.#stderrBytes += buf.byteLength;
    });

    child.once("error", (err) => {
      if (this.#closed || this.#failed) {
        return;
      }
      if (getErrorCode(err) === "ENOENT") {
        this.#fail(
          new PalmoError({
            code: "FFMPEG_UNAVAILABLE",
            message: `ffmpeg binary "${this.#ffmpegPath}" was not found. Install ffmpeg or set PALMO_FFMPEG_PATH.`,
            retryable: false,
          }),
        );
        return;
      }
      this.#fail(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Persistent ffmpeg process error: ${err.message}`,
          retryable: true,
        }),
      );
    });

    child.once("exit", (code, signal) => {
      if (this.#closed || this.#failed) {
        return;
      }
      const detail = this.#firstStderrLine() ?? `exit code ${String(code)} (signal ${String(signal)})`;
      this.#fail(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `Persistent ffmpeg exited unexpectedly: ${detail}`,
          retryable: true,
        }),
      );
    });

    return child;
  }

  #firstStderrLine(): string | null {
    if (this.#stderrChunks.length === 0) {
      return null;
    }
    const text = Buffer.concat(this.#stderrChunks).toString("utf8").trim();
    if (text.length === 0) {
      return null;
    }
    return text.split(/\r?\n/)[0]?.trim() ?? null;
  }

  #rejectAllWaiters(error: PalmoError): void {
    const pending = this.#waiters;
    this.#waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  #fail(error: PalmoError): void {
    if (this.#failed) {
      return;
    }
    this.#failed = true;
    this.#rejectAllWaiters(error);
    this.#framer.reset();
    const child = this.#child;
    this.#child = null;
    if (child !== null) {
      terminateChildCleanly(child, this.#forceKillGraceMs);
    }
  }
}
