import { PalmoError } from "../../types.js";
import { NdjsonLineReader } from "./ndjson-client.js";
import { CLOSE_TIMEOUT_MS, settleWithinTimeout, withTimeout } from "./timeouts.js";
import { isPlainRecord, parseDaemonNode } from "./tree-mapper.js";
import {
  DEFAULT_UI_DAEMON_TIMEOUT_MS,
  DEFAULT_UI_SETTLE_QUIET_MS,
  DEFAULT_UI_SETTLE_TIMEOUT_MS,
  MAX_UI_DAEMON_LINE_BYTES,
  MAX_UI_SETTLE_QUIET_MS,
  MAX_UI_SETTLE_TIMEOUT_MS,
  MIN_UI_SETTLE_QUIET_MS,
  SETTLE_REASONS,
  type UiDaemonMetrics,
  type UiDaemonNode,
  type UiDaemonPingResponse,
  type UiDaemonProcessLike,
  type UiDaemonSessionInit,
  type UiDaemonTreeResponse,
  type UiDaemonWaitSettleResponse,
  type UiDaemonWindowResponse,
} from "./types.js";

const MAX_NOISE_LINES = 8;

function parseMetrics(raw: Record<string, unknown>): UiDaemonMetrics {
  const metrics: Partial<Record<keyof UiDaemonMetrics, number>> = {};
  for (const key of ["interactiveNodes", "textNodes", "loadingIndicators"] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) metrics[key] = value;
  }
  return metrics;
}

export class UiDaemonSession {
  readonly serial: string;
  readonly #process: UiDaemonProcessLike;
  readonly #lineReader: NdjsonLineReader;
  readonly #defaultTimeoutMs: number;
  readonly #encoder = new TextEncoder();
  #stderrReader:
    | {
        cancel(reason?: unknown): Promise<void>;
        releaseLock(): void;
      }
    | undefined;
  #cancelRequest: (() => void) | undefined;
  #nextId = 1;
  #open = true;
  #protocolVersion: number | null = null;
  #waitSettleSupported: boolean | null = null;
  #closePromise: Promise<void> | undefined;
  #requestChain: Promise<unknown> = Promise.resolve();

  constructor(init: UiDaemonSessionInit) {
    this.serial = init.serial;
    this.#process = init.process;
    this.#defaultTimeoutMs = init.defaultTimeoutMs ?? DEFAULT_UI_DAEMON_TIMEOUT_MS;
    this.#lineReader = new NdjsonLineReader(
      init.process.stdout,
      init.maxLineBytes ?? MAX_UI_DAEMON_LINE_BYTES,
    );

