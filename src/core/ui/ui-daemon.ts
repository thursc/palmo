import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  Adb,
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
  AdbSyncWriteOptions,
} from "@yume-chan/adb";

import { buildShellCommand } from "../adb/escape.js";
import type { AdbSessionLike, AdbTransport } from "../adb/transport.js";
import { resolveUiDaemonCachePath } from "../paths.js";
import { PalmoError } from "../types.js";
import {
  DEFAULT_MAX_UI_NODES,
  computeUiStateHash,
  isUiLoadingIndicator,
  simplifyAndroidClassName,
  type UiBounds,
  type UiElement,
  type UiPoint,
  type UiSnapshot,
} from "./snapshot.js";

export const UI_DAEMON_REMOTE_PATH = "/data/local/tmp/palmo-ui-daemon.dex";
export const UI_DAEMON_MAIN_CLASS = "dev.palmo.UiDaemon";
export const DEFAULT_UI_DAEMON_TIMEOUT_MS = 3_000;
export const DEFAULT_UI_DAEMON_PUSH_TIMEOUT_MS = 10_000;
export const DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_UI_SETTLE_TIMEOUT_MS = 2_500;
export const DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS = 5_000;
export const DEFAULT_UI_SETTLE_QUIET_MS = 180;
export const MIN_UI_SETTLE_QUIET_MS = 50;
export const MAX_UI_SETTLE_QUIET_MS = 1_000;
export const MAX_UI_SETTLE_TIMEOUT_MS = 10_000;
export const MAX_UI_DAEMON_DEX_BYTES = 4 * 1024 * 1024;
export const MAX_UI_DAEMON_LINE_BYTES = 4 * 1024 * 1024;
export const UI_DAEMON_MODES = ["auto", "on", "off"] as const;

export type UiDaemonMode = (typeof UI_DAEMON_MODES)[number];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_SIDECAR_LINE_RE = /^([0-9a-fA-F]{64})(?:\s+\S.*)?$/;
const EDITABLE_CLASS_RE =
  /(?:^|\.)(?:[A-Za-z0-9_$]*EditText|AutoCompleteTextView|MultiAutoCompleteTextView)$/;
const MAX_HANDSHAKE_NOISE_LINES = 8;
const CLOSE_TIMEOUT_MS = 2_000;
const UPLOAD_CHUNK_BYTES = 64 * 1024;

export interface UiDaemonNode {
  readonly class: string;
  readonly text: string;
  readonly contentDesc: string;
  readonly resourceId: string;
  readonly package?: string;
  readonly bounds: readonly [number, number, number, number];
  readonly clickable: boolean;
  readonly longClickable?: boolean;
  readonly scrollable: boolean;
  readonly editable?: boolean;
  readonly focused: boolean;
  readonly enabled: boolean;
  readonly selected?: boolean;
  readonly password: boolean;
  readonly checkable: boolean;
  readonly checked: boolean;
  readonly visible?: boolean;
}

export interface UiDaemonPingResponse {
  readonly ok: true;
  readonly op: "ping";
  readonly id?: number;
  readonly protocolVersion?: number;
  readonly supportsSmartSettle?: boolean;
  readonly sdkInt?: number;
  readonly events?: boolean;
  readonly clearCacheMode?: string;
  readonly elapsedMs: number;
}

export interface UiDaemonWindowResponse {
  readonly ok: true;
  readonly op: "window";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly elapsedMs: number;
}

interface UiDaemonMetrics {
  readonly interactiveNodes?: number;
  readonly textNodes?: number;
  readonly loadingIndicators?: number;
}

function parseMetrics(raw: Record<string, unknown>): UiDaemonMetrics {
  const metrics: Partial<Record<keyof UiDaemonMetrics, number>> = {};
  for (const key of ["interactiveNodes", "textNodes", "loadingIndicators"] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) metrics[key] = value;
  }
  return metrics;
}

const SETTLE_REASONS = [
  "settled", "package_mismatch", "loading_timeout", "empty_timeout", "events_disabled", "timeout",
] as const;

