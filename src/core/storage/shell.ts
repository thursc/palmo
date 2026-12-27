import {
  buildStorageProbeCommand,
  normalizeStoragePath,
  parseStorageProbeKind,
  type StorageProbeKind,
} from "../adb/escape.js";
import type { AdbTransport, ShellExecOptions, ShellExecResult } from "../adb/transport.js";
import { PalmoError } from "../types.js";

const PERMISSION_WARNING_RE = /permission denied|operation not permitted/i;
const FATAL_SHELL_ERROR_RE =
  /not found|inaccessible or not found|no such file or directory|invalid option|unknown option|bad option|unrecognized option|syntax error|usage:/i;

export function firstLine(text: string): string {
  const trimmed = text.trim();
  const line = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : trimmed;
}

export function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
}

export function buildConcurrentShellOptions(timeoutMs: number | undefined): ShellExecOptions {
  return timeoutMs !== undefined
    ? { timeoutMs, allowConcurrent: true }
    : { allowConcurrent: true };
}

export function callShellSafely(
  transport: AdbTransport,
  serial: string,
  command: string | readonly string[],
  options?: ShellExecOptions,
): Promise<ShellExecResult> {
  try {
    return Promise.resolve(transport.shell(serial, command, options));
  } catch (error) {
    return Promise.reject(error);
  }
}

export function normalizeShellOutputPath(rawPath: string): string | null {
  if (rawPath.length === 0) {
    return null;
  }
  try {
    return normalizeStoragePath(rawPath);
  } catch {
    return null;
  }
}

function isOnlyPermissionWarningStderr(stderr: string): boolean {
  const lines = stderr
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return false;
  }
  return lines.every(
    (line) => PERMISSION_WARNING_RE.test(line) && !FATAL_SHELL_ERROR_RE.test(line),
  );
}

export async function probeStoragePath(
  transport: AdbTransport,
  serial: string,
  normalizedPath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<StorageProbeKind> {
  const cmd = buildStorageProbeCommand(normalizedPath);
  const res = await transport.shell(serial, cmd, shellOpts);
  if (res.truncated) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": command output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": ${detail}`,
      retryable: false,
    });
  }
  const kind = parseStorageProbeKind(res.stdout);
  if (kind === null) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || "unrecognized probe response";
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": ${detail}`,
      retryable: false,
    });
  }
  return kind;
}

export function assertReadOnlyScanResult(res: ShellExecResult, label: string): void {
  if (res.truncated) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }

  const trimmedStderr = res.stderr.trim();
  const permissionOnlyStderr =
    trimmedStderr.length > 0 && isOnlyPermissionWarningStderr(trimmedStderr);

  if (trimmedStderr.length > 0 && !permissionOnlyStderr) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} failed: ${firstLine(trimmedStderr)}`,
      retryable: false,
    });
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    // On Android 11-16, du/find under /sdcard may exit 1 after emitting permission-denied
    // warnings on restricted subdirectories while still returning valid scan data on stdout.
    if (permissionOnlyStderr) {
      return;
    }
    const detail = firstLine(trimmedStderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} failed: ${detail}`,
      retryable: false,
    });
  }
}
