import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { validateSafeHttpUrl } from "../adb/escape.js";
import { resolvePalmoDataDir } from "../paths.js";
import { PalmoError } from "../types.js";

export const UAD_CATALOG_URL =
  "https://raw.githubusercontent.com/Universal-Debloater-Alliance/universal-android-debloater-next-generation/main/resources/assets/uad_lists.json";

export const UAD_REMOVAL_TIERS = ["Recommended", "Advanced", "Expert", "Unsafe"] as const;

export type UadRemovalTier = (typeof UAD_REMOVAL_TIERS)[number];
export type EffectiveUadTier = UadRemovalTier | "Unlisted";

export interface UadPackageEntry {
  readonly list: string;
  readonly description: string;
  readonly dependencies: readonly string[];
  readonly neededBy: readonly string[];
  readonly labels: readonly string[];
  readonly removal: UadRemovalTier;
}

export interface UadCatalog {
  readonly path: string;
  readonly packages: Readonly<Record<string, UadPackageEntry>>;
  readonly packageCount: number;
}

export interface SyncUadCatalogOptions {
  readonly fetchImpl?: typeof fetch;
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SyncUadCatalogResult {
  readonly path: string;
  readonly url: string;
  readonly syncedAt: string;
  readonly packageCount: number;
  readonly tierCounts: Readonly<Record<UadRemovalTier, number>>;
}

const DEFAULT_SYNC_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CATALOG_BYTES = 15 * 1024 * 1024;
const UAD_PACKAGE_KEY_RE = /^[A-Za-z0-9._-]+$/;
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const UadRemovalTierSchema = z.enum(UAD_REMOVAL_TIERS);

export const UadPackageEntrySchema = z.object({
  list: z.string().min(1),
  description: z.string(),
  dependencies: z.array(z.string()).optional().default([]),
  neededBy: z.array(z.string()).optional().default([]),
  labels: z.array(z.string()).optional().default([]),
  removal: UadRemovalTierSchema,
});

const UadPackageKeySchema = z
  .string()
  .min(1)
  .max(255)
  .regex(UAD_PACKAGE_KEY_RE, "Invalid UAD-ng package key.")
  .refine((key) => !FORBIDDEN_OBJECT_KEYS.has(key), "Disallowed package key.");

export const UadCatalogSchema = z
  .record(UadPackageKeySchema, UadPackageEntrySchema)
  .refine(
    (entries) => Object.keys(entries).length > 0,
    "UAD-ng catalog must contain at least one package entry.",
  );

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "root";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
}

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return undefined;
}

export function getUadCatalogPath(dataDir?: string, env?: NodeJS.ProcessEnv): string {
  if (dataDir !== undefined && dataDir.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_PATH",
      message: "Data directory path cannot contain NUL bytes.",
      retryable: false,
    });
  }
  const resolvedDataDir =
    dataDir !== undefined ? path.resolve(dataDir) : resolvePalmoDataDir(env);
  return path.join(resolvedDataDir, "cache", "uad_lists.json");
}

export function lookupUadPackage(
  catalog: UadCatalog,
  packageName: string,
): UadPackageEntry | undefined {
  if (!Object.hasOwn(catalog.packages, packageName)) {
    return undefined;
  }
  return catalog.packages[packageName];
}

export function parseUadCatalogJson(
  raw: unknown,
  sourceLabel = "uad_lists.json",
): Readonly<Record<string, UadPackageEntry>> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PalmoError({
      code: "INVALID_UAD_CATALOG",
      message: `Invalid UAD-ng catalog (${sourceLabel}): expected a JSON object mapping package names to entries.`,
      retryable: false,
    });
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new PalmoError({
        code: "INVALID_UAD_CATALOG",
        message: `Invalid UAD-ng catalog (${sourceLabel}): disallowed key "${key}".`,
        retryable: false,
      });
    }
  }

  const parsed = UadCatalogSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PalmoError({
      code: "INVALID_UAD_CATALOG",
      message: `Invalid UAD-ng catalog (${sourceLabel}): ${formatZodIssues(parsed.error)}`,
      retryable: false,
    });
  }

  const packages: Record<string, UadPackageEntry> = {};
  for (const [pkg, entry] of Object.entries(parsed.data)) {
    packages[pkg] = {
      list: entry.list,
      description: entry.description,
      dependencies: [...entry.dependencies],
      neededBy: [...entry.neededBy],
      labels: [...entry.labels],
      removal: entry.removal,
    };
  }

  return packages;
}

