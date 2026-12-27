import { setTimeout as sleep } from "node:timers/promises";
import type { AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import { buildUiDaemonCommand, startDaemonSession } from "./adb-session.js";
import { resolveUiDaemonDexPath, verifyUiDaemonDex } from "./dex-artifact.js";
import type { UiDaemonSession } from "./session.js";
import {
  DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS,
  DEFAULT_UI_DAEMON_PUSH_TIMEOUT_MS,
  DEFAULT_UI_DAEMON_TIMEOUT_MS,
  UI_DAEMON_REMOTE_PATH,
  type UiDaemonManagerOptions,
  type UiDaemonMode,
  type UiDaemonTreeResponse,
  type UiDaemonWaitSettleResponse,
} from "./types.js";

export function resolveUiDaemonMode(
  env: NodeJS.ProcessEnv = process.env,
  explicitMode?: UiDaemonMode,
): UiDaemonMode {
  if (explicitMode !== undefined) {
    if (explicitMode === "auto" || explicitMode === "on" || explicitMode === "off") {
      return explicitMode;
    }
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UI daemon mode "${String(explicitMode)}". Expected "auto", "on", or "off".`,
      retryable: false,
    });
  }

  const raw = env.PALMO_UI_DAEMON;
  if (raw === undefined || raw.trim().length === 0) {
    return "auto";
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === "auto" || normalized === "on" || normalized === "off") {
    return normalized;
  }

  throw new PalmoError({
    code: "INVALID_ARGUMENTS",
    message: `Invalid PALMO_UI_DAEMON value "${raw}". Expected "auto", "on", or "off".`,
    retryable: false,
  });
}

function isEmptyStartupTree(tree: UiDaemonTreeResponse): boolean {
  if (tree.totalNodes > 1 || tree.nodes.length > 1 || tree.interactiveNodes || tree.textNodes) {
    return false;
  }
  const root = tree.nodes[0];
  if (!root) return true;
  const [left, top, right, bottom] = root.bounds;
  return !root.text && !root.contentDesc && !root.errorText && !root.paneTitle && !root.heading && !root.resourceId &&
    tree.interactiveNodes === 0 && tree.textNodes === 0 && (left === right || top === bottom);
}

export class UiDaemonManager {
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #firstTreePending = new WeakSet<UiDaemonSession>();
  readonly #explicitMode?: UiDaemonMode;
  readonly #explicitDexPath?: string;
  readonly #explicitExpectedSha256?: string;
  readonly #dataDir?: string;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #defaultTimeoutMs: number;
  readonly #pushTimeoutMs: number;
  readonly #idleTimeoutMs: number;
  readonly #sessionFactory: UiDaemonManagerOptions["sessionFactory"];
  readonly #pushDex: UiDaemonManagerOptions["pushDex"];

  readonly #sessions = new Map<string, UiDaemonSession>();
  readonly #pendingBySerial = new Map<string, Promise<UiDaemonSession>>();
  readonly #pushedShaBySerial = new Map<string, string>();
  readonly #idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: UiDaemonManagerOptions = {}) {
    this.#sleep = options.sleep ?? sleep;
    if (options.mode !== undefined) {
      this.#explicitMode = resolveUiDaemonMode(undefined, options.mode);
    }
    if (options.dexPath !== undefined) {
      this.#explicitDexPath = options.dexPath;
    }
    if (options.expectedSha256 !== undefined) {
      this.#explicitExpectedSha256 = options.expectedSha256;
    }
    if (options.dataDir !== undefined) {
      this.#dataDir = options.dataDir;
    }
    if (options.env !== undefined) {
      this.#env = options.env;
    }
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_UI_DAEMON_TIMEOUT_MS;
    this.#pushTimeoutMs = options.pushTimeoutMs ?? DEFAULT_UI_DAEMON_PUSH_TIMEOUT_MS;
    if (!Number.isFinite(this.#pushTimeoutMs) || this.#pushTimeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid UI daemon pushTimeoutMs: ${String(this.#pushTimeoutMs)}.`,
        retryable: false,
      });
    }
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid UI daemon idleTimeoutMs: ${String(idleTimeoutMs)}.`,
        retryable: false,
      });
    }
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#sessionFactory = options.sessionFactory;
    this.#pushDex = options.pushDex;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  hasActiveSession(serial: string): boolean {
    const existing = this.#sessions.get(serial);
    return existing !== undefined && existing.isOpen;
  }

  getMode(envOverride?: NodeJS.ProcessEnv): UiDaemonMode {
    if (this.#explicitMode !== undefined) {
      return this.#explicitMode;
    }
    return resolveUiDaemonMode(envOverride ?? this.#env);
  }

  async isAvailable(envOverride?: NodeJS.ProcessEnv): Promise<boolean> {
    if (this.#closed) {
      return false;
    }
    if (this.getMode(envOverride) === "off") {
      return false;
    }
    const dexPath = await this.#resolveDexPath(envOverride);
    return dexPath !== null;
  }

  /** Optional launch optimization. Normal callers still get errors from getSession. */
  async warmUp(
    serial: string,
    options?: {
      readonly transport: AdbTransport;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    },
  ): Promise<boolean> {
    try {
      if (!options || !(await this.isAvailable(options.env))) return false;
      await this.getSession(options.transport, serial, options);
      return this.hasActiveSession(serial);
    } catch {
      return false;
    }
  }

  async getSession(
    transport: AdbTransport,
    serial: string,
    options: { readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv } = {},
  ): Promise<UiDaemonSession> {
    const timeoutMs = options.timeoutMs ?? this.#defaultTimeoutMs;
    const mode = this.getMode(options.env);
    if (mode === "off") {
      throw new PalmoError({
        code: "UI_DAEMON_UNAVAILABLE",
        message: "UI daemon is disabled (PALMO_UI_DAEMON=off).",
        retryable: false,
      });
    }

    while (true) {
      if (this.#closed) {
        throw new PalmoError({
          code: "UI_DAEMON_FAILED",
          message: "UI daemon manager has been closed.",
          retryable: false,
        });
      }

      const inFlight = this.#pendingBySerial.get(serial);
      if (inFlight !== undefined) {
        await inFlight.catch(() => undefined);
        continue;
      }

      const existing = this.#sessions.get(serial);
      if (existing !== undefined && existing.isOpen) {
        this.#resetIdleTimer(serial, existing);
        return existing;
      }

      const transition = (async (): Promise<UiDaemonSession> => {
        if (existing !== undefined) {
          if (this.#sessions.get(serial) === existing) {
            this.#sessions.delete(serial);
          }
          await existing.close().catch(() => undefined);
        }

        const dexPath = await this.#resolveDexPath(options.env);
        if (dexPath === null) {
          throw new PalmoError({
            code: "UI_DAEMON_UNAVAILABLE",
            message:
              "palmo-ui-daemon.dex was not found. Run android-helper/build-dex.ps1 or android-helper/build-dex.sh, or set PALMO_UI_DAEMON_PATH.",
            retryable: false,
          });
        }

        const verifyOpts: { expectedSha256?: string; env?: NodeJS.ProcessEnv } = {};
        if (this.#explicitExpectedSha256 !== undefined) {
          verifyOpts.expectedSha256 = this.#explicitExpectedSha256;
        }
        const effectiveEnv = options.env ?? this.#env;
        if (effectiveEnv !== undefined) {
          verifyOpts.env = effectiveEnv;
        }
        const verified = await verifyUiDaemonDex(dexPath, verifyOpts);

        const upload = this.#pushedShaBySerial.get(serial) !== verified.sha256;
        let session: UiDaemonSession;
        try {
          session = await startDaemonSession(
            { transport, serial, remotePath: UI_DAEMON_REMOTE_PATH, command: buildUiDaemonCommand(), timeoutMs },
            upload ? verified : undefined,
            this.#pushTimeoutMs,
            this.#pushDex,
            this.#sessionFactory,
          );
          this.#pushedShaBySerial.set(serial, verified.sha256);
        } catch (error) {
          // If spawn fails (e.g. remote DEX was removed), force a re-push next time.
          this.#pushedShaBySerial.delete(serial);
          throw error;
        }

        try {
          // Start the RPC timer only after upload and spawn have completed.
          await session.ping(timeoutMs);
        } catch (error) {
          // If handshake fails (e.g. remote DEX deleted or corrupted), force re-push.
          this.#pushedShaBySerial.delete(serial);
          await session.close().catch(() => undefined);
          throw error;
        }

        if (this.#closed) {
          await session.close().catch(() => undefined);
          throw new PalmoError({
            code: "UI_DAEMON_FAILED",
            message: "UI daemon manager was closed while starting session.",
            retryable: false,
          });
        }

        this.#sessions.set(serial, session);
        this.#firstTreePending.add(session);
        this.#resetIdleTimer(serial, session);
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

  async captureTree(
    transport: AdbTransport,
    serial: string,
    options: {
      readonly includeInvisible?: boolean;
      readonly maxNodes?: number;
      readonly timeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<UiDaemonTreeResponse> {
    const session = await this.getSession(transport, serial, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });

    try {
      const deadline = performance.now() + (options.timeoutMs ?? this.#defaultTimeoutMs);
      const treeOpts: {
        includeInvisible?: boolean;
        maxNodes?: number;
        timeoutMs?: number;
      } = {};
      if (options.includeInvisible !== undefined) {
        treeOpts.includeInvisible = options.includeInvisible;
      }
      if (options.maxNodes !== undefined) {
        treeOpts.maxNodes = options.maxNodes;
      }
      if (options.timeoutMs !== undefined) {
        treeOpts.timeoutMs = options.timeoutMs;
      }
      const coldStart = this.#firstTreePending.delete(session);
      let result = await session.tree(treeOpts);
      // UiAutomation can connect before the accessibility tree has synchronized.
      if (coldStart) {
        for (const delay of [150, 250]) {
          if (!isEmptyStartupTree(result) || deadline - performance.now() <= delay + 100) break;
          await this.#sleep(delay);
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0) break;
          result = await session.tree({ ...treeOpts, timeoutMs: remaining });
        }
      }
      if (this.#sessions.get(serial) === session && session.isOpen) {
        this.#resetIdleTimer(serial, session);
      }
      return result;
    } catch (error) {
      await this.invalidateSession(serial, session);
      throw error;
    }
  }

  async waitSettle(
    transport: AdbTransport,
    serial: string,
    options: {
      readonly timeoutMs?: number;
      readonly quietMs?: number;
      readonly waitLoading?: boolean;
      readonly minInteractiveNodes?: number;
      readonly expectedPackage?: string;
      readonly includeInvisible?: boolean;
      readonly maxNodes?: number;
      readonly rpcTimeoutMs?: number;
      readonly env?: NodeJS.ProcessEnv;
    } = {},
  ): Promise<UiDaemonWaitSettleResponse> {
    const connectTimeoutMs = options.rpcTimeoutMs ?? options.timeoutMs;
    const session = await this.getSession(transport, serial, {
      ...(connectTimeoutMs !== undefined
        ? { timeoutMs: Math.max(this.#defaultTimeoutMs, Math.min(connectTimeoutMs, 10_000)) }
        : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });

    if (!session.supportsWaitSettle) {
      throw new PalmoError({
        code: "UI_DAEMON_UNSUPPORTED_OP",
        message: `UI daemon protocol v${String(session.protocolVersion)} does not support "wait_settle".`,
        retryable: false,
      });
    }

    try {
      const { env: _env, ...settleOpts } = options;
      const result = await session.waitSettle(settleOpts);
      this.#firstTreePending.delete(session);
      if (this.#sessions.get(serial) === session && session.isOpen) {
        this.#resetIdleTimer(serial, session);
      }
      return result;
    } catch (error) {
      if (error instanceof PalmoError && error.code === "UI_DAEMON_UNSUPPORTED_OP") {
        if (this.#sessions.get(serial) === session && session.isOpen) {
          this.#resetIdleTimer(serial, session);
        }
        throw error;
      }
      await this.invalidateSession(serial, session);
      throw error;
    }
  }

  async invalidateSession(
    serial: string,
    expectedSession?: UiDaemonSession,
  ): Promise<void> {
    const current = this.#sessions.get(serial);
    if (current === undefined) {
      this.#clearIdleTimer(serial);
      if (expectedSession !== undefined) {
        await expectedSession.close().catch(() => undefined);
      }
      return;
    }
    if (expectedSession !== undefined && current !== expectedSession) {
      await expectedSession.close().catch(() => undefined);
      return;
    }
    this.#clearIdleTimer(serial);
    this.#sessions.delete(serial);
    await current.close().catch(() => undefined);
  }

  async closeAll(): Promise<void> {
    this.#closed = true;
    for (const timer of this.#idleTimers.values()) {
      clearTimeout(timer);
    }
    this.#idleTimers.clear();

    const pending = [...this.#pendingBySerial.values()];
    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    this.#pushedShaBySerial.clear();

    await Promise.allSettled(active.map((session) => session.close()));

    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending);
      const late: UiDaemonSession[] = [];
      for (const item of settled) {
        if (item.status === "fulfilled") {
          late.push(item.value);
        }
      }
      if (late.length > 0) {
        await Promise.allSettled(late.map((session) => session.close()));
      }
    }

    const remaining = [...this.#sessions.values()];
    this.#sessions.clear();
    if (remaining.length > 0) {
      await Promise.allSettled(remaining.map((session) => session.close()));
    }
  }

  #clearIdleTimer(serial: string): void {
    const timer = this.#idleTimers.get(serial);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#idleTimers.delete(serial);
    }
  }

  #resetIdleTimer(serial: string, session: UiDaemonSession): void {
    this.#clearIdleTimer(serial);
    if (this.#idleTimeoutMs <= 0 || this.#closed) {
      return;
    }
    const timer = setTimeout(() => {
      this.#idleTimers.delete(serial);
      if (this.#sessions.get(serial) === session) {
        void this.invalidateSession(serial, session);
      }
    }, this.#idleTimeoutMs);
    timer.unref();
    this.#idleTimers.set(serial, timer);
  }

  async #resolveDexPath(envOverride?: NodeJS.ProcessEnv): Promise<string | null> {
    const opts: { dexPath?: string; dataDir?: string; env?: NodeJS.ProcessEnv } = {};
    if (this.#explicitDexPath !== undefined) {
      opts.dexPath = this.#explicitDexPath;
    }
    if (this.#dataDir !== undefined) {
      opts.dataDir = this.#dataDir;
    }
    const env = envOverride ?? this.#env;
    if (env !== undefined) {
      opts.env = env;
    }
    return resolveUiDaemonDexPath(opts);
  }
}
