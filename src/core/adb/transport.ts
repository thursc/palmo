import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";

import { AdbServerClient } from "@yume-chan/adb";
import type {
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
  AdbSyncWriteOptions,
} from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";

import { PalmoError } from "../types.js";
import { buildShellCommand, escapePosixArg } from "./escape.js";

const execFileAsync = promisify(execFile);

const DEFAULT_ADB_HOST = "127.0.0.1";
const DEFAULT_ADB_PORT = 5037;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 15_000;
const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_BINARY_OUTPUT_BYTES = 16 * 1024 * 1024;
const APK_UPLOAD_CHUNK_BYTES = 64 * 1024;
const ALL_DEVICE_STATES: readonly AdbServerClient.ConnectionState[] = [
  "device",
  "unauthorized",
  "offline",
];
const PROP_KEY_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export type AdbDeviceState = "device" | "unauthorized" | "offline";

export interface AdbDeviceSummary {
  readonly serial: string;
  readonly state: AdbDeviceState;
  readonly product?: string;
  readonly model?: string;
  readonly device?: string;
  readonly transportId?: string;
}

export interface ShellExecOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly allowConcurrent?: boolean;
  /** Concurrent reads may borrow the persistent channel only while idle. */
  readonly preferPersistent?: boolean;
}

export interface ShellExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface ShellBinaryResult {
  readonly stdout: Uint8Array;
  readonly stderr?: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface InstallApkOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface AdbSyncLike {
  write(options: AdbSyncWriteOptions): Promise<void>;
  dispose(): Promise<void>;
}

export interface AdbTransport {
  listDevices(): Promise<readonly AdbDeviceSummary[]>;
  shell(
    serial: string,
    command: string | readonly string[],
    options?: ShellExecOptions,
  ): Promise<ShellExecResult>;
  shellBinary?(
    serial: string,
    command: string | readonly string[],
    options?: ShellExecOptions,
  ): Promise<ShellBinaryResult>;
  getDeviceProps(
    serial: string,
    keys: readonly string[],
    options?: { readonly allowConcurrent?: boolean },
  ): Promise<Record<string, string>>;
  enqueue<T>(serial: string, task: () => Promise<T>): Promise<T>;
  installApk?(
    serial: string,
    apkPath: string,
    options?: InstallApkOptions,
  ): Promise<ShellExecResult>;
  openAdbSession?(
    serial: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<AdbSessionLike>;
  close?(): Promise<void>;
}

export interface AdbSessionLike {
  readonly disconnected: Promise<void>;
  readonly subprocess: {
    readonly shellProtocol:
      | {
          readonly isSupported: boolean;
          spawn(
            command: string | readonly string[],
            signal?: AbortSignal,
          ): Promise<AdbShellProtocolProcess>;
        }
      | undefined;
    readonly noneProtocol: {
      spawn(
        command: string | readonly string[],
        signal?: AbortSignal,
      ): Promise<AdbNoneProtocolProcess>;
    };
  };
  sync?(): Promise<AdbSyncLike>;
  close(): Promise<void>;
}

export interface AdbServerClientLike {
  getDevices(
    includeStates?: readonly AdbServerClient.ConnectionState[],
  ): Promise<AdbServerClient.Device[]>;
  createAdb(device: AdbServerClient.DeviceSelector): Promise<AdbSessionLike>;
}

export interface TangoAdbTransportOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly host?: string;
  readonly port?: number;
  readonly adbPath?: string;
  readonly bootstrapTimeoutMs?: number;
  readonly listDevicesTimeoutMs?: number;
  readonly defaultShellTimeoutMs?: number;
  readonly persistentShell?: boolean;
  readonly defaultMaxOutputBytes?: number;
  readonly connector?: AdbServerClient.ServerConnector;
  readonly client?: AdbServerClientLike;
  readonly startServer?: (adbBin: string, timeoutMs: number) => Promise<void>;
}

export interface SerialQueueEnqueueOptions {
  readonly concurrent?: boolean;
}

interface SerialScope {
  tail: Promise<unknown>;
  serialTail: Promise<unknown>;
  closed: boolean;
  readonly parent: SerialScope | null;
}

/**
 * Per-serial sequential execution queue with scoped AsyncLocalStorage re-entrancy:
 * nested sequential calls do not deadlock, concurrent inner calls serialize strictly
 * by default (peak concurrency = 1) while explicit `{ concurrent: true }` read-only
 * calls run concurrently between sequential barriers, and escaped callbacks from
 * closed scopes fall back to the nearest open ancestor or root queue so they never
 * overlap a later turn.
 */
export class SerialQueue {
  readonly #rootScopes = new Map<string, SerialScope>();
  readonly #activeScopes = new AsyncLocalStorage<ReadonlyMap<string, SerialScope>>();

  enqueue<T>(
    serial: string,
    task: () => Promise<T>,
    options: SerialQueueEnqueueOptions = {},
  ): Promise<T> {
    const concurrent = options.concurrent === true;
    const active = this.#activeScopes.getStore();
    let candidate: SerialScope | null = active?.get(serial) ?? null;
    while (candidate !== null && candidate.closed) {
      candidate = candidate.parent;
    }

    if (candidate !== null) {
      return this.#runOnScope(serial, candidate, active, task, false, concurrent);
    }

    let rootScope = this.#rootScopes.get(serial);
    if (rootScope === undefined) {
      rootScope = {
        tail: Promise.resolve(),
        serialTail: Promise.resolve(),
        closed: false,
        parent: null,
      };
      this.#rootScopes.set(serial, rootScope);
    }

    return this.#runOnScope(serial, rootScope, active, task, true, concurrent);
  }

  #runOnScope<T>(
    serial: string,
    scope: SerialScope,
    active: ReadonlyMap<string, SerialScope> | undefined,
    task: () => Promise<T>,
    isRoot: boolean,
    concurrent: boolean,
  ): Promise<T> {
    const previous = concurrent ? scope.serialTail : scope.tail;
    const childScope: SerialScope = {
      tail: Promise.resolve(),
      serialTail: Promise.resolve(),
      closed: false,
      parent: isRoot ? null : scope,
    };
    const nextActive = new Map(active);
    nextActive.set(serial, childScope);

    const run = previous.then(() =>
      this.#activeScopes.run(nextActive, async () => {
        try {
          return await task();
        } finally {
          while (true) {
            const pending = childScope.tail;
            await pending;
            if (childScope.tail === pending) {
              childScope.closed = true;
              break;
            }
          }
        }
      }),
    );

    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    const nextTail = concurrent
      ? Promise.all([scope.tail, settled]).then(() => undefined)
      : settled;
    scope.tail = nextTail;
    if (!concurrent) {
      scope.serialTail = settled;
    }

    if (isRoot) {
      void nextTail.finally(() => {
        const current = this.#rootScopes.get(serial);
        if (current === scope && current.tail === nextTail) {
          this.#rootScopes.delete(serial);
        }
      });
    }

    return run;
  }
}