export interface UiDaemonTreeResponse extends UiDaemonMetrics {
  readonly ok: true;
  readonly op: "tree";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly truncated?: boolean;
  readonly elapsedMs: number;
  readonly nodes: readonly UiDaemonNode[];
}

export interface UiDaemonWaitSettleResponse extends UiDaemonMetrics {
  readonly settleReason?: (typeof SETTLE_REASONS)[number];
  readonly ok: true;
  readonly op: "wait_settle";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly truncated?: boolean;
  readonly settled?: boolean;
  readonly timedOut?: boolean;
  readonly eventsEnabled?: boolean;
  readonly elapsedMs: number;
  readonly nodes: readonly UiDaemonNode[];
}

export type UiDaemonTreeLike = UiDaemonTreeResponse | UiDaemonWaitSettleResponse;

export interface UiDaemonProcessLike {
  readonly stdin: {
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
  };
  readonly stdout: {
    getReader(): {
      read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
      cancel(reason?: unknown): Promise<void>;
      releaseLock(): void;
    };
  };
  readonly stderr?: {
    getReader(): {
      read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
      cancel(reason?: unknown): Promise<void>;
      releaseLock(): void;
    };
  };
  readonly exited: Promise<number | null>;
  kill(): Promise<void> | void;
  closeAdb?: () => Promise<void>;
}

export interface UiDaemonSessionInit {
  readonly serial: string;
  readonly process: UiDaemonProcessLike;
  readonly defaultTimeoutMs?: number;
  readonly maxLineBytes?: number;
}

export interface UiDaemonSessionFactoryOptions {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly remotePath: string;
  readonly command: string;
  readonly timeoutMs: number;
}

export type UiDaemonSessionFactory = (
  options: UiDaemonSessionFactoryOptions,
) => Promise<UiDaemonSession>;

export interface UiDaemonManagerOptions {
  readonly mode?: UiDaemonMode;
  readonly dexPath?: string;
  readonly expectedSha256?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultTimeoutMs?: number;
  readonly pushTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly sessionFactory?: UiDaemonSessionFactory;
  readonly pushDex?: (
    transport: AdbTransport,
    serial: string,
    localPath: string,
    sha256: string,
    remotePath: string,
    timeoutMs: number,
  ) => Promise<void>;
}

