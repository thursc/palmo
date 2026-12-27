import { readFile } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";
import type { z } from "zod";

import type { GuardMode } from "../guard/guard.js";
import { normalizeAppopCommandName } from "../history/history.js";
import { PalmoError } from "../types.js";
import { FORBIDDEN_OBJECT_KEYS, ProfileSchema } from "./schema.js";
import { SETTING_NAMESPACES } from "./settings-state.js";
import type {
  DeviceProfile,
  ProfileAppopRule,
  ProfilePackages,
  ProfileSettings,
  ProfileStandbyBucketRule,
} from "./types.js";

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 6)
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

function copySafeRecord(
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (input === undefined) {
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (!FORBIDDEN_OBJECT_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function dedupeStrings(values: readonly string[] | undefined): readonly string[] {
  if (values === undefined || values.length === 0) {
    return [];
  }
  return [...new Set(values)];
}

function dedupeAppops(
  rules: readonly ProfileAppopRule[] | undefined,
): readonly ProfileAppopRule[] {
  if (rules === undefined || rules.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: ProfileAppopRule[] = [];
  for (const rule of rules) {
    const canonicalOp = normalizeAppopCommandName(rule.op);
    const key = `${rule.packageName}:${canonicalOp}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({ packageName: rule.packageName, op: canonicalOp, mode: rule.mode });
  }
  return result;
}

function dedupeStandbyBuckets(
  rules: readonly ProfileStandbyBucketRule[] | undefined,
): readonly ProfileStandbyBucketRule[] {
  if (rules === undefined || rules.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const result: ProfileStandbyBucketRule[] = [];
  for (const rule of rules) {
    if (seen.has(rule.packageName)) {
      continue;
    }
    seen.add(rule.packageName);
    result.push({ packageName: rule.packageName, bucket: rule.bucket });
  }
  return result;
}

function assertNoForbiddenKeysInSettings(raw: unknown, sourceLabel: string): void {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return;
  }
  const rawObj = raw as Record<string, unknown>;
  const settings = rawObj["settings"];
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    return;
  }
  const settingsObj = settings as Record<string, unknown>;
  for (const ns of SETTING_NAMESPACES) {
    const nsMap = settingsObj[ns];
    if (typeof nsMap !== "object" || nsMap === null || Array.isArray(nsMap)) {
      continue;
    }
    for (const key of Object.keys(nsMap)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new PalmoError({
          code: "INVALID_PROFILE",
          message: `Invalid profile (${sourceLabel}): disallowed setting key "${key}" in settings.${ns}.`,
          retryable: false,
        });
      }
    }
  }
}

export function parseProfile(raw: unknown, sourceLabel = "profile"): DeviceProfile {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new PalmoError({
      code: "INVALID_PROFILE",
      message: `Invalid profile (${sourceLabel}): expected a YAML mapping object.`,
      retryable: false,
    });
  }

  assertNoForbiddenKeysInSettings(raw, sourceLabel);

  const parsed = ProfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new PalmoError({
      code: "INVALID_PROFILE",
      message: `Invalid profile (${sourceLabel}): ${formatZodIssues(parsed.error)}`,
      retryable: false,
    });
  }

  const normalized: {
    name: string;
    description?: string;
    guardMode: GuardMode;
    lockUiByDefault?: boolean;
    packages: ProfilePackages;
    settings: ProfileSettings;
    appops: readonly ProfileAppopRule[];
    standbyBuckets: readonly ProfileStandbyBucketRule[];
    batteryWhitelist: readonly string[];
  } = {
    name: parsed.data.name,
    guardMode: parsed.data.guardMode,
    packages: {
      disable: dedupeStrings(parsed.data.packages?.disable),
      uninstallSystem: dedupeStrings(parsed.data.packages?.uninstallSystem),
    },
    settings: {
      global: copySafeRecord(parsed.data.settings?.global),
      secure: copySafeRecord(parsed.data.settings?.secure),
      system: copySafeRecord(parsed.data.settings?.system),
    },
    appops: dedupeAppops(parsed.data.appops),
    standbyBuckets: dedupeStandbyBuckets(parsed.data.standbyBuckets),
    batteryWhitelist: dedupeStrings(parsed.data.batteryWhitelist),
  };

  if (parsed.data.description !== undefined) {
    normalized.description = parsed.data.description;
  }
  if (parsed.data.lockUiByDefault !== undefined) {
    normalized.lockUiByDefault = parsed.data.lockUiByDefault;
  }

  return normalized;
}

export async function loadProfile(filePath: string): Promise<DeviceProfile> {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_PROFILE",
      message: "Profile file path must be a non-empty path without NUL bytes.",
      retryable: false,
    });
  }

  const resolvedPath = path.resolve(filePath);
  let rawText: string;
  try {
    rawText = await readFile(resolvedPath, "utf8");
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new PalmoError({
        code: "PROFILE_NOT_FOUND",
        message: `Profile file not found: "${resolvedPath}".`,
        retryable: false,
      });
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_PROFILE",
      message: `Cannot read profile file "${resolvedPath}": ${detail}`,
      retryable: false,
    });
  }

  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(rawText, { uniqueKeys: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_PROFILE",
      message: `Failed to parse YAML profile "${resolvedPath}": ${detail}`,
      retryable: false,
    });
  }

  return parseProfile(parsedYaml, resolvedPath);
}
