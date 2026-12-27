import {
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
  AndroidMotionEventAction,
  ScrcpyPointerId,
  type AndroidKeyCode,
  type ScrcpyControlMessageWriter,
} from "@yume-chan/scrcpy";
import type { AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_CONTROL_TIMEOUT_MS,
  DEFAULT_SWIPE_DURATION_MS,
  type CaptureFramePngOptions,
  type ControlDisplayHint,
  type FastUiSession,
  type ScrcpyReaderLike,
  type ScrcpyReadableLike,
  type TangoScrcpySessionInit,
  type TangoScrcpyConnectOptions,
} from "./types.js";
import { resolveAndroidKeyCode } from "./keycodes.js";
import {
  CLOSE_TIMEOUT_MS,
  defaultSleep,
  settleWithinTimeout,
  withTimeout,
} from "./runtime.js";
import { connectScrcpy } from "./connect.js";
import { ControlDisplay } from "./display.js";
import { SessionVideo } from "./video.js";

const MAX_OUTPUT_TAIL_LINES = 20;
const MAX_SWIPE_STEPS = 30;
const MIN_SWIPE_STEPS = 2;
const SWIPE_FRAME_INTERVAL_MS = 16;

export class TangoScrcpySession implements FastUiSession {
  readonly serial: string;
  readonly captureFramePng?: (options?: CaptureFramePngOptions) => Promise<Uint8Array>;

  readonly #controller: ScrcpyControlMessageWriter;
  readonly #closeClient: () => Promise<void>;
  readonly #closeAdb?: () => Promise<void>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #defaultControlTimeoutMs: number;

  #open = true;
  readonly #controlTransport?: AdbTransport;
  readonly #display: ControlDisplay;
  readonly #video: SessionVideo;
  #closePromise: Promise<void> | undefined;
  #outputReader: ScrcpyReaderLike<string> | undefined;
  readonly #outputTail: string[] = [];

  static fromClient(init: TangoScrcpySessionInit): TangoScrcpySession {
    return new TangoScrcpySession(init);
  }

  static connect(
    options: TangoScrcpyConnectOptions,
  ): Promise<TangoScrcpySession> {
    return connectScrcpy(options, (init) => new TangoScrcpySession(init));
  }

  private constructor(init: TangoScrcpySessionInit) {
    this.serial = init.serial;
    this.#controller = init.controller;
    if (!init.videoStream && init.transport) this.#controlTransport = init.transport;
    this.#closeClient = init.closeClient;
    if (init.closeAdb !== undefined) {
      this.#closeAdb = init.closeAdb;
    }
    this.#sleep = init.sleep ?? defaultSleep;
    this.#defaultControlTimeoutMs =
      init.defaultControlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.#display = new ControlDisplay(init, this.#defaultControlTimeoutMs, () => this.#assertOpen());
    this.#video = new SessionVideo(init, {
      assertOpen: () => this.#assertOpen(),
      isOpen: () => this.#open,
      markDisconnected: () => this.#markDisconnected(),
      resetVideo: (timeoutMs) => this.#resetVideoWithTimeout(timeoutMs),
    });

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
      this.#video.start(init.videoStream, this.#display);
      this.captureFramePng = (options) => this.#video.captureFramePng(options);
    }
  }

  get isOpen(): boolean {
    return this.#open;
  }

  get outputTail(): readonly string[] {
    return this.#outputTail;
  }

  invalidateDisplayCache(): void {
    this.#display.invalidateDisplayCache();
  }

  async tap(x: number, y: number, displayHint?: ControlDisplayHint): Promise<void> {
    this.#assertOpen();
    if (this.#controlTransport) {
      await this.#display.ensureFresh(
        this.#controlTransport,
        [{ x, y }],
        displayHint,
      );
    }
    const { px, py, width, height } = this.#display.clampPoint(x, y);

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
    displayHint?: ControlDisplayHint,
  ): Promise<void> {
    this.#assertOpen();
    if (this.#controlTransport) {
      await this.#display.ensureFresh(
        this.#controlTransport,
        [
          { x: x1, y: y1 },
          { x: x2, y: y2 },
        ],
        displayHint,
      );
    }
    const effectiveDuration = Math.max(1, Math.round(durationMs));
    const steps = Math.max(
      MIN_SWIPE_STEPS,
      Math.min(MAX_SWIPE_STEPS, Math.round(effectiveDuration / SWIPE_FRAME_INTERVAL_MS)),
    );
    const stepDelayMs = Math.max(1, Math.round(effectiveDuration / steps));
    const start = this.#display.clampPoint(x1, y1);
    const end = this.#display.clampPoint(x2, y2);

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
          const cur = this.#display.clampPoint(curX, curY);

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

        const finalPt = this.#display.clampPoint(x2, y2);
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

      const tasks: Promise<unknown>[] = [];
      this.#video.close(tasks);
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
      this.#display.invalidateDisplayCache();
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
    this.#display.invalidateDisplayCache();
    this.#video.invalidateDecodedFrame();
    if (!this.#open) {
      return;
    }
    this.#open = false;
    const err = new PalmoError({
      code: "SCRCPY_SESSION_ERROR",
      message: `scrcpy session disconnected on device "${this.serial}".`,
      retryable: true,
    });
    this.#video.rejectWaiters(err);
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
}
