import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AdbServerClient } from "@yume-chan/adb";
import { AdbServerNodeTcpConnector } from "@yume-chan/adb-server-node-tcp";
import { PalmoError } from "../../types.js";
import type {
  AdbDeviceSummary,
  AdbSessionLike,
  AdbServerClientLike,
  TangoAdbTransportOptions,
} from "./types.js";
import { toDeviceSummary } from "./device-resolution.js";
import { isConnectionRefusedError, mapAdbError } from "./errors.js";
import { DEFAULT_DISPOSE_TIMEOUT_MS, waitOrAbort, settleWithinTimeout } from "./streams.js";

const execFileAsync = promisify(execFile);

const DEFAULT_ADB_HOST = "127.0.0.1";
const DEFAULT_ADB_PORT = 5037;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 15_000;
const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const ALL_DEVICE_STATES: readonly AdbServerClient.ConnectionState[] = [
  "device",
  "unauthorized",
  "offline",
];

async function defaultStartServer(adbBin: string, timeoutMs: number): Promise<void> {
  await execFileAsync(adbBin, ["start-server"], {
    windowsHide: true,
    timeout: timeoutMs,
  });
}

export class AdbServer {
  readonly #host: string;
  readonly #port: number;
  readonly #adbPath: string;
  readonly #bootstrapTimeoutMs: number;
  readonly #listDevicesTimeoutMs: number;
  readonly defaultShellTimeoutMs: number;
  readonly defaultMaxOutputBytes: number;
  readonly client: AdbServerClientLike;
  readonly #adbServerClient?: AdbServerClient;
  readonly #startServer: (adbBin: string, timeoutMs: number) => Promise<void>;
  readonly persistentShell: boolean;
  #bootstrapPromise: Promise<void> | null = null;

  constructor(options: TangoAdbTransportOptions = {}) {
    const env = options.env ?? process.env;
    this.persistentShell = options.persistentShell !== false &&
      !/^(off|0|false)$/i.test(env.PALMO_PERSISTENT_SHELL?.trim() ?? "");
    this.#host = options.host ?? DEFAULT_ADB_HOST;
    this.#port = options.port ?? DEFAULT_ADB_PORT;
    const envAdbPath = env.PALMO_ADB_PATH?.trim();
    this.#adbPath =
      options.adbPath ?? (envAdbPath !== undefined && envAdbPath.length > 0 ? envAdbPath : "adb");
    this.#bootstrapTimeoutMs = options.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS;
    this.defaultShellTimeoutMs = options.defaultShellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
    this.#listDevicesTimeoutMs = options.listDevicesTimeoutMs ?? this.defaultShellTimeoutMs;
    if (!Number.isFinite(this.#listDevicesTimeoutMs) || this.#listDevicesTimeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid listDevicesTimeoutMs: ${String(this.#listDevicesTimeoutMs)}.`,
        retryable: false,
      });
    }
    this.defaultMaxOutputBytes = options.defaultMaxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#startServer = options.startServer ?? defaultStartServer;

    if (options.client !== undefined) {
      this.client = options.client;
    } else {
      const connector =
        options.connector ??
        new AdbServerNodeTcpConnector({
          host: this.#host,
          port: this.#port,
        });
      this.#adbServerClient = new AdbServerClient(connector);
      this.client = this.#adbServerClient;
    }
  }

  async listDevices(): Promise<readonly AdbDeviceSummary[]> {
    const devices = await this.withBootstrap(() => this.#getDevicesWithTimeout());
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

      const devicesPromise = this.client.getDevices(ALL_DEVICE_STATES);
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

    const timeoutMs = options.timeoutMs ?? this.defaultShellTimeoutMs;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid ADB session timeoutMs: ${String(timeoutMs)}.`,
        retryable: false,
      });
    }

    return this.withBootstrap(async () => {
      const abortController = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        abortController.abort(new Error("Opening ADB session timed out"));
      }, timeoutMs);

      try {
        const sessionPromise = this.client.createAdb({ serial });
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

  async withBootstrap<T>(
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
}
