import { ScrcpyVideoCodecId, type ScrcpyMediaStreamPacket } from "@yume-chan/scrcpy";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_FFMPEG_TIMEOUT_MS,
  type CaptureFramePngOptions,
  type ExecFileLike,
  type ScrcpyReaderLike,
  type ScrcpyReadableLike,
  type ScrcpyVideoStreamLike,
  type TangoScrcpySessionInit,
} from "./types.js";
import { CLOSE_TIMEOUT_MS, defaultExecFile, settleWithinTimeout } from "./runtime.js";
import { decodeVideoBufferToPngWithFfmpeg } from "./ffmpeg.js";
import type { ControlDisplay } from "./display.js";

const MAX_GOP_PACKETS = 120;
const MAX_GOP_BYTES = 8 * 1024 * 1024;
const RESET_VIDEO_GOP_THRESHOLD = 60;
const RESET_VIDEO_WAIT_MS = 300;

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

interface FrameWaiter {
  readonly minKeyframeSeq: number;
  readonly resolve: () => void;
  readonly reject: (error: PalmoError) => void;
}

export class SessionVideo {
  readonly #ffmpegPath: string;
  readonly #execFileImpl: ExecFileLike;
  readonly #defaultFrameTimeoutMs: number;
  readonly #retainIdleFrames: boolean;
  #videoReader: ScrcpyReaderLike<ScrcpyMediaStreamPacket> | undefined;
  #videoCodec: ScrcpyVideoCodecId = ScrcpyVideoCodecId.H264;
  #latestConfig: Uint8Array | null = null;
  #latestGopPackets: Uint8Array[] = [];
  #latestGopBytes = 0;
  #videoFrameVersion = 0;
  #lastDecodedVersion: number | null = null;
  #lastDecodedPng: Uint8Array | null = null;
  #keyframeSeq = 0;
  #capturingFrame = false;
  #awaitingKeyframe = false;
  #frameWaiters = new Set<FrameWaiter>();
  readonly #assertOpen: () => void;
  readonly #isOpen: () => boolean;
  readonly #markDisconnected: () => void;
  readonly #resetVideoWithTimeout: (timeoutMs: number) => Promise<void>;
  readonly serial: string;

  constructor(init: TangoScrcpySessionInit, session: {
    assertOpen: () => void;
    isOpen: () => boolean;
    markDisconnected: () => void;
    resetVideo: (timeoutMs: number) => Promise<void>;
  }) {
    this.serial = init.serial;
    this.#assertOpen = session.assertOpen;
    this.#isOpen = session.isOpen;
    this.#markDisconnected = session.markDisconnected;
    this.#resetVideoWithTimeout = session.resetVideo;
    this.#ffmpegPath = init.ffmpegPath ?? "ffmpeg";
    this.#execFileImpl = init.execFileImpl ?? defaultExecFile;
    this.#defaultFrameTimeoutMs =
      init.defaultFrameTimeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
    this.#retainIdleFrames = init.retainIdleFrames ?? false;
  }

  start(video: ScrcpyVideoStreamLike, display: ControlDisplay): void {
    this.#videoCodec = video.metadata.codec;
    if (video.width > 0 && video.height > 0) {
      display.updateScreenSize(video.width, video.height);
    }
    video.sizeChanged?.(({ width, height }) => {
      display.updateScreenSize(width, height);
    });
    this.#startVideoPump(video.stream);
  }

  close(tasks: Promise<unknown>[]): void {
    this.#latestConfig = null;
    this.#latestGopPackets = [];
    this.#latestGopBytes = 0;
    if (this.#videoReader !== undefined) {
      const reader = this.#videoReader;
      this.#videoReader = undefined;
      tasks.push(settleWithinTimeout(() => reader.cancel(), CLOSE_TIMEOUT_MS));
    }
  }

  invalidateDecodedFrame(): void {
    this.#lastDecodedVersion = null;
    this.#lastDecodedPng = null;
  }

  rejectWaiters(err: PalmoError): void {
    for (const waiter of this.#frameWaiters) {
      waiter.reject(err);
    }
    this.#frameWaiters.clear();
  }

  #acceptPacket(value: ScrcpyMediaStreamPacket): void {
    if (value.type === "configuration") {
      this.#latestConfig = value.data.slice();
      this.#videoFrameVersion += 1;
      this.#notifyFrameWaiters();
      return;
    }

    const isKeyframe = value.keyframe !== false;
    if (!this.#retainIdleFrames && !this.#capturingFrame) {
      if (isKeyframe || this.#keyframeSeq === 0) {
        this.#keyframeSeq += 1;
      }
      return;
    }

    if (this.#awaitingKeyframe && !isKeyframe) {
      return;
    }

    if (isKeyframe || this.#latestGopPackets.length === 0) {
      this.#latestGopPackets = [value.data.slice()];
      this.#latestGopBytes = value.data.byteLength;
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
          this.#acceptPacket(value);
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
    if (!this.#isOpen()) {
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

  #clearFrameBuffer(): void {
    this.#latestGopPackets = [];
    this.#latestGopBytes = 0;
    this.#lastDecodedVersion = null;
    this.#lastDecodedPng = null;
  }

  async captureFramePng(options?: CaptureFramePngOptions): Promise<Uint8Array> {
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

    const decodeBudget = Math.max(1, deadline - Date.now());
    const png = await decodeVideoBufferToPngWithFfmpeg(bitstream, {
      ffmpegPath: this.#ffmpegPath,
      codec: this.#videoCodec,
      timeoutMs: decodeBudget,
      execFileImpl: this.#execFileImpl,
    });
    if (
      !requireFresh &&
      this.#retainIdleFrames &&
      this.#isOpen() &&
      this.#videoFrameVersion === capturedVersion
    ) {
      this.#lastDecodedVersion = capturedVersion;
      this.#lastDecodedPng = png.slice();
    }
    return png;
  }
}
