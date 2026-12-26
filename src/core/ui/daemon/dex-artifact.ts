import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, readFile, stat, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";

import { resolveUiDaemonCachePath } from "../../paths.js";
import { PalmoError } from "../../types.js";
import { MAX_UI_DAEMON_DEX_BYTES, type VerifiedUiDaemonDex } from "./types.js";

export const UPLOAD_CHUNK_BYTES = 64 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SHA256_SIDECAR_LINE_RE = /^([0-9a-fA-F]{64})(?:\s+\S.*)?$/;

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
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
