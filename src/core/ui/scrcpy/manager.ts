import type { AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_SCRCPY_TIMEOUT_MS,
  type FastUiSession,
  type ExecFileLike,
  type FastUiSessionFactory,
  type ScrcpySessionManagerOptions,
  type GetScrcpySessionOptions,
} from "./types.js";
import { resolveScrcpyServerPath } from "./server-files.js";
import {
  FFMPEG_PROBE_TIMEOUT_MS,
  resolveFfmpegPath,
  checkFfmpegAvailable,
} from "./ffmpeg.js";
import { TangoScrcpySession } from "./session.js";

export class ScrcpySessionManager {
  readonly #explicitServerPath?: string;
  readonly #explicitFfmpegPath?: string;
  readonly #dataDir?: string;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #defaultTimeoutMs: number;
  readonly #sessionFactory?: FastUiSessionFactory;
  readonly #execFileImpl?: ExecFileLike;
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
        sleep?: (ms: number) => Promise<void>;
      } = {
        transport,
        serial,
        serverPath,
        ffmpegPath,
        video: options.requireVideo,
        retainIdleFrames: options.retainIdleFrames,
        timeoutMs,
      };
      if (this.#execFileImpl !== undefined) {
        factoryOpts.execFileImpl = this.#execFileImpl;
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
      sleep?: (ms: number) => Promise<void>;
    } = {
      transport,
      serial,
      serverPath,
      video: options.requireVideo,
      retainIdleFrames: options.retainIdleFrames,
      ffmpegPath,
      timeoutMs,
    };
    if (this.#execFileImpl !== undefined) {
      connectOpts.execFileImpl = this.#execFileImpl;
    }
    if (this.#sleep !== undefined) {
      connectOpts.sleep = this.#sleep;
    }

    return TangoScrcpySession.connect(connectOpts);
  }
}