export function parseGetPropOutput(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  let currentKey: string | null = null;
  let currentValueLines: string[] = [];

  for (const line of lines) {
    if (currentKey !== null) {
      if (line.endsWith("]")) {
        currentValueLines.push(line.slice(0, -1));
        result[currentKey] = currentValueLines.join("\n").trim();
        currentKey = null;
        currentValueLines = [];
      } else {
        currentValueLines.push(line);
      }
      continue;
    }

    const match = /^\[([^\]]+)\]: \[(.*)$/.exec(line);
    if (!match) {
      continue;
    }

    const key = match[1];
    const rest = match[2];
    if (key === undefined || rest === undefined) {
      continue;
    }

    if (rest.endsWith("]")) {
      result[key] = rest.slice(0, -1).trim();
    } else {
      currentKey = key;
      currentValueLines = [rest];
    }
  }

  return result;
}

export function resolveDefaultDeviceSerial(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env.PALMO_DEVICE;
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function formatAmbiguousDeviceEntry(device: AdbDeviceSummary): string {
  const model = device.model?.trim();
  return model !== undefined && model.length > 0
    ? `${device.serial} (${device.state}, model=${model})`
    : `${device.serial} (${device.state})`;
}

export async function resolveDevice(
  transport: AdbTransport,
  requestedSerial?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<AdbDeviceSummary> {
  const normalizedSerial = requestedSerial?.trim();
  if (requestedSerial !== undefined && (normalizedSerial === undefined || normalizedSerial.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Device serial cannot be empty.",
      retryable: false,
    });
  }

  const effectiveSerial = normalizedSerial ?? resolveDefaultDeviceSerial(env);
  const devices = await transport.listDevices();

  if (effectiveSerial !== undefined) {
    const matched = devices.find((device) => device.serial === effectiveSerial);
    if (!matched) {
      throw new PalmoError({
        code: "DEVICE_NOT_FOUND",
        message: `Android device "${effectiveSerial}" was not found.`,
        retryable: false,
      });
    }
    return ensureDeviceReady(matched);
  }

  if (devices.length === 0) {
    throw new PalmoError({
      code: "NO_DEVICE",
      message: "No Android devices connected.",
      retryable: true,
    });
  }

  if (devices.length > 1) {
    const listed = devices.map(formatAmbiguousDeviceEntry).join(", ");
    throw new PalmoError({
      code: "AMBIGUOUS_DEVICE",
      message: `Multiple Android devices connected: ${listed}. Specify one via device (MCP), --device <serial> (CLI), or PALMO_DEVICE.`,
      retryable: false,
    });
  }

  const single = devices[0];
  if (single === undefined) {
    throw new PalmoError({
      code: "NO_DEVICE",
      message: "No Android devices connected.",
      retryable: true,
    });
  }

  return ensureDeviceReady(single);
}

function ensureDeviceReady(device: AdbDeviceSummary): AdbDeviceSummary {
  if (device.state === "unauthorized") {
    throw new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message: `Device "${device.serial}" is unauthorized. Accept the USB debugging prompt on the device.`,
      retryable: true,
    });
  }

  if (device.state === "offline") {
    throw new PalmoError({
      code: "DEVICE_OFFLINE",
      message: `Device "${device.serial}" is offline.`,
      retryable: true,
    });
  }

  return device;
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

function collectNestedErrors(error: unknown): unknown[] {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  const collected: unknown[] = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);
    collected.push(current);

    if (typeof current === "object") {
      if ("cause" in current && current.cause !== undefined) {
        queue.push(current.cause);
      }
      if ("errors" in current && Array.isArray(current.errors)) {
        for (const nested of current.errors) {
          queue.push(nested);
        }
      }
    }
  }

  return collected;
}

function isConnectionRefusedError(error: unknown): boolean {
  for (const candidate of collectNestedErrors(error)) {
    if (getErrorCode(candidate) === "ECONNREFUSED") {
      return true;
    }
  }
  return false;
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "ENETUNREACH",
]);

function isServerUnavailableError(error: unknown): boolean {
  for (const candidate of collectNestedErrors(error)) {
    if (candidate instanceof AdbServerClient.NetworkError) {
      return true;
    }
    const code = getErrorCode(candidate);
    if (code !== undefined && NETWORK_ERROR_CODES.has(code)) {
      return true;
    }
  }
  return false;
}

function mapAdbError(error: unknown, host: string, port: number, serial?: string): PalmoError {
  if (error instanceof PalmoError) {
    return error;
  }

  if (error instanceof AdbServerClient.UnauthorizedError) {
    return new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message:
        serial !== undefined
          ? `Device "${serial}" is unauthorized. Accept the USB debugging prompt on the device.`
          : "Android device is unauthorized. Accept the USB debugging prompt on the device.",
      retryable: true,
    });
  }

  if (isServerUnavailableError(error)) {
    const detail = error instanceof Error ? error.message : String(error);
    return new PalmoError({
      code: "ADB_UNAVAILABLE",
      message: `ADB server unavailable at ${host}:${port}: ${detail}`,
      retryable: true,
    });
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const lower = rawMessage.toLowerCase();

  if (lower.includes("unauthorized")) {
    return new PalmoError({
      code: "DEVICE_UNAUTHORIZED",
      message:
        serial !== undefined
          ? `Device "${serial}" is unauthorized. Accept the USB debugging prompt on the device.`
          : rawMessage,
      retryable: true,
    });
  }

  if (lower.includes("device offline") || lower.includes("offline")) {
    return new PalmoError({
      code: "DEVICE_OFFLINE",
      message: serial !== undefined ? `Device "${serial}" is offline.` : rawMessage,
      retryable: true,
    });
  }

  if (lower.includes("not found")) {
    return new PalmoError({
      code: "DEVICE_NOT_FOUND",
      message:
        serial !== undefined ? `Android device "${serial}" was not found.` : rawMessage,
      retryable: false,
    });
  }

  return new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: rawMessage,
    retryable: false,
  });
}

async function defaultStartServer(adbBin: string, timeoutMs: number): Promise<void> {
  await execFileAsync(adbBin, ["start-server"], {
    windowsHide: true,
    timeout: timeoutMs,
  });
}

type StreamChunkResult =
  | { readonly done: true; readonly value?: Uint8Array | undefined }
  | { readonly done: false; readonly value: Uint8Array };

