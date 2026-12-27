import { randomBytes } from "node:crypto";
import { PalmoError } from "../../types.js";
import { buildShellCommand } from "../escape.js";
import type {
  AdbDeviceSummary,
  AdbSessionLike,
  ShellExecOptions,
  ShellExecResult,
  ShellBinaryResult,
  InstallApkOptions,
  AdbTransport,
  TangoAdbTransportOptions,
} from "./types.js";
import { SerialQueue } from "./serial-queue.js";
import { parseGetPropOutput } from "./device-resolution.js";
import { AdbServer } from "./server.js";
import { AdbSessions } from "./sessions.js";
import { execShellBinaryAttempt } from "./binary-shell.js";
import { uploadApkAttempt } from "./sync.js";

const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BINARY_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROP_KEY_RE = /^[A-Za-z0-9_.-]{1,128}$/;

export class TangoAdbTransport implements AdbTransport {
  readonly #server: AdbServer;
  readonly #sessions: AdbSessions;
  readonly #queue = new SerialQueue();

  constructor(options: TangoAdbTransportOptions = {}) {
    this.#server = new AdbServer(options);
    this.#sessions = new AdbSessions(this.#server.client);
  }

  enqueue<T>(serial: string, task: () => Promise<T>): Promise<T> {
    return this.#queue.enqueue(serial, task);
  }

  async listDevices(): Promise<readonly AdbDeviceSummary[]> {
    return this.#server.listDevices();
  }

  async shell(
    serial: string,
    command: string | readonly string[],
    options: ShellExecOptions = {},
  ): Promise<ShellExecResult> {
    const persistent = this.#server.persistentShell && (!options.allowConcurrent || options.preferPersistent === true);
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
    const timeoutMs = options.timeoutMs ?? this.#server.defaultShellTimeoutMs;
    const maxOutputBytes = options.maxOutputBytes ?? this.#server.defaultMaxOutputBytes;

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
        this.#server.withBootstrap(
          () => this.#sessions.execShellAttempt(serial, commandString, timeoutMs, maxOutputBytes, persistent),
          serial,
          () => this.#sessions.evictCached(serial),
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
    const timeoutMs = options.timeoutMs ?? this.#server.defaultShellTimeoutMs;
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
      this.#server.withBootstrap(
        () => execShellBinaryAttempt(this.#sessions, serial, commandString, timeoutMs, maxOutputBytes),
        serial,
        () => this.#sessions.evictCached(serial),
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
    const maxOutputBytes = options.maxOutputBytes ?? this.#server.defaultMaxOutputBytes;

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
        await this.#server.withBootstrap(
          async () => {
            const remainingMs = deadline - Date.now();
            if (remainingMs <= 0) {
              throw new PalmoError({
                code: "INSTALL_TIMEOUT",
                message: `APK installation timed out after ${timeoutMs}ms on device "${serial}".`,
                retryable: true,
              });
            }

            await uploadApkAttempt(
              this.#sessions,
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
          () => this.#sessions.evictCached(serial),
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
    return this.#server.openAdbSession(serial, options);
  }

  async close(): Promise<void> {
    return this.#sessions.close();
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
}
