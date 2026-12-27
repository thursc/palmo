import { randomBytes } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { validateSafeHttpUrl } from "../../adb/escape.js";
import {
  SCRCPY_SERVER_FILENAME,
  SCRCPY_SERVER_VERSION,
  resolveScrcpyServerCachePath,
} from "../../paths.js";
import { PalmoError } from "../../types.js";
import {
  SCRCPY_SERVER_URL,
  SCRCPY_SERVER_SHA256,
  DEFAULT_SCRCPY_SYNC_TIMEOUT_MS,
  DEFAULT_SCRCPY_SYNC_MAX_BYTES,
  type SyncScrcpyServerOptions,
  type SyncScrcpyServerResult,
} from "./types.js";
import {
  assertTargetPathRegularOrMissing,
  hashExistingRegularFile,
} from "./server-files.js";
import {
  raceWithAbort,
  cancelStreamBestEffort,
  readResponseBytesWithLimitAndSha256,
} from "./download.js";

const MAX_SCRCPY_SYNC_REDIRECTS = 5;

const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const WHITESPACE_RE = /\s/;

function validateHttpsUrl(rawUrl: string): string {
  const validated = validateSafeHttpUrl(rawUrl);
  const parsed = new URL(validated);
  if (parsed.protocol !== "https:") {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Only https:// URLs are permitted for scrcpy-server downloads: "${rawUrl}".`,
      retryable: false,
    });
  }
  return validated;
}

function normalizeExpectedSha256(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(normalized)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid expectedSha256 value: expected a 64-character hex SHA-256 digest.`,
      retryable: false,
    });
  }
  return normalized;
}

function hasDisallowedLocationChars(value: string): boolean {
  if (WHITESPACE_RE.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function resolveHttpsRedirectTarget(currentUrl: string, rawLocation: string): string {
  const trimmed = rawLocation.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 4096 ||
    hasDisallowedLocationChars(trimmed)
  ) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Disallowed or malformed redirect Location from "${currentUrl}".`,
      retryable: false,
    });
  }

  let resolvedHref: string;
  try {
    resolvedHref = new URL(trimmed, currentUrl).href;
  } catch {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Malformed redirect Location "${trimmed}" from "${currentUrl}".`,
      retryable: false,
    });
  }

  return validateHttpsUrl(resolvedHref);
}
function resolveSyncOptions(options: SyncScrcpyServerOptions) {
  const targetUrl = validateHttpsUrl(options.url ?? SCRCPY_SERVER_URL);
  const expectedSha256 = normalizeExpectedSha256(
    options.expectedSha256 ?? SCRCPY_SERVER_SHA256,
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCRCPY_SYNC_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_SCRCPY_SYNC_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid scrcpy sync timeoutMs: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }

  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid scrcpy sync maxBytes: ${String(maxBytes)}.`,
      retryable: false,
    });
  }

  const targetPath = resolveScrcpyServerCachePath(
    options.dataDir !== undefined ? options.dataDir : options.env,
  );
  return { targetUrl, expectedSha256, timeoutMs, maxBytes, fetchImpl, targetPath };
}