interface ByteReadableStreamLike {
  getReader(): {
    read(): Promise<StreamChunkResult>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

interface OutputBudget {
  remaining: number;
  truncated: boolean;
  onLimitReached(): void;
}

type ReadStepOutcome =
  | { readonly kind: "aborted" }
  | { readonly kind: "data"; readonly result: StreamChunkResult }
  | { readonly kind: "error"; readonly error: unknown };

async function readStreamWithLimit(
  stream: ByteReadableStreamLike,
  budget: OutputBudget,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const chunks: string[] = [];

  // Single abort listener per stream read keeps memory O(1) across any number of chunks.
  let abortCurrentRead: (() => void) | null = null;
  const onAbort = (): void => {
    abortCurrentRead?.();
    abortCurrentRead = null;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        break;
      }

      const next = await new Promise<ReadStepOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ReadStepOutcome): void => {
          if (settled) {
            return;
          }
          settled = true;
          abortCurrentRead = null;
          resolve(outcome);
        };

        abortCurrentRead = () => finish({ kind: "aborted" });

        reader.read().then(
          (result) => finish({ kind: "data", result }),
          (error: unknown) => finish({ kind: "error", error }),
        );
      });

      if (next.kind === "aborted") {
        await reader.cancel().catch(() => undefined);
        break;
      }

      if (next.kind === "error") {
        if (signal.aborted) {
          break;
        }
        throw next.error;
      }

      const { done, value } = next.result;
      if (done) {
        break;
      }

      if (value.byteLength === 0) {
        continue;
      }

      if (value.byteLength <= budget.remaining) {
        budget.remaining -= value.byteLength;
        chunks.push(decoder.decode(value, { stream: true }));
      } else {
        if (budget.remaining > 0) {
          chunks.push(decoder.decode(value.subarray(0, budget.remaining), { stream: true }));
          budget.remaining = 0;
        }
        budget.truncated = true;
        budget.onLimitReached();
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    abortCurrentRead = null;
    signal.removeEventListener("abort", onAbort);
    const tail = decoder.decode();
    if (tail.length > 0) {
      chunks.push(tail);
    }
    reader.releaseLock();
  }

  return chunks.join("");
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0 || totalBytes === 0) {
    return new Uint8Array(0);
  }
  const first = chunks[0];
  if (chunks.length === 1 && first !== undefined && first.byteLength === totalBytes) {
    return first;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBinaryStreamWithLimit(
  stream: ByteReadableStreamLike,
  budget: OutputBudget,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  // Single abort listener per stream read keeps memory O(1) across any number of chunks.
  let abortCurrentRead: (() => void) | null = null;
  const onAbort = (): void => {
    abortCurrentRead?.();
    abortCurrentRead = null;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        break;
      }

      const next = await new Promise<ReadStepOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ReadStepOutcome): void => {
          if (settled) {
            return;
          }
          settled = true;
          abortCurrentRead = null;
          resolve(outcome);
        };

        abortCurrentRead = () => finish({ kind: "aborted" });

        reader.read().then(
          (result) => finish({ kind: "data", result }),
          (error: unknown) => finish({ kind: "error", error }),
        );
      });

      if (next.kind === "aborted") {
        await reader.cancel().catch(() => undefined);
        break;
      }

      if (next.kind === "error") {
        if (signal.aborted) {
          break;
        }
        throw next.error;
      }

      const { done, value } = next.result;
      if (done) {
        break;
      }

      if (value.byteLength === 0) {
        continue;
      }

      if (value.byteLength <= budget.remaining) {
        const copy = value.slice();
        budget.remaining -= copy.byteLength;
        totalBytes += copy.byteLength;
        chunks.push(copy);
      } else {
        if (budget.remaining > 0) {
          const slice = value.slice(0, budget.remaining);
          totalBytes += slice.byteLength;
          chunks.push(slice);
          budget.remaining = 0;
        }
        budget.truncated = true;
        budget.onLimitReached();
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    abortCurrentRead = null;
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  return concatUint8Arrays(chunks, totalBytes);
}

function waitOrAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
  if (signal.aborted) {
    return Promise.resolve({ settled: false });
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ settled: false });
    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ settled: true, value });
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ settled: false });
        } else {
          reject(error);
        }
      },
    );
  });
}

function settleWithinTimeout(
  operation: () => Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, Math.max(1, timeoutMs));

    const finish = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    };

    Promise.resolve()
      .then(() => operation())
      .then(finish, finish);
  });
}

function toDeviceSummary(device: AdbServerClient.Device): AdbDeviceSummary {
  const summary: {
    serial: string;
    state: AdbDeviceState;
    product?: string;
    model?: string;
    device?: string;
    transportId?: string;
  } = {
    serial: device.serial,
    state: device.state,
    transportId: device.transportId.toString(),
  };

  if (device.product !== undefined) {
    summary.product = device.product;
  }
  if (device.model !== undefined) {
    summary.model = device.model;
  }
  if (device.device !== undefined) {
    summary.device = device.device;
  }

  return summary;
}

// Keep only a possible partial delimiter out of the shared byte budget.
class ShellFrame {
  readonly #prefix: Buffer;
  readonly #stdout: boolean;
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  #pending = Buffer.alloc(0);
  #text = "";
  status: number | undefined;

  constructor(nonce: string, stdout: boolean) {
    this.#stdout = stdout;
    this.#prefix = Buffer.from(stdout ? "\n__PALMO_END_" + nonce + "=" : "\n__PALMO_ERR_" + nonce + "__\n");
  }