    if (init.process.stderr !== undefined) {
      const reader = init.process.stderr.getReader();
      this.#stderrReader = reader;
      void (async () => {
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) {
              break;
            }
          }
        } catch {
          // Ignore stderr close errors on shutdown.
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Ignore if already released.
          }
        }
      })();
    }

    void init.process.exited.then(
      () => {
        this.#open = false;
      },
      () => {
        this.#open = false;
      },
    );
  }

  get isOpen(): boolean {
    return this.#open;
  }

  get protocolVersion(): number | null {
    return this.#protocolVersion;
  }

  get supportsSmartSettle(): boolean {
    return (this.#protocolVersion ?? 0) >= 3;
  }

  get supportsWaitSettle(): boolean {
    if (this.#waitSettleSupported !== null) {
      return this.#waitSettleSupported;
    }
    return this.#protocolVersion === null || this.#protocolVersion >= 2;
  }

  async ping(timeoutMs = this.#defaultTimeoutMs): Promise<UiDaemonPingResponse> {
    const raw = await this.#enqueueRequest({ op: "ping" }, timeoutMs, true);
    if (raw.op !== "ping") {
      throw new PalmoError({
        code: "UI_DAEMON_PROTOCOL_ERROR",
        message: `Expected "ping" response from UI daemon, got "${String(raw.op)}".`,
        retryable: true,
      });
    }
    const resp: {
      ok: true;
      op: "ping";
      id?: number;
      protocolVersion?: number;
      supportsSmartSettle: boolean;
      sdkInt?: number;
      events?: boolean;
      clearCacheMode?: string;
      elapsedMs: number;
    } = {
      ok: true,
      op: "ping",
      supportsSmartSettle: typeof raw.protocolVersion === "number" && raw.protocolVersion >= 3,
      elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
    };
    if (typeof raw.id === "number") resp.id = raw.id;
    if (typeof raw.protocolVersion === "number") {
      resp.protocolVersion = raw.protocolVersion;
      this.#protocolVersion = raw.protocolVersion;
      this.#waitSettleSupported = raw.protocolVersion >= 2;
    }
    if (typeof raw.sdkInt === "number") resp.sdkInt = raw.sdkInt;
    if (typeof raw.events === "boolean") resp.events = raw.events;
    if (typeof raw.clearCacheMode === "string") resp.clearCacheMode = raw.clearCacheMode;
    return resp;
  }

  async window(timeoutMs = this.#defaultTimeoutMs): Promise<UiDaemonWindowResponse> {
    const raw = await this.#enqueueRequest({ op: "window" }, timeoutMs, false);
    if (raw.op !== "window") {
      throw new PalmoError({
        code: "UI_DAEMON_PROTOCOL_ERROR",
        message: `Expected "window" response from UI daemon, got "${String(raw.op)}".`,
        retryable: true,
      });
    }
    const resp: {
      ok: true;
      op: "window";
      id?: number;
      package: string;
      activity: string;
      rotation: number | null;
      elapsedMs: number;
    } = {
      ok: true,
      op: "window",
      package: typeof raw.package === "string" ? raw.package : "",
      activity: typeof raw.activity === "string" ? raw.activity : "",
      rotation:
        typeof raw.rotation === "number" && Number.isInteger(raw.rotation)
          ? raw.rotation
          : null,
      elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
    };
    if (typeof raw.id === "number") resp.id = raw.id;
    return resp;
  }

  async tree(
    options: {
      readonly includeInvisible?: boolean;
      readonly maxNodes?: number;
      readonly timeoutMs?: number;
    } = {},
  ): Promise<UiDaemonTreeResponse> {
    const payload: Record<string, unknown> = {
      op: "tree",
      includeInvisible: options.includeInvisible === true,
    };
    if (options.maxNodes !== undefined) {
      payload.maxNodes = options.maxNodes;
    }

    const raw = await this.#enqueueRequest(
      payload,
      options.timeoutMs ?? this.#defaultTimeoutMs,
      false,
    );
    if (raw.op !== "tree" || !Array.isArray(raw.nodes)) {
      throw new PalmoError({
        code: "UI_DAEMON_PROTOCOL_ERROR",
        message: "UI daemon returned a malformed tree response.",
        retryable: true,
      });
    }

    const nodes = raw.nodes.map(parseDaemonNode);
    const resp: {
      ok: true;
      op: "tree";
      id?: number;
      package: string;
      activity: string;
      rotation: number | null;
      totalNodes: number;
      truncated?: boolean;
      elapsedMs: number;
      nodes: readonly UiDaemonNode[];
    } = {
      ok: true,
      op: "tree",
      ...parseMetrics(raw),
      package: typeof raw.package === "string" ? raw.package : "",
      activity: typeof raw.activity === "string" ? raw.activity : "",
      rotation:
        typeof raw.rotation === "number" && Number.isInteger(raw.rotation)
          ? raw.rotation
          : null,
      totalNodes:
        typeof raw.totalNodes === "number" && Number.isInteger(raw.totalNodes)
          ? raw.totalNodes
          : nodes.length,
      elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
      nodes,
    };
    if (typeof raw.truncated === "boolean") resp.truncated = raw.truncated;
    if (typeof raw.id === "number") resp.id = raw.id;
    return resp;
  }

  async waitSettle(
    options: {
      readonly timeoutMs?: number;
      readonly quietMs?: number;
      readonly waitLoading?: boolean;
      readonly minInteractiveNodes?: number;
      readonly expectedPackage?: string;
      readonly includeInvisible?: boolean;
      readonly maxNodes?: number;
      readonly rpcTimeoutMs?: number;
    } = {},
  ): Promise<UiDaemonWaitSettleResponse> {
    const rawTimeoutMs = options.timeoutMs ?? DEFAULT_UI_SETTLE_TIMEOUT_MS;
    if (!Number.isFinite(rawTimeoutMs) || rawTimeoutMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid wait_settle timeoutMs: ${String(options.timeoutMs)}.`,
        retryable: false,
      });
    }
    const timeoutMs = Math.min(MAX_UI_SETTLE_TIMEOUT_MS, Math.round(rawTimeoutMs));

    const rawQuietMs = options.quietMs ?? DEFAULT_UI_SETTLE_QUIET_MS;
    if (!Number.isFinite(rawQuietMs) || rawQuietMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid wait_settle quietMs: ${String(options.quietMs)}.`,
        retryable: false,
      });
    }
    const quietMs = Math.min(
      MAX_UI_SETTLE_QUIET_MS,
      Math.max(MIN_UI_SETTLE_QUIET_MS, Math.round(rawQuietMs)),
    );

    if (!this.supportsWaitSettle) {
      throw new PalmoError({
        code: "UI_DAEMON_UNSUPPORTED_OP",
        message: `UI daemon protocol v${String(this.#protocolVersion)} does not support "wait_settle".`,
        retryable: false,
      });
    }

    const payload: Record<string, unknown> = {
      op: "wait_settle",
      timeoutMs,
      quietMs,
      includeInvisible: options.includeInvisible === true,
    };
    if (this.supportsSmartSettle) {
      if (options.waitLoading !== undefined) payload.waitLoading = options.waitLoading;
      if (options.minInteractiveNodes !== undefined) {
        if (!Number.isSafeInteger(options.minInteractiveNodes) || options.minInteractiveNodes < 0) {
          throw new PalmoError({
            code: "INVALID_ARGUMENTS", message: "Invalid wait_settle minInteractiveNodes.", retryable: false,
          });
        }
        payload.minInteractiveNodes = options.minInteractiveNodes;
      }
    }
    const expectedPackage = options.expectedPackage?.trim();
    if (expectedPackage !== undefined && expectedPackage.length > 0) {
      payload.expectedPackage = expectedPackage;
    }
    if (options.maxNodes !== undefined) {
      payload.maxNodes = options.maxNodes;
    }

    const rpcTimeoutMs = Math.max(
      options.rpcTimeoutMs ?? this.#defaultTimeoutMs,
      timeoutMs + 2_000,
    );
    const raw = await this.#enqueueRequest(payload, rpcTimeoutMs, false);
    if (raw.op !== "wait_settle" || !Array.isArray(raw.nodes)) {
      throw new PalmoError({
        code: "UI_DAEMON_PROTOCOL_ERROR",
        message: "UI daemon returned a malformed wait_settle response.",
        retryable: true,
      });
    }

    const nodes = raw.nodes.map(parseDaemonNode);
    const resp: {
      ok: true;
      op: "wait_settle";
      id?: number;
      settleReason?: (typeof SETTLE_REASONS)[number];
      package: string;
      activity: string;
      rotation: number | null;
      totalNodes: number;
      truncated?: boolean;
      settled?: boolean;
      timedOut?: boolean;
      eventsEnabled?: boolean;
      elapsedMs: number;
      nodes: readonly UiDaemonNode[];
    } = {
      ok: true,
      op: "wait_settle",
      ...parseMetrics(raw),
      package: typeof raw.package === "string" ? raw.package : "",
      activity: typeof raw.activity === "string" ? raw.activity : "",
      rotation:
        typeof raw.rotation === "number" && Number.isInteger(raw.rotation)
          ? raw.rotation
          : null,
      totalNodes:
        typeof raw.totalNodes === "number" && Number.isInteger(raw.totalNodes)
          ? raw.totalNodes
          : nodes.length,
      elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
      nodes,
    };
    if (typeof raw.truncated === "boolean") resp.truncated = raw.truncated;
    const reason = SETTLE_REASONS.find((value) => value === raw.settleReason);
    if (reason !== undefined) resp.settleReason = reason;
    if (typeof raw.settled === "boolean") resp.settled = raw.settled;
    if (typeof raw.timedOut === "boolean") resp.timedOut = raw.timedOut;
    if (typeof raw.eventsEnabled === "boolean") resp.eventsEnabled = raw.eventsEnabled;
    if (typeof raw.id === "number") resp.id = raw.id;
    return resp;
  }

  async close(): Promise<void> {
    if (this.#closePromise !== undefined) {
      return this.#closePromise;
    }

    this.#open = false;
    this.#closePromise = (async () => {
      if (this.#cancelRequest) {
        this.#cancelRequest();
      } else {
        await settleWithinTimeout(
          () => this.#process.stdin.write(this.#encoder.encode('{"op":"quit"}\n')),
          200,
        );
      }
      await settleWithinTimeout(() => this.#process.stdin.close(), 300);
      await settleWithinTimeout(() => this.#lineReader.cancel(), 300);
      if (this.#stderrReader !== undefined) {
        const reader = this.#stderrReader;
        this.#stderrReader = undefined;
        await settleWithinTimeout(() => reader.cancel(), 200);
      }
      await settleWithinTimeout(() => this.#process.kill(), 500);
      if (this.#process.closeAdb !== undefined) {
        const closeAdb = this.#process.closeAdb;
        await settleWithinTimeout(() => closeAdb(), CLOSE_TIMEOUT_MS);
      }
    })();

    return this.#closePromise;
  }

  #enqueueRequest(
    payload: Record<string, unknown>,
    timeoutMs: number,
    allowHandshakeNoise: boolean,
  ): Promise<Record<string, unknown>> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid UI daemon timeoutMs: ${String(timeoutMs)}.`,
          retryable: false,
        }),
      );
    }

    const run = this.#requestChain.then(() =>
      this.#sendRequest(payload, timeoutMs, allowHandshakeNoise),
    );
    this.#requestChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #sendRequest(
    payload: Record<string, unknown>,
    timeoutMs: number,
    allowHandshakeNoise: boolean,
  ): Promise<Record<string, unknown>> {
    if (!this.#open) {
      throw new PalmoError({
        code: "UI_DAEMON_FAILED",
        message: `UI daemon session for device "${this.serial}" is closed.`,
        retryable: true,
      });
    }

    const id = this.#nextId;
    this.#nextId += 1;
    const wire = `${JSON.stringify({ ...payload, id })}\n`;

    const cancelled = new Promise<never>((_, reject) => {
      this.#cancelRequest = () => reject(new PalmoError({
        code: "UI_DAEMON_FAILED",
        message: "UI daemon session closed during request.",
        retryable: true,
      }));
    });
    const opPromise = (async (): Promise<Record<string, unknown>> => {
      await this.#process.stdin.write(this.#encoder.encode(wire));

      let noiseSkipped = 0;
      while (true) {
        const line = await this.#lineReader.readLine();
        if (line === null) {
          throw new PalmoError({
            code: "UI_DAEMON_FAILED",
            message: `UI daemon exited unexpectedly on device "${this.serial}".`,
            retryable: true,
          });
        }
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }
        // noneProtocol multiplexes diagnostics onto stdout. Never skip a JSON
        // value or a fragment of an object, even if a valid frame follows.
        const mayLog = allowHandshakeNoise || this.#process.stderr === undefined;
        if (
          mayLog &&
          /^[a-zA-Z]/.test(trimmed) &&
          (allowHandshakeNoise || /[\s:/]/.test(trimmed)) &&
          !/[{}"[\]]/.test(trimmed) &&
          !/^(?:true|false|null)\b/.test(trimmed)
        ) {
          noiseSkipped += 1;
          if (noiseSkipped <= MAX_NOISE_LINES) {
            continue;
          }
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new PalmoError({
            code: "UI_DAEMON_PROTOCOL_ERROR",
            message: `UI daemon emitted invalid JSON on device "${this.serial}".`,
            retryable: true,
          });
        }

        if (!isPlainRecord(parsed)) {
          throw new PalmoError({
            code: "UI_DAEMON_PROTOCOL_ERROR",
            message: "UI daemon response must be a JSON object.",
            retryable: true,
          });
        }

        if (parsed.id !== id) {
          throw new PalmoError({
            code: "UI_DAEMON_PROTOCOL_ERROR",
            message: `UI daemon response id mismatch (expected ${id}, got ${String(parsed.id)}).`,
            retryable: true,
          });
        }

        if (parsed.ok !== true) {
          const code = typeof parsed.code === "string" ? parsed.code : "UI_DAEMON_FAILED";
          const detail =
            typeof parsed.error === "string" ? parsed.error : "unknown daemon error";
          if (code === "UNKNOWN_OP") {
            if (payload.op === "wait_settle") {
              this.#waitSettleSupported = false;
            }
            throw new PalmoError({
              code: "UI_DAEMON_UNSUPPORTED_OP",
              message: `UI daemon does not support op "${String(payload.op)}" on device "${this.serial}": ${detail}`,
              retryable: false,
            });
          }
          throw new PalmoError({
            code,
            message: `UI daemon error on device "${this.serial}": ${detail}`,
            retryable: true,
          });
        }

        return parsed;
      }
    })();

    try {
      return await withTimeout(Promise.race([opPromise, cancelled]), timeoutMs, () => {
        return new PalmoError({
          code: "UI_DAEMON_TIMEOUT",
          message: `UI daemon request "${String(payload.op)}" timed out after ${timeoutMs}ms on device "${this.serial}".`,
          retryable: true,
        });
      });
    } catch (error) {
      if (error instanceof PalmoError && error.code === "UI_DAEMON_UNSUPPORTED_OP") {
        throw error;
      }
      await this.close().catch(() => undefined);
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "UI_DAEMON_FAILED",
        message: `UI daemon request "${String(payload.op)}" failed on device "${this.serial}": ${detail}`,
        retryable: true,
      });
    } finally {
      this.#cancelRequest = undefined;
    }
  }
}