function countByTier(
  packages: Readonly<Record<string, UadPackageEntry>>,
): Readonly<Record<UadRemovalTier, number>> {
  const counts: Record<UadRemovalTier, number> = {
    Recommended: 0,
    Advanced: 0,
    Expert: 0,
    Unsafe: 0,
  };

  for (const entry of Object.values(packages)) {
    counts[entry.removal] += 1;
  }

  return counts;
}

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = response.headers?.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      throw new PalmoError({
        code: "INVALID_UAD_CATALOG",
        message: `UAD-ng catalog payload (${declaredBytes} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        retryable: false,
      });
    }
  }

  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const chunks: string[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value === undefined || value.byteLength === 0) {
          continue;
        }
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new PalmoError({
            code: "INVALID_UAD_CATALOG",
            message: `UAD-ng catalog payload exceeded maximum allowed size (${maxBytes} bytes).`,
            retryable: false,
          });
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail.length > 0) {
        chunks.push(tail);
      }
      return chunks.join("");
    } finally {
      reader.releaseLock();
    }
  }

  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new PalmoError({
      code: "INVALID_UAD_CATALOG",
      message: `UAD-ng catalog payload exceeded maximum allowed size (${maxBytes} bytes).`,
      retryable: false,
    });
  }
  return text;
}

export async function syncUadCatalog(
  dataDir?: string,
  opts: SyncUadCatalogOptions = {},
): Promise<SyncUadCatalogResult> {
  const targetUrl = validateSafeHttpUrl(opts.url ?? UAD_CATALOG_URL);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UAD sync timeoutMs: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }

  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UAD sync maxBytes: ${String(maxBytes)}.`,
      retryable: false,
    });
  }

  const targetPath = getUadCatalogPath(dataDir, opts.env);
  const cacheDir = path.dirname(targetPath);

  const abortController = new AbortController();
  const timer = setTimeout(() => {
    abortController.abort(new Error("UAD-ng catalog download timed out"));
  }, timeoutMs);

  let rawText: string;
  try {
    let response: Response;
    try {
      response = await fetchImpl(targetUrl, {
        method: "GET",
        headers: {
          accept: "application/json",
        },
        signal: abortController.signal,
      });
    } catch (error) {
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "UAD_SYNC_FAILED",
        message: `Failed to download UAD-ng catalog from "${targetUrl}": ${detail}`,
        retryable: true,
      });
    }

    if (!response.ok) {
      throw new PalmoError({
        code: "UAD_SYNC_FAILED",
        message: `Failed to download UAD-ng catalog from "${targetUrl}" (HTTP ${response.status}).`,
        retryable: response.status >= 500 || response.status === 429,
      });
    }

    try {
      rawText = await readResponseTextWithLimit(response, maxBytes);
    } catch (error) {
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "UAD_SYNC_FAILED",
        message: `Failed while reading UAD-ng catalog response: ${detail}`,
        retryable: true,
      });
    }
  } finally {
    clearTimeout(timer);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_UAD_CATALOG",
      message: `Downloaded UAD-ng catalog contains malformed JSON: ${detail}`,
      retryable: false,
    });
  }

  const packages = parseUadCatalogJson(parsedJson, targetUrl);
  const serialized = `${JSON.stringify(packages, null, 2)}\n`;
  const tmpPath = path.join(
    cacheDir,
    `.uad_lists.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );

  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(tmpPath, serialized, { encoding: "utf8", flag: "wx" });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UAD_IO_ERROR",
      message: `Failed to save UAD-ng catalog to "${targetPath}": ${detail}`,
      retryable: false,
    });
  }

  return {
    path: targetPath,
    url: targetUrl,
    syncedAt: new Date().toISOString(),
    packageCount: Object.keys(packages).length,
    tierCounts: countByTier(packages),
  };
}

export async function loadUadCatalog(
  dataDir?: string,
  env?: NodeJS.ProcessEnv,
): Promise<UadCatalog> {
  const targetPath = getUadCatalogPath(dataDir, env);

  let rawText: string;
  try {
    rawText = await readFile(targetPath, "utf8");
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      throw new PalmoError({
        code: "UAD_CATALOG_MISSING",
        message: `UAD-ng catalog not found at "${targetPath}". Run "palmo uad sync" first.`,
        retryable: false,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "UAD_IO_ERROR",
      message: `Failed to read UAD-ng catalog at "${targetPath}": ${detail}`,
      retryable: false,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_UAD_CATALOG",
      message: `Cached UAD-ng catalog at "${targetPath}" contains malformed JSON: ${detail}`,
      retryable: false,
    });
  }

  const packages = parseUadCatalogJson(parsedJson, targetPath);

  return {
    path: targetPath,
    packages,
    packageCount: Object.keys(packages).length,
  };
}
