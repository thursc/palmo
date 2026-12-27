import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, stat, type FileHandle } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { resolveScrcpyServerCachePath } from "../../paths.js";
import { PalmoError } from "../../types.js";
import { DEFAULT_SCRCPY_SERVER_VERSION } from "./types.js";
import { getErrorCode } from "./runtime.js";
import { SERVER_UPLOAD_CHUNK_BYTES } from "./protocol.js";

const SCRCPY_VERSION_IN_NAME_RE = /(?:^|[-_v])(3\.\d+(?:\.\d+)?)(?:\.jar)?$/i;

export function detectScrcpyServerVersion(serverPath: string): string {
  const name = basename(serverPath.trim());
  const match = SCRCPY_VERSION_IN_NAME_RE.exec(name);
  const detected = match?.[1];
  return detected !== undefined && detected.length > 0
    ? detected
    : DEFAULT_SCRCPY_SERVER_VERSION;
}

async function validateExplicitScrcpyServerPath(raw: string): Promise<string | null> {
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

export async function resolveScrcpyServerPath(options: {
  readonly serverPath?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
} = {}): Promise<string | null> {
  if (options.serverPath !== undefined) {
    return validateExplicitScrcpyServerPath(options.serverPath);
  }

  const env = options.env ?? process.env;
  const envOverride = env.PALMO_SCRCPY_SERVER_PATH;
  if (envOverride !== undefined && envOverride.trim().length > 0) {
    return validateExplicitScrcpyServerPath(envOverride);
  }

  let cachePath: string;
  try {
    cachePath =
      options.dataDir !== undefined
        ? resolveScrcpyServerCachePath(options.dataDir)
        : resolveScrcpyServerCachePath(env);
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

export async function assertTargetPathRegularOrMissing(targetPath: string): Promise<{
  readonly exists: boolean;
  readonly size: number;
}> {
  try {
    const existingStats = await lstat(targetPath);
    if (existingStats.isSymbolicLink() || !existingStats.isFile()) {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to use or overwrite non-regular file at "${targetPath}". Remove it manually and retry.`,
        retryable: false,
      });
    }
    return { exists: true, size: existingStats.size };
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    if (getErrorCode(error) === "ENOENT") {
      return { exists: false, size: 0 };
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to inspect scrcpy-server target path "${targetPath}": ${detail}`,
      retryable: false,
    });
  }
}

export async function hashExistingRegularFile(
  targetPath: string,
  maxBytes: number,
): Promise<{ readonly sha256: string; readonly sizeBytes: number } | null> {
  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  let handle: FileHandle | undefined;
  try {
    handle = await open(targetPath, fsConstants.O_RDONLY | noFollowFlag);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to read non-regular file at "${targetPath}".`,
        retryable: false,
      });
    }
    if (stats.size <= 0 || stats.size > maxBytes) {
      return null;
    }

    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(Math.min(SERVER_UPLOAD_CHUNK_BYTES, stats.size));
    let totalBytes = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        return null;
      }
      hash.update(buffer.subarray(0, bytesRead));
    }

    if (totalBytes <= 0) {
      return null;
    }
    return {
      sha256: hash.digest("hex"),
      sizeBytes: totalBytes,
    };
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const code = getErrorCode(error);
    if (code === "ENOENT") {
      return null;
    }
    if (code === "ELOOP") {
      throw new PalmoError({
        code: "SCRCPY_IO_ERROR",
        message: `Refusing to use or overwrite symbolic link at "${targetPath}". Remove it manually and retry.`,
        retryable: false,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to read existing scrcpy-server at "${targetPath}": ${detail}`,
      retryable: false,
    });
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}