export interface VerifiedUiDaemonDex {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly expectedSha256: string | null;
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

function settleWithinTimeout(
  operation: () => Promise<unknown> | unknown,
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

function withTimeout<T>(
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

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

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

async function validateExplicitDexPath(raw: string): Promise<string | null> {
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

export async function resolveUiDaemonDexPath(options: {
  readonly dexPath?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<string | null> {
  if (options.dexPath !== undefined) {
    return validateExplicitDexPath(options.dexPath);
  }

  const env = options.env ?? process.env;
  const envOverride = env.PALMO_UI_DAEMON_PATH;
  if (envOverride !== undefined && envOverride.trim().length > 0) {
    return validateExplicitDexPath(envOverride);
  }

  let cachePath: string;
  try {
    cachePath =
      options.dataDir !== undefined
        ? resolveUiDaemonCachePath(options.dataDir)
        : resolveUiDaemonCachePath(env);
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

function normalizeSha256(raw: string, label: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid ${label}: expected a 64-character hex SHA-256 digest.`,
      retryable: false,
    });
  }
  return normalized;
}

async function readSidecarSha256(dexPath: string): Promise<string | null> {
  const sidecarPath = `${dexPath}.sha256`;
  try {
    const info = await lstat(sidecarPath);
    if (info.isSymbolicLink() || !info.isFile() || info.size === 0 || info.size > 4096) {
      return null;
    }
    const content = (await readFile(sidecarPath, "utf8")).trim();
    const match = SHA256_SIDECAR_LINE_RE.exec(content);
    const digest = match?.[1];
    if (digest === undefined) {
      throw new PalmoError({
        code: "UI_DAEMON_CHECKSUM_MISMATCH",
        message: `Malformed SHA-256 sidecar file "${sidecarPath}".`,
        retryable: false,
      });
    }
    return digest.toLowerCase();
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    if (getErrorCode(error) === "ENOENT") {
      return null;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UI_DAEMON_UNAVAILABLE",
      message: `Failed to read UI daemon sidecar "${sidecarPath}": ${detail}`,
      retryable: false,
    });
  }
}

export async function verifyUiDaemonDex(
  dexPath: string,
  options: {
    readonly expectedSha256?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly maxBytes?: number;
  } = {},
): Promise<VerifiedUiDaemonDex> {
  const maxBytes = options.maxBytes ?? MAX_UI_DAEMON_DEX_BYTES;
  const env = options.env ?? process.env;

  let expectedSha256: string | null = null;
  if (options.expectedSha256 !== undefined && options.expectedSha256.trim().length > 0) {
    expectedSha256 = normalizeSha256(options.expectedSha256, "expectedSha256");
  } else if (
    env.PALMO_UI_DAEMON_SHA256 !== undefined &&
    env.PALMO_UI_DAEMON_SHA256.trim().length > 0
  ) {
    expectedSha256 = normalizeSha256(env.PALMO_UI_DAEMON_SHA256, "PALMO_UI_DAEMON_SHA256");
  } else {
    expectedSha256 = await readSidecarSha256(dexPath);
  }

  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: FileHandle | undefined;
  let totalBytes = 0;
  const hash = createHash("sha256");

  try {
    handle = await open(dexPath, fsConstants.O_RDONLY | noFollowFlag);
    const fileStats = await handle.stat();
    if (!fileStats.isFile() || fileStats.size <= 0) {
      throw new PalmoError({
        code: "UI_DAEMON_UNAVAILABLE",
        message: `UI daemon DEX "${dexPath}" is not a valid non-empty regular file.`,
        retryable: false,
      });
    }
    if (fileStats.size > maxBytes) {
      throw new PalmoError({
        code: "UI_DAEMON_UNAVAILABLE",
        message: `UI daemon DEX "${dexPath}" exceeds maximum allowed size (${maxBytes} bytes).`,
        retryable: false,
      });
    }

    const buffer = Buffer.allocUnsafe(Math.min(UPLOAD_CHUNK_BYTES, fileStats.size));
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new PalmoError({
          code: "UI_DAEMON_UNAVAILABLE",
          message: `UI daemon DEX "${dexPath}" exceeds maximum allowed size (${maxBytes} bytes).`,
          retryable: false,
        });
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UI_DAEMON_UNAVAILABLE",
      message: `Failed to read UI daemon DEX "${dexPath}": ${detail}`,
      retryable: false,
    });
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }

  const sha256 = hash.digest("hex");
  if (expectedSha256 !== null && sha256 !== expectedSha256) {
    throw new PalmoError({
      code: "UI_DAEMON_CHECKSUM_MISMATCH",
      message: `SHA-256 mismatch for UI daemon DEX "${dexPath}": expected ${expectedSha256}, got ${sha256}.`,
      retryable: false,
    });
  }

  return {
    path: dexPath,
    sha256,
    sizeBytes: totalBytes,
    expectedSha256,
  };
}

export function buildUiDaemonCommand(remotePath = UI_DAEMON_REMOTE_PATH): string {
  return `CLASSPATH=${remotePath} app_process / ${UI_DAEMON_MAIN_CLASS}`;
}

export function convertDaemonTreeToUiSnapshot(
  serial: string,
  tree: UiDaemonTreeLike,
  options: { readonly maxNodes?: number; readonly capturedAt?: string } = {},
): UiSnapshot {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_UI_NODES;
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(maxNodes)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  const elements: UiElement[] = [];
  let truncated = tree.truncated === true;

  for (const node of tree.nodes) {
    if (!Array.isArray(node.bounds) || node.bounds.length !== 4) {
      continue;
    }
    const [left, top, right, bottom] = node.bounds;
    if (
      !Number.isSafeInteger(left) ||
      !Number.isSafeInteger(top) ||
      !Number.isSafeInteger(right) ||
      !Number.isSafeInteger(bottom)
    ) {
      continue;
    }

    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0 || right <= 0 || bottom <= 0) {
      continue;
    }

    const rawClass = typeof node.class === "string" ? node.class : "";
    const isPassword = node.password === true;
    // Defense-in-depth: never expose text or contentDesc from password fields
    // even if a daemon build accidentally populated them.
    const text = isPassword ? "" : typeof node.text === "string" ? node.text : "";
    const contentDesc = isPassword
      ? ""
      : typeof node.contentDesc === "string"
        ? node.contentDesc
        : "";
    const resourceId = typeof node.resourceId === "string" ? node.resourceId : "";
    const clickable = node.clickable === true;
    const longClickable = node.longClickable === true;
    const scrollable = node.scrollable === true;
    const checkable = node.checkable === true;
    const checked = node.checked === true;
    const enabled = node.enabled !== false;
    const focused = node.focused === true;
    const selected = node.selected === true;
    const editable =
      node.editable === true || EDITABLE_CLASS_RE.test(rawClass.trim());

    const isUseful =
      clickable ||
      longClickable ||
      editable ||
      scrollable ||
      checkable ||
      text.trim().length > 0 ||
      contentDesc.trim().length > 0 ||
      (enabled && isUiLoadingIndicator(rawClass, resourceId, text));

    if (!isUseful) {
      continue;
    }

    if (elements.length >= maxNodes) {
      truncated = true;
      continue;
    }

    const bounds: UiBounds = { left, top, right, bottom };
    const center: UiPoint = {
      x: Math.max(0, Math.floor((left + right) / 2)),
      y: Math.max(0, Math.floor((top + bottom) / 2)),
    };

    elements.push({
      ref: `e${elements.length + 1}`,
      class: simplifyAndroidClassName(rawClass),
      text,
      contentDesc,
      resourceId,
      bounds,
      center,
      clickable,
      editable,
      scrollable,
      enabled,
      focused,
      checked,
      selected,
      checkable,
      longClickable,
    });
  }

  const stateHash = computeUiStateHash(elements);
  const rotation =
    typeof tree.rotation === "number" && Number.isInteger(tree.rotation)
      ? tree.rotation
      : null;

  return {
    serial,
    stateHash,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    rotation,
    totalNodes:
      typeof tree.totalNodes === "number" && Number.isInteger(tree.totalNodes)
        ? tree.totalNodes
        : tree.nodes.length,
    elementCount: elements.length,
    truncated,
    elements,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDaemonNode(raw: unknown): UiDaemonNode {
  if (!isPlainRecord(raw)) {
    throw new PalmoError({
      code: "UI_DAEMON_PROTOCOL_ERROR",
      message: "UI daemon returned a non-object node entry.",
      retryable: true,
    });
  }
  const rawBounds = raw.bounds;
  if (
    !Array.isArray(rawBounds) ||
    rawBounds.length !== 4 ||
    typeof rawBounds[0] !== "number" ||
    typeof rawBounds[1] !== "number" ||
    typeof rawBounds[2] !== "number" ||
    typeof rawBounds[3] !== "number"
  ) {
    throw new PalmoError({
      code: "UI_DAEMON_PROTOCOL_ERROR",
      message: "UI daemon returned a node with invalid bounds.",
      retryable: true,
    });
  }

  const password = raw.password === true;
  const node: {
    class: string;
    text: string;
    contentDesc: string;
    resourceId: string;
    package?: string;
    bounds: readonly [number, number, number, number];
    clickable: boolean;
    longClickable: boolean;
    scrollable: boolean;
    editable: boolean;
    focused: boolean;
    enabled: boolean;
    selected: boolean;
    password: boolean;
    checkable: boolean;
    checked: boolean;
    visible?: boolean;
  } = {
    class: typeof raw.class === "string" ? raw.class : "",
    text: password ? "" : typeof raw.text === "string" ? raw.text : "",
    contentDesc: password ? "" : typeof raw.contentDesc === "string" ? raw.contentDesc : "",
    resourceId: typeof raw.resourceId === "string" ? raw.resourceId : "",
    bounds: [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]],
    clickable: raw.clickable === true,
    longClickable: raw.longClickable === true,
    scrollable: raw.scrollable === true,
    editable: raw.editable === true,
    focused: raw.focused === true,
    enabled: raw.enabled !== false,
    selected: raw.selected === true,
    password,
    checkable: raw.checkable === true,
    checked: raw.checked === true,
  };
  if (typeof raw.package === "string") {
    node.package = raw.package;
  }
  if (typeof raw.visible === "boolean") {
    node.visible = raw.visible;
  }
  return node;
}

class NdjsonLineReader {
  readonly #reader: {
    read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
  readonly #maxLineBytes: number;
  readonly #decoder = new TextDecoder("utf-8", { fatal: false });
  #buffer = new Uint8Array(0);
  #eof = false;

  constructor(stream: UiDaemonProcessLike["stdout"], maxLineBytes: number) {
    this.#reader = stream.getReader();
    this.#maxLineBytes = maxLineBytes;
  }

  async readLine(): Promise<string | null> {
    while (true) {
      const nlIndex = this.#buffer.indexOf(0x0a);
      if (nlIndex >= 0) {
        const rawLine =
          nlIndex > 0 && this.#buffer[nlIndex - 1] === 0x0d
            ? this.#buffer.subarray(0, nlIndex - 1)
            : this.#buffer.subarray(0, nlIndex);
        this.#buffer = this.#buffer.subarray(nlIndex + 1);
        return this.#decoder.decode(rawLine);
      }

      if (this.#eof) {
        if (this.#buffer.byteLength === 0) {
          return null;
        }
        const tail = this.#buffer;
        this.#buffer = new Uint8Array(0);
        return this.#decoder.decode(tail);
      }

      const { done, value } = await this.#reader.read();
      if (done) {
        this.#eof = true;
        continue;
      }
      if (value === undefined || value.byteLength === 0) {
        continue;
      }

      const nextLen = this.#buffer.byteLength + value.byteLength;
      if (nextLen > this.#maxLineBytes) {
        throw new PalmoError({
          code: "UI_DAEMON_PROTOCOL_ERROR",
          message: `UI daemon NDJSON line exceeded ${this.#maxLineBytes}-byte limit.`,
          retryable: true,
        });
      }

      const merged = new Uint8Array(nextLen);
      merged.set(this.#buffer, 0);
      merged.set(value, this.#buffer.byteLength);
      this.#buffer = merged;
    }
  }

  async cancel(): Promise<void> {
    this.#buffer = new Uint8Array(0);
    await this.#reader.cancel().catch(() => undefined);
    try {
      this.#reader.releaseLock();
    } catch {
      // Ignore if already released.
    }
  }
}

function adaptAdbSubprocess(
  adb: AdbSessionLike,
  proc: AdbShellProtocolProcess | AdbNoneProtocolProcess,
): UiDaemonProcessLike {
  const stdinWriter = proc.stdin.getWriter();
  const stdout = "stdout" in proc ? proc.stdout : proc.output;
  const stderr = "stderr" in proc ? proc.stderr : undefined;

  const base: UiDaemonProcessLike = {
    stdin: {
      write: (chunk) => stdinWriter.write(chunk),
      close: async () => {
        try {
          await stdinWriter.close();
        } finally {
          try {
            stdinWriter.releaseLock();
          } catch {
            // Ignore if already released.
          }
        }
      },
    },
    stdout,
    exited: proc.exited.then(
      (code) => (typeof code === "number" ? code : null),
      () => null,
    ),
    kill: async () => {
      await proc.kill();
    },
    closeAdb: () => adb.close(),
  };

  if (stderr !== undefined) {
    return { ...base, stderr };
  }
  return base;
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
      // Best-effort graceful quit before closing stdin/EOF and killing the process.
      await settleWithinTimeout(
        () => this.#process.stdin.write(this.#encoder.encode('{"op":"quit"}\n')),
        200,
      );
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
        if (allowHandshakeNoise && !trimmed.startsWith("{")) {
          noiseSkipped += 1;
          if (noiseSkipped <= MAX_HANDSHAKE_NOISE_LINES) {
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
      return await withTimeout(opPromise, timeoutMs, () => {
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
    }
  }
}

async function defaultPushDex(
  transport: AdbTransport,
  serial: string,
  localPath: string,
  sha256: string,
  remotePath: string,
  timeoutMs: number,
): Promise<void> {
  let fileHandle: FileHandle | null = null;
  let adb: AdbSessionLike | undefined;
  let sync:
    | {
        write(options: AdbSyncWriteOptions): Promise<void>;
        dispose(): Promise<void>;
      }
    | undefined;

  const closeFile = async (): Promise<void> => {
    const handle = fileHandle;
    if (handle !== null) {
      fileHandle = null;
      await handle.close().catch(() => undefined);
    }
  };

  try {
    // Use the upload connection directly. A queued launch may be waiting for this DEX.
    adb = await transport.openAdbSession?.(serial, { timeoutMs });
    const subprocess = (adb as Partial<Adb> | undefined)?.subprocess;
    const checkCmd = buildShellCommand(["sha256sum", remotePath]);
    const checkTimeout = Math.min(timeoutMs, 5_000);
    const check: Promise<{ stdout: string; exitCode?: number | null; truncated?: boolean }> =
      subprocess?.shellProtocol?.isSupported && typeof subprocess.shellProtocol.spawnWaitText === "function"
        ? subprocess.shellProtocol.spawnWaitText(checkCmd)
        : typeof subprocess?.noneProtocol?.spawnWaitText === "function"
          ? subprocess.noneProtocol.spawnWaitText(checkCmd).then((stdout) => ({ stdout }))
          : transport.shell(serial, checkCmd, { timeoutMs: checkTimeout, allowConcurrent: true });
    const checkRes = await withTimeout(check, checkTimeout, () => new PalmoError({
      code: "UI_DAEMON_TIMEOUT",
      message: `Checking UI daemon DEX timed out after ${checkTimeout}ms.`,
      retryable: true,
    })).catch(() => null);
    if (
      checkRes !== null &&
      (checkRes.exitCode === 0 || checkRes.exitCode === undefined) &&
      !checkRes.truncated &&
      checkRes.stdout.trim().toLowerCase().split(/\s+/, 1)[0] === sha256
    ) {
      return;
    }
    if (typeof adb?.sync !== "function") {
      throw new PalmoError({
        code: "UI_DAEMON_UNAVAILABLE",
        message: "ADB session does not expose sync() for uploading palmo-ui-daemon.dex.",
        retryable: false,
      });
    }
    fileHandle = await open(localPath, "r");
    sync = await withTimeout(
      adb.sync(),
      timeoutMs,
      () =>
        new PalmoError({
          code: "UI_DAEMON_TIMEOUT",
          message: `Opening ADB sync timed out after ${timeoutMs}ms while pushing UI daemon DEX.`,
          retryable: true,
        }),
    );

    const readable = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const handle = fileHandle;
        if (handle === null) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(UPLOAD_CHUNK_BYTES);
        const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
        if (bytesRead === 0) {
          await closeFile();
          controller.close();
          return;
        }
        controller.enqueue(bytesRead === chunk.byteLength ? chunk : chunk.subarray(0, bytesRead));
      },
      async cancel() {
        await closeFile();
      },
    });

    await withTimeout(
      sync.write({
        filename: remotePath,
        file: readable as unknown as AdbSyncWriteOptions["file"],
        permission: 0o644,
      }),
      timeoutMs,
      () =>
        new PalmoError({
          code: "UI_DAEMON_TIMEOUT",
          message: `Uploading UI daemon DEX timed out after ${timeoutMs}ms.`,
          retryable: true,
        }),
    );
  } finally {
    await closeFile();
    if (sync !== undefined) {
      await settleWithinTimeout(() => sync!.dispose(), CLOSE_TIMEOUT_MS);
    }
    if (adb !== undefined) {
      await settleWithinTimeout(() => adb!.close(), CLOSE_TIMEOUT_MS);
    }
  }
}

async function defaultCreateDaemonSession(
  options: UiDaemonSessionFactoryOptions,
): Promise<UiDaemonSession> {
  if (typeof options.transport.openAdbSession !== "function") {
    throw new PalmoError({
      code: "UI_DAEMON_UNAVAILABLE",
      message: "ADB transport does not support spawning persistent UI daemon sessions.",
      retryable: false,
    });
  }

  const adb = await options.transport.openAdbSession(options.serial, {
    timeoutMs: options.timeoutMs,
  });

  try {
    const abortController = new AbortController();
    const timer = setTimeout(() => {
      abortController.abort(new Error("UI daemon spawn timed out"));
    }, options.timeoutMs);
    timer.unref();

    let proc: UiDaemonProcessLike;
    try {
      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol?.isSupported) {
        const spawned = await shellProtocol.spawn(
          [options.command],
          abortController.signal,
        );
        proc = adaptAdbSubprocess(adb, spawned);
      } else {
        const spawned = await adb.subprocess.noneProtocol.spawn(
          [options.command],
          abortController.signal,
        );
        proc = adaptAdbSubprocess(adb, spawned);
      }
    } finally {
      clearTimeout(timer);
    }

    return new UiDaemonSession({
      serial: options.serial,
      process: proc,
      defaultTimeoutMs: options.timeoutMs,
    });
  } catch (error) {
    await settleWithinTimeout(() => adb.close(), CLOSE_TIMEOUT_MS);
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UI_DAEMON_FAILED",
      message: `Failed to spawn UI daemon on device "${options.serial}": ${detail}`,
      retryable: true,
    });
  }
}

export class UiDaemonManager {
  readonly #explicitMode?: UiDaemonMode;
  readonly #explicitDexPath?: string;
  readonly #explicitExpectedSha256?: string;
  readonly #dataDir?: string;
  readonly #env?: NodeJS.ProcessEnv;
  readonly #defaultTimeoutMs: number;
  readonly #pushTimeoutMs: number;
  readonly #idleTimeoutMs: number;
  readonly #sessionFactory: UiDaemonSessionFactory;
  readonly #pushDex: NonNullable<UiDaemonManagerOptions["pushDex"]>;

  readonly #sessions = new Map<string, UiDaemonSession>();
  readonly #pendingBySerial = new Map<string, Promise<UiDaemonSession>>();
  readonly #pushedShaBySerial = new Map<string, string>();
  readonly #idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #closed = false;

  constructor(options: UiDaemonManagerOptions = {}) {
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
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid UI daemon idleTimeoutMs: ${String(idleTimeoutMs)}.`,
        retryable: false,
      });
    }
    this.#idleTimeoutMs = idleTimeoutMs;
    this.#sessionFactory = options.sessionFactory ?? defaultCreateDaemonSession;
    this.#pushDex = options.pushDex ?? defaultPushDex;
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
              'palmo-ui-daemon.dex was not found. Build it with android-helper/build-dex.ps1 or set PALMO_UI_DAEMON_PATH.',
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

        if (this.#pushedShaBySerial.get(serial) !== verified.sha256) {
          await this.#pushDex(
            transport,
            serial,
            verified.path,
            verified.sha256,
            UI_DAEMON_REMOTE_PATH,
            Math.max(timeoutMs, this.#pushTimeoutMs),
          );
          this.#pushedShaBySerial.set(serial, verified.sha256);
        }

        let session: UiDaemonSession;
        try {
          session = await this.#sessionFactory({
            transport,
            serial,
            remotePath: UI_DAEMON_REMOTE_PATH,
            command: buildUiDaemonCommand(UI_DAEMON_REMOTE_PATH),
            timeoutMs,
          });
        } catch (error) {
          // If spawn fails (e.g. remote DEX was removed), force a re-push next time.
          this.#pushedShaBySerial.delete(serial);
          throw error;
        }

        try {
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
      const result = await session.tree(treeOpts);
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
