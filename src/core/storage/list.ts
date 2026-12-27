import { buildShellCommand, normalizeStoragePath, STORAGE_ROOT } from "../adb/escape.js";
import { type AdbTransport, resolveDevice } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import { parseListStorageOutput } from "./parsers.js";
import { validatePositiveLimit } from "./policy.js";
import { assertReadOnlyScanResult, buildShellOptions, probeStoragePath } from "./shell.js";
import { DEFAULT_LIST_LIMIT, type ListStorageOptions, type StorageListResult } from "./types.js";

export async function listStorage(
  transport: AdbTransport,
  opts: ListStorageOptions = {},
): Promise<StorageListResult> {
  const targetPath = normalizeStoragePath(opts.path ?? STORAGE_ROOT);
  const limit = validatePositiveLimit(opts.limit, DEFAULT_LIST_LIMIT);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const targetKind = await probeStoragePath(transport, device.serial, targetPath, shellOpts);
    if (targetKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to list symlink path "${targetPath}".`,
        retryable: false,
      });
    }
    if (targetKind === "missing") {
      throw new PalmoError({
        code: "STORAGE_NOT_FOUND",
        message: `Storage path "${targetPath}" does not exist.`,
        retryable: false,
      });
    }
    if (targetKind !== "dir") {
      throw new PalmoError({
        code: "STORAGE_NOT_DIRECTORY",
        message: `Storage path "${targetPath}" is not a directory.`,
        retryable: false,
      });
    }

    const listCmd = buildShellCommand([
      "find",
      "-H",
      targetPath,
      "-mindepth",
      "1",
      "-maxdepth",
      "1",
      "-exec",
      "stat",
      "-c",
      "%F|%s|%Y|%n",
      "{}",
      "+",
    ]);
    const listRes = await transport.shell(device.serial, listCmd, shellOpts);
    assertReadOnlyScanResult(listRes, `list "${targetPath}"`);

    const parsed = parseListStorageOutput(listRes.stdout, targetPath, limit);
    return {
      serial: device.serial,
      path: targetPath,
      limit,
      count: parsed.entries.length,
      truncated: parsed.truncated,
      entries: parsed.entries,
    };
  });
}