  push(chunk: Uint8Array, budget: OutputBudget): void {
    if (this.status !== undefined) throw new Error("Trailing shell output");
    const data = Buffer.concat([this.#pending, chunk]);
    const start = data.indexOf(this.#prefix);
    let end = start;
    if (start < 0) {
      const newline = data.lastIndexOf(10);
      const partial = newline >= 0 && this.#prefix
        .subarray(0, data.length - newline)
        .equals(data.subarray(newline));
      end = partial ? newline : data.length;
    } else {
      if (start !== data.lastIndexOf(this.#prefix)) throw new Error("Duplicate shell marker");
      const tail = data.subarray(start + this.#prefix.length).toString("latin1");
      if (!this.#stdout) {
        if (tail !== "") throw new Error("Trailing stderr");
        this.status = 0;
      } else if (/^(0|[1-9][0-9]{0,2})__\n$/.test(tail) && Number(tail.slice(0, -3)) <= 255) {
        this.status = Number(tail.slice(0, -3));
      } else if (!/^(?:[0-9]{1,3}_{0,2})?$/.test(tail)) {
        throw new Error("Invalid shell status");
      }
    }
    this.#pending = Buffer.from(data.subarray(end));
    const count = Math.min(end, budget.remaining);
    this.#text += this.#decoder.decode(data.subarray(0, count), { stream: true });
    budget.remaining -= count;
    if (count < end) {
      budget.truncated = true;
      budget.onLimitReached();
    }
  }

  finish(): string {
    return this.#text + this.#decoder.decode();
  }
}

class PersistentShell {
  readonly #proc: AdbShellProtocolProcess;
  readonly #writer;
  readonly #remove: () => void;
  #idle: NodeJS.Timeout | undefined;
  #closed = false;
  #receive: ((stdout: boolean, data: Uint8Array) => void) | undefined;
  #fail: (() => void) | undefined;

  constructor(proc: AdbShellProtocolProcess, remove: () => void) {
    this.#proc = proc;
    this.#remove = remove;
    this.#writer = proc.stdin.getWriter();
    void this.#writer.closed.then(this.close, this.close);
    void proc.exited.then(this.close, this.close);
    void this.#pump(proc.stdout, true).then(this.close, this.close);
    void this.#pump(proc.stderr, false).then(this.close, this.close);
  }

  // Keep draining both pipes even between calls. Unsolicited bytes poison the channel.
  async #pump(stream: ByteReadableStreamLike, stdout: boolean): Promise<void> {
    const reader = stream.getReader();
    try {
      while (!this.#closed) {
        const chunk = await reader.read();
        if (chunk.done || !this.#receive) return;
        this.#receive(stdout, chunk.value);
      }
    } finally {
      this.close();
      reader.releaseLock();
    }
  }

  readonly close = (): void => {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#idle);
    this.#remove();
    this.#fail?.();
    this.#writer.releaseLock();
    void Promise.allSettled([this.#proc.kill()]);
  };

  async run(command: string, maxOutputBytes: number, signal: AbortSignal): Promise<ShellExecResult | undefined> {
    clearTimeout(this.#idle);
    // Let already-closed writer/exited notifications run before committing to a write.
    await Promise.resolve();
    if (this.#closed || signal.aborted) return undefined;
    const nonce = randomBytes(16).toString("hex");
    // Truncation closes this channel only. The signal remains reserved for the deadline.
    const budget: OutputBudget = { remaining: maxOutputBytes, truncated: false, onLimitReached: this.close };
    const out = new ShellFrame(nonce, true);
    const err = new ShellFrame(nonce, false);
    // Parse user syntax only inside the child, with no access to protocol stdin.
    const script = "( eval " + escapePosixArg(command) + " ) </dev/null\n" +
      "printf '\\n__PALMO_END_" + nonce + "=%d__\\n' \"$?\"\n" +
      "printf '\\n__PALMO_ERR_" + nonce + "__\\n' >&2\n";
    const frames = Promise.withResolvers<void>();
    let written = false;
    const complete = (): void => {
      if (written && out.status !== undefined && err.status !== undefined) frames.resolve();
    };
    this.#fail = () => frames.reject(new Error("Shell closed"));
    this.#receive = (stdout, data) => {
      (stdout ? out : err).push(data, budget);
      complete();
    };
    signal.addEventListener("abort", this.close, { once: true });
    try {
      // Even a failed write may have delivered the command. Never surface a
      // network cause to the bootstrap retry path beyond this point.
      void this.#writer.write(Buffer.from(script)).then(() => {
        written = true;
        complete();
      }, frames.reject);
      await frames.promise;
      // Give both pumps a turn to reject bytes already queued behind either marker.
      await Promise.resolve();
      if (this.#closed) throw new Error("Shell exited");
      this.#idle = setTimeout(this.close, 30_000);
      this.#idle.unref();
    } catch {
      this.close();
      // A deadline may expire while closing an oversized response.
      signal.throwIfAborted();
      if (!budget.truncated) {
        throw new PalmoError({
          code: "ADB_COMMAND_FAILED",
          message: "Persistent shell lost synchronization. Command outcome unknown.",
          retryable: false,
        });
      }
    } finally {
      signal.removeEventListener("abort", this.close);
      this.#receive = undefined;
      this.#fail = undefined;
    }
    return {
      stdout: out.finish(),
      stderr: err.finish(),
      exitCode: budget.truncated ? null : (out.status ?? null),
      truncated: budget.truncated,
    };
  }
}

interface PendingAdbSession {
  readonly promise: Promise<AdbSessionLike>;
  readonly closedController: AbortController;
  waiters: number;
  abandoned: boolean;
}

export class TangoAdbTransport implements AdbTransport {
  readonly #host: string;
  readonly #port: number;
  readonly #adbPath: string;
  readonly #bootstrapTimeoutMs: number;
  readonly #listDevicesTimeoutMs: number;
  readonly #defaultShellTimeoutMs: number;
  readonly #defaultMaxOutputBytes: number;
  readonly #client: AdbServerClientLike;
  readonly #adbServerClient?: AdbServerClient;
  readonly #startServer: (adbBin: string, timeoutMs: number) => Promise<void>;
  readonly #persistentShell: boolean;
  readonly #shells = new Map<AdbSessionLike, PersistentShell>();
  readonly #busyShells = new WeakSet<AdbSessionLike>();
  readonly #queue = new SerialQueue();
  readonly #adbSessions = new Map<string, AdbSessionLike>();
  readonly #pendingSessions = new Map<string, PendingAdbSession>();
  #bootstrapPromise: Promise<void> | null = null;

  constructor(options: TangoAdbTransportOptions = {}) {
    const env = options.env ?? process.env;
    this.#persistentShell = options.persistentShell !== false &&
      !/^(off|0|false)$/i.test(env.PALMO_PERSISTENT_SHELL?.trim() ?? "");
    this.#host = options.host ?? DEFAULT_ADB_HOST;
    this.#port = options.port ?? DEFAULT_ADB_PORT;
    const envAdbPath = env.PALMO_ADB_PATH?.trim();
    this.#adbPath =
      options.adbPath ?? (envAdbPath !== undefined && envAdbPath.length > 0 ? envAdbPath : "adb");
    this.#bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
    this.#defaultShellTimeoutMs = options.defaultShellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
    this.#listDevicesTimeoutMs = options.listDevicesTimeoutMs ?? this.#defaultShellTimeoutMs;
    if (!Number.isFinite(this.#listDevicesTimeoutMs) || this.#listDevicesTimeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid listDevicesTimeoutMs: ${String(this.#listDevicesTimeoutMs)}.`,
        retryable: false,
      });
    }
    this.#defaultMaxOutputBytes = options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#startServer = options.startServer ?? defaultStartServer;

    if (options.client !== undefined) {
      this.#client = options.client;
    } else {
      const connector =
        options.connector ??
        new AdbServerNodeTcpConnector({
          host: this.#host,
          port: this.#port,
        });
      this.#adbServerClient = new AdbServerClient(connector);
      this.#client = this.#adbServerClient;
    }
  }

  enqueue<T>(serial: string, task: () => Promise<T>): Promise<T> {
    return this.#queue.enqueue(serial, task);
  }

  async listDevices(): Promise<readonly AdbDeviceSummary[]> {
    const devices = await this.#withBootstrap(() => this.#getDevicesWithTimeout());
    return devices.map((device) => toDeviceSummary(device));
  }

  async #getDevicesWithTimeout(): Promise<AdbServerClient.Device[]> {
    const timeoutMs = this.#listDevicesTimeoutMs;
    const abortController = new AbortController();
    let timedOut = false;
    let stream: Awaited<ReturnType<AdbServerClient["createConnection"]>> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort(new Error(`ADB host:devices-l timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    try {
      if (this.#adbServerClient !== undefined) {
        const client = this.#adbServerClient;
        const connPromise = client.createConnection("host:devices-l", {
          signal: abortController.signal,
        });
        void connPromise.then(
          (lateStream) => {
            if (abortController.signal.aborted) {
              void lateStream.dispose().catch(() => undefined);
            }
          },
          () => undefined,
        );
        const connected = await waitOrAbort(connPromise, abortController.signal);
        if (!connected.settled || timedOut) {
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: `Listing ADB devices timed out after ${timeoutMs}ms at ${this.#host}:${this.#port}.`,
            retryable: true,
          });
        }
        stream = connected.value;

        const readPromise = Promise.resolve(stream.readString());
        void readPromise.catch(() => undefined);
        const readOutcome = await waitOrAbort(readPromise, abortController.signal);
        if (!readOutcome.settled || timedOut) {
          throw new PalmoError({
            code: "ADB_TIMEOUT",
            message: `Listing ADB devices timed out after ${timeoutMs}ms at ${this.#host}:${this.#port}.`,
            retryable: true,
          });
        }
        return AdbServerClient.parseDeviceList(readOutcome.value, ALL_DEVICE_STATES);
      }

      const devicesPromise = this.#client.getDevices(ALL_DEVICE_STATES);
      void devicesPromise.catch(() => undefined);
      const outcome = await waitOrAbort(devicesPromise, abortController.signal);
      if (!outcome.settled || timedOut) {
        throw new PalmoError({
          code: "ADB_TIMEOUT",
          message: `Listing ADB devices timed out after ${timeoutMs}ms at ${this.#host}:${this.#port}.`,
          retryable: true,
        });
      }
      return outcome.value;
    } catch (error) {
      if (timedOut) {
        throw new PalmoError({
          code: "ADB_TIMEOUT",
          message: `Listing ADB devices timed out after ${timeoutMs}ms at ${this.#host}:${this.#port}.`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (stream !== undefined) {
        const activeStream = stream;
        if (timedOut) {
          void settleWithinTimeout(
            () => activeStream.dispose(),
            Math.min(DEFAULT_DISPOSE_TIMEOUT_MS, Math.max(1, timeoutMs)),
          );
        } else {
          await activeStream.dispose().catch(() => undefined);
        }
      }
    }
  }

  async shell(
    serial: string,
    command: string | readonly string[],
    options: ShellExecOptions = {},
  ): Promise<ShellExecResult> {
    const persistent = this.#persistentShell && (!options.allowConcurrent || options.preferPersistent === true);
    return this.#shell(serial, command, options, persistent);
  }

  async #shell(
    serial: string,
    command: string | readonly string[],
    options: ShellExecOptions,
    persistent: boolean,
  ): Promise<ShellExecResult> {
    if (serial.trim().length === 0 || serial.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Device serial must be a non-empty string without NUL bytes.",
        retryable: false,
      });
    }

    const commandString = this.#normalizeShellCommand(command);
    const timeoutMs = options.timeoutMs ?? this.#defaultShellTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.#defaultMaxOutputBytes;

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid shell timeoutMs: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid shell maxOutputBytes: ${String(maxOutputBytes)}.`,
        retryable: false,
      });
    }

    return this.#queue.enqueue(
      serial,
      () =>
        this.#withBootstrap(
          () => this.#execShellAttempt(serial, commandString, timeoutMs, maxOutputBytes, persistent),
          serial,
          async () => {
            const cached = this.#adbSessions.get(serial);
            if (cached !== undefined) {
              await this.#evictSession(serial, cached);
            }
          },
        ),
      options.allowConcurrent === true ? { concurrent: true } : undefined,
    );
  }

  async shellBinary(
    serial: string,
    command: string | readonly string[],
    options: ShellExecOptions = {},
  ): Promise<ShellBinaryResult> {
    if (serial.trim().length === 0 || serial.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Device serial must be a non-empty string without NUL bytes.",
        retryable: false,
      });
    }

    const commandString = this.#normalizeShellCommand(command);
    const timeoutMs = options.timeoutMs ?? this.#defaultShellTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_BINARY_OUTPUT_BYTES;

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid shell timeoutMs: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid shell maxOutputBytes: ${String(maxOutputBytes)}.`,
        retryable: false,
      });
    }

    return this.enqueue(serial, () =>
      this.#withBootstrap(
        () => this.#execShellBinaryAttempt(serial, commandString, timeoutMs, maxOutputBytes),
        serial,
        async () => {
          const cached = this.#adbSessions.get(serial);
          if (cached !== undefined) {
            await this.#evictSession(serial, cached);
          }
        },
      ),
    );
  }

