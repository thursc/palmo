import type { ShellExecOptions, ShellExecResult } from "../adb/transport.js";
import { PalmoError } from "../types.js";

export const ANDROID_FAILURE_LINE_RE =
  /^(?:Error:|Failure\b|Exception\b|SecurityException\b|Permission Denial|Permission denied|Operation not permitted|Unknown package:|Unknown operation|Unknown bucket|No UID for|Invalid\b|Usage:|Can't find service:|Killed|Aborted|Segmentation fault|sh:)/im;
export const ANDROID_EXCEPTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|IllegalStateException|RemoteException|Permission Denial|Permission denied|Operation not permitted|inaccessible or not found|No such file or directory|not installed for user)\b/i;

export function firstLine(text: string): string {
  const trimmed = text.trim();
  const line = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : trimmed;
}

export function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
}

export function assertReadShellOk(res: ShellExecResult, actionLabel: string): void {
  if (res.truncated) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `${actionLabel} output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `${actionLabel} failed: ${detail}`,
      retryable: false,
    });
  }
  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `${actionLabel} failed: ${firstLine(trimmedStderr)}`,
      retryable: false,
    });
  }
}
