import { buildShellCommand } from "../adb/escape.js";
import type { AdbTransport, ShellExecOptions, ShellExecResult } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import { firstLine, probeStoragePath } from "./shell.js";
import type { StorageEntryKind } from "./types.js";

function getStorageSimpleCommandFailureDetail(res: ShellExecResult): string | null {
  if (res.truncated) {
    return "command output exceeded the safe buffer limit.";
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout);
    return detail.length > 0 ? `exit code ${res.exitCode}: ${detail}` : `exit code ${res.exitCode}`;
  }
  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    return firstLine(trimmedStderr);
  }
  const trimmedStdout = res.stdout.trim();
  if (trimmedStdout.length > 0) {
    return firstLine(trimmedStdout);
  }
  return null;
}

export async function ensureStorageDirectoryCreated(
  transport: AdbTransport,
  serial: string,
  dirPath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<void> {
  const mkdirRes = await transport.shell(
    serial,
    buildShellCommand(["mkdir", "-p", dirPath]),
    shellOpts,
  );
  const mkdirFailure = getStorageSimpleCommandFailureDetail(mkdirRes);
  if (mkdirFailure !== null) {
    throw new PalmoError({
      code: "STORAGE_STEP_FAILED",
      message: `Failed to create directory "${dirPath}": ${mkdirFailure}`,
      retryable: false,
    });
  }
  const verifiedKind = await probeStoragePath(transport, serial, dirPath, shellOpts);
  if (verifiedKind !== "dir") {
    throw new PalmoError({
      code: "STORAGE_STEP_FAILED",
      message: `Directory "${dirPath}" could not be confirmed after mkdir (observed=${verifiedKind}).`,
      retryable: false,
    });
  }
}

export async function confirmNoEffectForMoveOutcome(
  transport: AdbTransport,
  serial: string,
  sourcePath: string,
  destPath: string,
  expectedSourceKind: StorageEntryKind,
  outcomeKind: "symlink" | "missing_src" | "exists_dst" | "failed",
  shellOpts: ShellExecOptions | undefined,
): Promise<boolean> {
  try {
    switch (outcomeKind) {
      case "exists_dst": {
        // Pre-mv guard [ -e dst ] aborted before mv ran; verify source is still intact.
        const sourceKind = await probeStoragePath(transport, serial, sourcePath, shellOpts);
        return sourceKind === expectedSourceKind;
      }
      case "missing_src": {
        // Pre-mv guard [ ! -e src ] aborted before mv ran; verify destination is absent.
        const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
        return destKind === "missing";
      }
      case "symlink": {
        // Pre-mv guard [ -L ... ] aborted before mv ran; verify destination did not become a regular copy.
        const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
        return destKind === "missing" || destKind === "symlink";
      }
      case "failed": {
        // Actual mv failure or unconfirmed result: require BOTH intact source AND absent destination.
        const sourceKind = await probeStoragePath(transport, serial, sourcePath, shellOpts);
        const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
        return sourceKind === expectedSourceKind && destKind === "missing";
      }
    }
  } catch {
    return false;
  }
}