  async getDeviceProps(
    serial: string,
    keys: readonly string[],
    options?: { readonly allowConcurrent?: boolean },
  ): Promise<Record<string, string>> {
    if (keys.length === 0) {
      return {};
    }

    for (const key of keys) {
      if (!PROP_KEY_RE.test(key)) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid Android system property key: "${key}".`,
          retryable: false,
        });
      }
    }

    const shellOpts: ShellExecOptions | undefined =
      options?.allowConcurrent === true ? { allowConcurrent: true } : undefined;

    if (keys.length === 1) {
      const singleKey = keys[0];
      if (singleKey === undefined) {
        return {};
      }
      const res = await this.shell(serial, ["getprop", singleKey], shellOpts);
      if (res.exitCode !== null && res.exitCode !== 0) {
        throw new PalmoError({
          code: "ADB_COMMAND_FAILED",
          message: `Failed to read Android property "${singleKey}" (exit code ${res.exitCode}).`,
          retryable: false,
        });
      }
      if (res.truncated) {
        throw new PalmoError({
          code: "ADB_COMMAND_FAILED",
          message: `Android property "${singleKey}" output exceeded the safe buffer limit.`,
          retryable: false,
        });
      }
      return { [singleKey]: res.stdout.trim() };
    }

    const res = await this.shell(serial, ["getprop"], shellOpts);
    if (res.exitCode !== null && res.exitCode !== 0) {
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: `Failed to read Android system properties (exit code ${res.exitCode}).`,
        retryable: false,
      });
    }
    if (res.truncated) {
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: "Android system properties output exceeded the safe buffer limit.",
        retryable: false,
      });
    }
    const allProps = parseGetPropOutput(res.stdout);
    const picked: Record<string, string> = {};
    for (const key of keys) {
      picked[key] = allProps[key] ?? "";
    }
    return picked;
  }

  async installApk(
    serial: string,
    apkPath: string,
    options: InstallApkOptions = {},
  ): Promise<ShellExecResult> {
    if (serial.trim().length === 0 || serial.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Device serial must be a non-empty string without NUL bytes.",
        retryable: false,
      });
    }

    if (apkPath.trim().length === 0 || apkPath.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_APK",
        message: "APK path must be a non-empty string without NUL bytes.",
        retryable: false,
      });
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? this.#defaultMaxOutputBytes;

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid install timeoutMs: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    if (!Number.isInteger(maxOutputBytes) || maxOutputBytes <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid install maxOutputBytes: ${String(maxOutputBytes)}.`,
        retryable: false,
      });
    }

    return this.enqueue(serial, async () => {
      const deadline = Date.now() + timeoutMs;
      const remotePath = `/data/local/tmp/palmo-${randomBytes(8).toString("hex")}.apk`;
      let needsCleanup = false;

      try {
        await this.#withBootstrap(
          async () => {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              throw new PalmoError({
                code: "INSTALL_TIMEOUT",
                message: `APK installation timed out after ${timeoutMs}ms on device "${serial}".`,
                retryable: true,
              });
            }

            await this.#uploadApkAttempt(
              serial,
              apkPath,
              remotePath,
              remainingMs,
              timeoutMs,
              () => {
                needsCleanup = true;
              },
            );
          },
          serial,
          async () => {
            const cached = this.#adbSessions.get(serial);
            if (cached !== undefined) {
              await this.#evictSession(serial, cached);
            }
          },
        );

        const installRemainingMs = deadline - Date.now();
        if (installRemainingMs <= 0) {
          throw new PalmoError({
            code: "INSTALL_TIMEOUT",
            message: `APK installation timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        // Keep APK installation and its independent cleanup on isolated processes.
        return await this.#shell(serial, ["pm", "install", "-r", remotePath], {
          timeoutMs: installRemainingMs,
          maxOutputBytes,
        }, false);
      } finally {
        if (needsCleanup) {
          await this.#shell(serial, ["rm", "-f", remotePath], {
            timeoutMs: DEFAULT_CLEANUP_TIMEOUT_MS,
          }, false).catch(() => undefined);
        }
      }
    });
  }

  async openAdbSession(
    serial: string,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<AdbSessionLike> {
    if (serial.trim().length === 0 || serial.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Device serial must be a non-empty string without NUL bytes.",
        retryable: false,
      });
    }

    const timeoutMs = options.timeoutMs ?? this.#defaultShellTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid ADB session timeoutMs: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    return this.#withBootstrap(async () => {
      const abortController = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        abortController.abort(new Error("Opening ADB session timed out"));
      }, timeoutMs);

      try {
        const sessionPromise = this.#client.createAdb({ serial });
        const created = await waitOrAbort(sessionPromise, abortController.signal);
        if (!created.settled || timedOut) {
          void sessionPromise.then(
            (lateSession) => {
              void lateSession.close().catch(() => undefined);
            },
            () => undefined,
          );
          throw new PalmoError({
            code: "ADB_SESSION_TIMEOUT",
            message: `Opening ADB session timed out after ${timeoutMs}ms for device "${serial}".`,
            retryable: true,
          });
        }
        return created.value;
      } finally {
        clearTimeout(timer);
      }
    }, serial);
  }

  async close(): Promise<void> {
    for (const pending of this.#pendingSessions.values()) {
      pending.abandoned = true;
      pending.closedController.abort();
    }
    this.#pendingSessions.clear();
    const sessions = [...this.#adbSessions.values()];
    this.#adbSessions.clear();
    for (const shell of this.#shells.values()) shell.close();
    await Promise.allSettled(sessions.map((session) => session.close()));
  }

  #normalizeShellCommand(command: string | readonly string[]): string {
    if (typeof command === "string") {
      if (command.trim().length === 0 || command.includes("\0")) {
        throw new PalmoError({
          code: "INVALID_SHELL_COMMAND",
          message: "Shell command must be non-empty and cannot contain NUL bytes.",
          retryable: false,
        });
      }
      return command;
    }

    return buildShellCommand(command);
  }

  async #getOrCreateSession(
    serial: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<AdbSessionLike> {
    const cached = this.#adbSessions.get(serial);
    if (cached !== undefined) {
      return cached;
    }
    if (signal.aborted) {
      throw new PalmoError({
        code: "SHELL_TIMEOUT",
        message: `Shell command timed out after ${timeoutMs}ms while opening ADB session for device "${serial}".`,
        retryable: true,
      });
    }

    let pending = this.#pendingSessions.get(serial);
    if (pending === undefined) {
      const sessionPromise = this.#client.createAdb({ serial });
      const createdPending: PendingAdbSession = {
        promise: sessionPromise,
        closedController: new AbortController(),
        waiters: 1,
        abandoned: false,
      };
      this.#pendingSessions.set(serial, createdPending);
      void sessionPromise.then(
        (session) => {
          if (this.#pendingSessions.get(serial) === createdPending) {
            this.#pendingSessions.delete(serial);
          }
          if (createdPending.abandoned || createdPending.waiters <= 0) {
            void session.close().catch(() => undefined);
            return;
          }
          this.#adbSessions.set(serial, session);
          const disconnected = (): void => {
            this.#shells.get(session)?.close();
            if (this.#adbSessions.get(serial) === session) this.#adbSessions.delete(serial);
          };
          void session.disconnected.then(disconnected, disconnected);
        },
        () => {
          if (this.#pendingSessions.get(serial) === createdPending) {
            this.#pendingSessions.delete(serial);
          }
        },
      );
      pending = createdPending;
    } else {
      pending.waiters += 1;
    }

    const combinedSignal = AbortSignal.any([signal, pending.closedController.signal]);
    try {
      const created = await waitOrAbort(pending.promise, combinedSignal);
      if (pending.abandoned) {
        pending.waiters = Math.max(0, pending.waiters - 1);
        throw new PalmoError({
          code: "ADB_UNAVAILABLE",
          message: `ADB transport was closed while opening session for device "${serial}".`,
          retryable: false,
        });
      }
      if (!created.settled) {
        pending.waiters = Math.max(0, pending.waiters - 1);
        if (pending.waiters === 0) {
          pending.abandoned = true;
          if (this.#pendingSessions.get(serial) === pending) {
            this.#pendingSessions.delete(serial);
          }
        }
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms while opening ADB session for device "${serial}".`,
          retryable: true,
        });
      }
      this.#assertActiveSession(serial, created.value);
      return created.value;
    } catch (error) {
      if (
        !(
          error instanceof PalmoError &&
          (error.code === "SHELL_TIMEOUT" || error.code === "ADB_UNAVAILABLE")
        )
      ) {
        pending.waiters = Math.max(0, pending.waiters - 1);
      }
      throw error;
    }
  }

  #assertActiveSession(serial: string, session: AdbSessionLike): void {
    if (this.#adbSessions.get(serial) !== session) {
      throw new PalmoError({
        code: "ADB_UNAVAILABLE",
        message: `ADB transport was closed while opening session for device "${serial}".`,
        retryable: false,
      });
    }
  }

  async #evictSession(serial: string, session: AdbSessionLike): Promise<void> {
    if (this.#adbSessions.get(serial) === session) {
      this.#adbSessions.delete(serial);
    }
    this.#shells.get(session)?.close();
    await session.close().catch(() => undefined);
  }

  async #ensureServerStarted(): Promise<void> {
    if (this.#bootstrapPromise !== null) {
      return this.#bootstrapPromise;
    }

    const run = (async () => {
      try {
        await this.#startServer(this.#adbPath, this.#bootstrapTimeoutMs);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new PalmoError({
          code: "ADB_UNAVAILABLE",
          message: `Failed to start ADB server via "${this.#adbPath} start-server": ${detail}`,
          retryable: true,
        });
      }
    })();

    this.#bootstrapPromise = run;
    try {
      await run;
    } finally {
      if (this.#bootstrapPromise === run) {
        this.#bootstrapPromise = null;
      }
    }
  }

  async #withBootstrap<T>(
    operation: () => Promise<T>,
    serial?: string,
    beforeRetry?: () => Promise<void>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (!isConnectionRefusedError(error)) {
        throw mapAdbError(error, this.#host, this.#port, serial);
      }

      if (beforeRetry !== undefined) {
        await beforeRetry();
      }

      await this.#ensureServerStarted();

      try {
        return await operation();
      } catch (retryError) {
        throw mapAdbError(retryError, this.#host, this.#port, serial);
      }
    }
  }

  async #openShell(
    serial: string,
    adb: AdbSessionLike,
    protocol: NonNullable<AdbSessionLike["subprocess"]["shellProtocol"]>,
    signal: AbortSignal,
  ): Promise<PersistentShell | undefined> {
    const cached = this.#shells.get(adb);
    if (cached) return cached;

    let proc: AdbShellProtocolProcess | undefined;
    try {
      const pending = protocol.spawn(["sh"], signal);
      const spawned = await waitOrAbort(pending, signal);
      if (!spawned.settled) {
        void pending.then((late) => late.kill()).catch(() => undefined);
        return undefined;
      }
      proc = spawned.value;
      this.#assertActiveSession(serial, adb);
      const shell = new PersistentShell(proc, () => this.#shells.delete(adb));
      this.#shells.set(adb, shell);
      return shell;
    } catch {
      // No user bytes written: a spawn failure or missing stdin permits one-shot.
      if (proc) void Promise.allSettled([proc.exited, proc.kill()]);
      return undefined;
    }
  }

  async #execShellAttempt(
    serial: string,
    commandString: string,
    timeoutMs: number,
    maxOutputBytes: number,
    persistent: boolean,
  ): Promise<ShellExecResult> {
    const abortController = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      if (!budget.truncated) {
        timedOut = true;
        abortController.abort(new Error("Shell command timed out"));
      }
    }, timeoutMs);

    const budget: OutputBudget = {
      remaining: maxOutputBytes,
      truncated: false,
      onLimitReached: () => {
        clearTimeout(timer);
        abortController.abort(new Error("Shell output exceeded maxOutputBytes"));
      },
    };

    let adb: AdbSessionLike | undefined;

    try {
      adb = await this.#getOrCreateSession(serial, abortController.signal, timeoutMs);
      this.#assertActiveSession(serial, adb);

      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol?.isSupported) {
        if (persistent && !this.#busyShells.has(adb)) {
          // Reserve before the first await, including cold channel creation.
          this.#busyShells.add(adb);
          try {
            const channel = await this.#openShell(serial, adb, shellProtocol, abortController.signal);
            const result = await channel?.run(commandString, maxOutputBytes, abortController.signal);
            if (result) return result;
          } finally {
            this.#busyShells.delete(adb);
          }
          this.#assertActiveSession(serial, adb);
          abortController.signal.throwIfAborted();
        }
        const spawnPromise = shellProtocol.spawn([commandString], abortController.signal);
        void spawnPromise.then(
          (lateProc) => {
            if (abortController.signal.aborted) {
              void Promise.resolve(lateProc.kill()).catch(() => undefined);
            }
          },
          () => undefined,
        );

        const spawned = await waitOrAbort(spawnPromise, abortController.signal);
        if (!spawned.settled) {
          throw new PalmoError({
            code: "SHELL_TIMEOUT",
            message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        const proc = spawned.value;
        const onAbort = (): void => {
          void Promise.resolve(proc.kill()).catch(() => undefined);
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });

        // Prevent unhandled rejection if the socket closes during abort/truncation.
        void proc.exited.catch(() => undefined);

        try {
          const [stdout, stderr, exitResult] = await Promise.all([
            readStreamWithLimit(proc.stdout, budget, abortController.signal),
            readStreamWithLimit(proc.stderr, budget, abortController.signal),
            waitOrAbort(proc.exited, abortController.signal),
          ]);

          if (timedOut) {
            throw new PalmoError({
              code: "SHELL_TIMEOUT",
              message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
              retryable: true,
            });
          }

          return {
            stdout,
            stderr,
            exitCode: exitResult.settled ? exitResult.value : null,
            truncated: budget.truncated,
          };
        } finally {
          abortController.signal.removeEventListener("abort", onAbort);
        }
      }

      const spawnPromise = adb.subprocess.noneProtocol.spawn(
        [commandString],
        abortController.signal,
      );
      void spawnPromise.then(
        (lateProc) => {
          if (abortController.signal.aborted) {
            void Promise.resolve(lateProc.kill()).catch(() => undefined);
          }
        },
        () => undefined,
      );

      const spawned = await waitOrAbort(spawnPromise, abortController.signal);
      if (!spawned.settled) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }

      const proc = spawned.value;
      const onAbort = (): void => {
        void Promise.resolve(proc.kill()).catch(() => undefined);
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      void proc.exited.catch(() => undefined);

      try {
        const [stdout] = await Promise.all([
          readStreamWithLimit(proc.output, budget, abortController.signal),
          waitOrAbort(proc.exited, abortController.signal),
        ]);

        if (timedOut) {
          throw new PalmoError({
            code: "SHELL_TIMEOUT",
            message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        return {
          stdout,
          stderr: "",
          exitCode: null,
          truncated: budget.truncated,
        };
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      if (adb !== undefined && isServerUnavailableError(error)) {
        await this.#evictSession(serial, adb);
      }
      if (timedOut) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #execShellBinaryAttempt(
    serial: string,
    commandString: string,
    timeoutMs: number,
    maxOutputBytes: number,
  ): Promise<ShellBinaryResult> {
    const abortController = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      if (!budget.truncated) {
        timedOut = true;
        abortController.abort(new Error("Shell binary command timed out"));
      }
    }, timeoutMs);

    const budget: OutputBudget = {
      remaining: maxOutputBytes,
      truncated: false,
      onLimitReached: () => {
        clearTimeout(timer);
        abortController.abort(new Error("Shell binary output exceeded maxOutputBytes"));
      },
    };

    let adb: AdbSessionLike | undefined;

    try {
      adb = await this.#getOrCreateSession(serial, abortController.signal, timeoutMs);
      this.#assertActiveSession(serial, adb);

      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol?.isSupported) {
        // shell,v2,raw preserves raw binary stdout without PTY CRLF translation.
        const spawnPromise = shellProtocol.spawn([commandString], abortController.signal);
        void spawnPromise.then(
          (lateProc) => {
            if (abortController.signal.aborted) {
              void Promise.resolve(lateProc.kill()).catch(() => undefined);
            }
          },
          () => undefined,
        );

        const spawned = await waitOrAbort(spawnPromise, abortController.signal);
        if (!spawned.settled) {
          throw new PalmoError({
            code: "SHELL_TIMEOUT",
            message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        const proc = spawned.value;
        const onAbort = (): void => {
          void Promise.resolve(proc.kill()).catch(() => undefined);
        };
        abortController.signal.addEventListener("abort", onAbort, { once: true });
        void proc.exited.catch(() => undefined);

        const stdoutPromise = readBinaryStreamWithLimit(
          proc.stdout,
          budget,
          abortController.signal,
        );
        const stderrPromise = readStreamWithLimit(
          proc.stderr,
          budget,
          abortController.signal,
        );
        const exitPromise = waitOrAbort(proc.exited, abortController.signal);
        void stdoutPromise.catch(() => undefined);
        void stderrPromise.catch(() => undefined);
        void exitPromise.catch(() => undefined);

        try {
          const [stdout, stderr, exitResult] = await Promise.all([
            stdoutPromise,
            stderrPromise,
            exitPromise,
          ]);

          if (timedOut) {
            throw new PalmoError({
              code: "SHELL_TIMEOUT",
              message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
              retryable: true,
            });
          }

          return {
            stdout,
            stderr,
            exitCode: exitResult.settled ? exitResult.value : null,
            truncated: budget.truncated,
          };
        } catch (error) {
          if (!abortController.signal.aborted) {
            abortController.abort(error);
          }
          void Promise.resolve(proc.kill()).catch(() => undefined);
          await Promise.allSettled([stdoutPromise, stderrPromise, exitPromise]);
          throw error;
        } finally {
          abortController.signal.removeEventListener("abort", onAbort);
        }
      }

      // noneProtocol uses ADB `exec:` (exec-out), preserving raw binary bytes without PTY CRLF translation.
      const spawnPromise = adb.subprocess.noneProtocol.spawn(
        [commandString],
        abortController.signal,
      );
      void spawnPromise.then(
        (lateProc) => {
          if (abortController.signal.aborted) {
            void Promise.resolve(lateProc.kill()).catch(() => undefined);
          }
        },
        () => undefined,
      );

      const spawned = await waitOrAbort(spawnPromise, abortController.signal);
      if (!spawned.settled) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }

      const proc = spawned.value;
      const onAbort = (): void => {
        void Promise.resolve(proc.kill()).catch(() => undefined);
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      void proc.exited.catch(() => undefined);

      const stdoutPromise = readBinaryStreamWithLimit(
        proc.output,
        budget,
        abortController.signal,
      );
      const exitPromise = waitOrAbort(proc.exited, abortController.signal);
      void stdoutPromise.catch(() => undefined);
      void exitPromise.catch(() => undefined);

      try {
        const [stdout] = await Promise.all([stdoutPromise, exitPromise]);

        if (timedOut) {
          throw new PalmoError({
            code: "SHELL_TIMEOUT",
            message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        return {
          stdout,
          stderr: "",
          exitCode: null,
          truncated: budget.truncated,
        };
      } catch (error) {
        if (!abortController.signal.aborted) {
          abortController.abort(error);
        }
        void Promise.resolve(proc.kill()).catch(() => undefined);
        await Promise.allSettled([stdoutPromise, exitPromise]);
        throw error;
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      if (adb !== undefined && isServerUnavailableError(error)) {
        await this.#evictSession(serial, adb);
      }
      if (timedOut) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async #uploadApkAttempt(
    serial: string,
    apkPath: string,
    remotePath: string,
    remainingMs: number,
    totalTimeoutMs: number,
    markUploadStarted: () => void,
  ): Promise<void> {
    let fileHandle: FileHandle | null = null;
    try {
      fileHandle = await open(apkPath, "r");
      const stats = await fileHandle.stat();
      if (!stats.isFile()) {
        throw new PalmoError({
          code: "INVALID_APK",
          message: `APK path is not a regular file: "${apkPath}".`,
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
      const code = getErrorCode(error);
      const detail = error instanceof Error ? error.message : String(error);
      if (code === "ENOENT") {
        throw new PalmoError({
          code: "APK_NOT_FOUND",
          message: `APK file not found: "${apkPath}".`,
          retryable: false,
        });
      }
      throw new PalmoError({
        code: "INVALID_APK",
        message: `Failed to open APK file "${apkPath}": ${detail}`,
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

    const abortController = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort(new Error("APK upload timed out"));
    }, remainingMs);

    let adb: AdbSessionLike | undefined;
    let sync: AdbSyncLike | undefined;

    try {
      adb = await this.#getOrCreateSession(serial, abortController.signal, totalTimeoutMs);
      this.#assertActiveSession(serial, adb);
      if (typeof adb.sync !== "function") {
        throw new PalmoError({
          code: "UNSUPPORTED_TRANSPORT",
          message: "ADB session does not support file sync for APK upload.",
          retryable: false,
        });
      }

      const syncPromise = adb.sync();
      void syncPromise.then(
        (lateSync) => {
          if (abortController.signal.aborted) {
            void lateSync.dispose().catch(() => undefined);
          }
        },
        () => undefined,
      );

      const openedSync = await waitOrAbort(syncPromise, abortController.signal);
      if (!openedSync.settled) {
        throw new PalmoError({
          code: "INSTALL_TIMEOUT",
          message: `APK upload timed out after ${totalTimeoutMs}ms while opening sync on device "${serial}".`,
          retryable: true,
        });
      }

      sync = openedSync.value;
      const activeSync = sync;
      const onAbort = (): void => {
        void activeSync.dispose().catch(() => undefined);
        void closeFile();
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });

      const readable = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const handle = fileHandle;
          if (abortController.signal.aborted || handle === null) {
            controller.close();
            return;
          }
          const buffer = new Uint8Array(APK_UPLOAD_CHUNK_BYTES);
          let bytesRead: number;
          try {
            ({ bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null));
          } catch (readError) {
            if (abortController.signal.aborted) {
              controller.close();
              return;
            }
            throw readError;
          }
          if (bytesRead === 0) {
            await closeFile();
            controller.close();
            return;
          }
          controller.enqueue(bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead));
        },
        async cancel() {
          await closeFile();
        },
      });

      markUploadStarted();
      const writePromise = activeSync.write({
        filename: remotePath,
        file: readable as unknown as AdbSyncWriteOptions["file"],
        permission: 0o644,
      });
      void writePromise.catch(() => undefined);

      try {
        const writeOutcome = await waitOrAbort(writePromise, abortController.signal);
        if (!writeOutcome.settled || timedOut) {
          throw new PalmoError({
            code: "INSTALL_TIMEOUT",
            message: `APK upload timed out after ${totalTimeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      if (adb !== undefined && isServerUnavailableError(error)) {
        await this.#evictSession(serial, adb);
      }
      if (timedOut) {
        throw new PalmoError({
          code: "INSTALL_TIMEOUT",
          message: `APK upload timed out after ${totalTimeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      await closeFile();
      if (sync !== undefined) {
        const activeSync = sync;
        const disposeBudgetMs = Math.min(
          DEFAULT_DISPOSE_TIMEOUT_MS,
          Math.max(1, Math.floor(totalTimeoutMs / 2)),
        );
        const disposed = await settleWithinTimeout(
          () => activeSync.dispose(),
          disposeBudgetMs,
        );
        if (!disposed && adb !== undefined) {
          if (this.#adbSessions.get(serial) === adb) {
            this.#adbSessions.delete(serial);
          }
          this.#shells.get(adb)?.close();
          void adb.close().catch(() => undefined);
        }
      }
    }
  }
}
