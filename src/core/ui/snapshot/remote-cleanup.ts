import { buildShellCommand } from "../../adb/escape.js";
import type { AdbTransport, ShellExecResult } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";

const DEFAULT_UI_CLEANUP_TIMEOUT_MS = 10_000;

export function firstNonEmptyLine(text: string): string | null {
  const line = text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? null;
}

function sanitizeCleanupReason(raw: string): string {
  const line = firstNonEmptyLine(raw) ?? "unknown error";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export function reportCleanupWarning(
  warning: string,
  onCleanupWarning?: (warning: string) => void,
): void {
  if (onCleanupWarning !== undefined) {
    onCleanupWarning(warning);
    return;
  }
  process.stderr.write(`[palmo] warning: ${warning}\n`);
}

function describeCleanupError(error: unknown): string {
  return error instanceof PalmoError
    ? error.code
    : sanitizeCleanupReason(error instanceof Error ? error.message : String(error));
}

/** Never includes `stdout` or UI XML content. */
function describeCleanupExit(exitCode: number, stderr: string): string {
  const stderrLine = firstNonEmptyLine(stderr);
  return stderrLine !== null
    ? `exit code ${exitCode}: ${sanitizeCleanupReason(stderrLine)}`
    : `exit code ${exitCode}`;
}

/**
 * Removal of the temporary UI XML. The first call to the returned function starts it; later calls
 * share its outcome. Resolves to a warning on failure and never rejects.
 */
export function createRemoteXmlCleanup(
  transport: AdbTransport,
  serial: string,
  remotePath: string,
): (allowConcurrent?: boolean) => Promise<string | undefined> {
  const target = `temporary UI XML "${remotePath}" on device "${serial}"`;
  const failed = (detail: string): string => `Failed to remove ${target} (${detail}).`;
  const inspect = (result: ShellExecResult): string | undefined => {
    if (result.truncated) {
      return `Failed to confirm removal of ${target} (cleanup output truncated).`;
    }
    return result.exitCode !== null && result.exitCode !== 0
      ? failed(describeCleanupExit(result.exitCode, result.stderr))
      : undefined;
  };
  const onError = (error: unknown): string => failed(describeCleanupError(error));

  const remove = (allowConcurrent: boolean): Promise<string | undefined> => {
    const command = buildShellCommand(["rm", "-f", remotePath]);
    try {
      return Promise.resolve(
        transport.shell(serial, command, {
          timeoutMs: DEFAULT_UI_CLEANUP_TIMEOUT_MS,
          ...(allowConcurrent ? { allowConcurrent: true } : {}),
        }),
      ).then(inspect, onError);
    } catch (error) {
      return Promise.resolve(onError(error));
    }
  };

  let pending: Promise<string | undefined> | undefined;
  return (allowConcurrent = false) => {
    pending ??= remove(allowConcurrent);
    return pending;
  };
}