export async function syncScrcpyServer(
  options: SyncScrcpyServerOptions = {},
): Promise<SyncScrcpyServerResult> {
  const { targetUrl, expectedSha256, timeoutMs, maxBytes, fetchImpl, targetPath } =
    resolveSyncOptions(options);

  const existingInfo = await assertTargetPathRegularOrMissing(targetPath);
  if (
    existingInfo.exists &&
    options.force !== true &&
    existingInfo.size > 0 &&
    existingInfo.size <= maxBytes
  ) {
    const hashed = await hashExistingRegularFile(targetPath, maxBytes);
    if (hashed !== null && hashed.sha256 === expectedSha256) {
      return {
        path: targetPath,
        url: targetUrl,
        version: SCRCPY_SERVER_VERSION,
        sha256: hashed.sha256,
        sizeBytes: hashed.sizeBytes,
        alreadyUpToDate: true,
        syncedAt: new Date().toISOString(),
      };
    }
  }

  const abortController = new AbortController();
  const timer = setTimeout(() => {
    abortController.abort(new Error("scrcpy-server download timed out"));
  }, timeoutMs);

  let downloaded: { readonly bytes: Uint8Array; readonly sha256: string };
  try {
    let currentUrl = targetUrl;
    let response: Response;

    for (let redirectCount = 0; ; redirectCount += 1) {
      try {
        response = await raceWithAbort(
          fetchImpl(currentUrl, {
            method: "GET",
            headers: {
              accept: "application/octet-stream",
            },
            redirect: "manual",
            signal: abortController.signal,
          }),
          abortController.signal,
        );
      } catch (error) {
        if (error instanceof PalmoError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new PalmoError({
          code: "SCRCPY_SYNC_FAILED",
          message: `Failed to download scrcpy-server from "${currentUrl}": ${detail}`,
          retryable: true,
        });
      }

      if (typeof response.url === "string" && response.url.length > 0) {
        try {
          validateHttpsUrl(response.url);
        } catch (error) {
          cancelStreamBestEffort(response.body);
          throw error;
        }
      }

      if (REDIRECT_STATUS_CODES.has(response.status)) {
        cancelStreamBestEffort(response.body);
        if (redirectCount >= MAX_SCRCPY_SYNC_REDIRECTS) {
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `Too many redirects while downloading scrcpy-server (limit: ${MAX_SCRCPY_SYNC_REDIRECTS}).`,
            retryable: false,
          });
        }
        const rawLocation = response.headers?.get("location");
        if (rawLocation === null || rawLocation === undefined || rawLocation.trim().length === 0) {
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `Redirect response (HTTP ${response.status}) from "${currentUrl}" is missing a Location header.`,
            retryable: false,
          });
        }
        currentUrl = resolveHttpsRedirectTarget(currentUrl, rawLocation);
        continue;
      }

      break;
    }

    if (!response.ok) {
      cancelStreamBestEffort(response.body);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `Failed to download scrcpy-server from "${currentUrl}" (HTTP ${response.status}).`,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    try {
      downloaded = await readResponseBytesWithLimitAndSha256(
        response,
        maxBytes,
        abortController.signal,
      );
    } catch (error) {
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `Failed while reading scrcpy-server response: ${detail}`,
        retryable: true,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  if (downloaded.sha256 !== expectedSha256) {
    throw new PalmoError({
      code: "SCRCPY_CHECKSUM_MISMATCH",
      message: `SHA-256 checksum mismatch for scrcpy-server: expected ${expectedSha256}, got ${downloaded.sha256}. File was not written.`,
      retryable: false,
    });
  }

  return saveVerifiedServer(targetPath, targetUrl, downloaded);
}

async function saveVerifiedServer(
  targetPath: string,
  targetUrl: string,
  downloaded: { readonly bytes: Uint8Array; readonly sha256: string },
): Promise<SyncScrcpyServerResult> {
  const binDir = dirname(targetPath);
  const tmpPath = join(
    binDir,
    `.${SCRCPY_SERVER_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  let renamed = false;
  try {
    await mkdir(binDir, { recursive: true });
    await assertTargetPathRegularOrMissing(targetPath);
    await writeFile(tmpPath, downloaded.bytes, { flag: "wx", mode: 0o644 });
    await rename(tmpPath, targetPath);
    renamed = true;
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "SCRCPY_IO_ERROR",
      message: `Failed to save scrcpy-server to "${targetPath}": ${detail}`,
      retryable: false,
    });
  } finally {
    if (!renamed) {
      await unlink(tmpPath).catch(() => undefined);
    }
  }

  return {
    path: targetPath,
    url: targetUrl,
    version: SCRCPY_SERVER_VERSION,
    sha256: downloaded.sha256,
    sizeBytes: downloaded.bytes.byteLength,
    alreadyUpToDate: false,
    syncedAt: new Date().toISOString(),
  };
}
