import { storagePathsOverlap, validateStoragePath } from "../adb/escape.js";
import { type GuardMode, isForceStrictEnforced } from "../guard/guard.js";
import { PalmoError } from "../types.js";
import {
  DEFAULT_ANALYZE_MIN_SIZE_MB,
  MAX_STORAGE_LIST_LIMIT,
  STRICT_PROTECTED_STORAGE_PATHS,
} from "./types.js";

export function validatePositiveLimit(limit: number | undefined, defaultValue: number): number {
  const value = limit ?? defaultValue;
  if (!Number.isInteger(value) || value < 1 || value > MAX_STORAGE_LIST_LIMIT) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Storage limit must be an integer between 1 and ${MAX_STORAGE_LIST_LIMIT}.`,
      retryable: false,
    });
  }
  return value;
}

export function validateMinSizeMb(minSizeMb: number | undefined): number {
  const value = minSizeMb ?? DEFAULT_ANALYZE_MIN_SIZE_MB;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "minSizeMb must be a finite number >= 0.",
      retryable: false,
    });
  }
  return value;
}

export function validateGuardMode(mode: GuardMode | undefined, env?: NodeJS.ProcessEnv): GuardMode {
  const resolved: GuardMode = mode ?? "strict";
  if (resolved !== "strict" && resolved !== "open") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid storage guardMode "${String(resolved)}". Expected "strict" or "open".`,
      retryable: false,
    });
  }
  if (resolved === "open" && isForceStrictEnforced(env)) {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message:
        'Storage guard blocked (FORCE_STRICT_ENFORCED): Guard mode "open" is disabled by PALMO_FORCE_STRICT.',
      retryable: false,
    });
  }
  return resolved;
}

export function getProtectedStorageMatch(normalizedPath: string): string | null {
  return (
    STRICT_PROTECTED_STORAGE_PATHS.find((protectedPath) =>
      storagePathsOverlap(normalizedPath, protectedPath),
    ) ?? null
  );
}

export function assertStorageMutationAllowed(
  rawPath: string,
  guardMode: GuardMode,
  env?: NodeJS.ProcessEnv,
): string {
  const resolvedMode = validateGuardMode(guardMode, env);
  const canonical = validateStoragePath(rawPath, { forMutation: true });

  if (resolvedMode === "strict") {
    const protectedMatch = getProtectedStorageMatch(canonical);
    if (protectedMatch !== null) {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Storage path "${canonical}" is protected in strict mode (matches protected path "${protectedMatch}").`,
        retryable: false,
      });
    }
  }

  return canonical;
}

export function sanitizeTrashBasename(normalizedPath: string): string {
  const lastSlash = normalizedPath.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
  const sanitized = base
    .replaceAll(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return sanitized.length > 0 && sanitized !== "." && sanitized !== ".." ? sanitized : "item";
}
