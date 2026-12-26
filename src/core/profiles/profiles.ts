import { readFile } from "node:fs/promises";
import path from "node:path";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import {
  buildShellCommand,
  validatePackageName,
  validateSettingKey,
  type SettingNamespace,
} from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
  type ShellExecResult,
} from "../adb/transport.js";
import { invalidateAppResolveCache, isSystemApkPath, listAppsForSerial, type InstalledAppInfo } from "../apps/apps.js";
import { loadUadCatalog, lookupUadPackage, type UadCatalog } from "../apps/uad.js";
import { normalizeOem, type NormalizedOem } from "../diag/diagnostics.js";
import {
  assertMutablePackage,
  type GuardMode,
  type ProtectedPackageOptions,
} from "../guard/guard.js";
import {
  generateHistoryId,
  isRunAnyInBackgroundOp,
  normalizeAppopCommandName,
  resolveSafeAppopSetMode,
  type AppopMode,
  type HistoryEntry,
  type HistoryStore,
  type StandbyBucket,
} from "../history/history.js";
import { PalmoError } from "../types.js";

export const PROFILE_APPOP_MODES = [
  "allow",
  "ignore",
  "deny",
  "default",
  "foreground",
] as const;

export const PROFILE_STANDBY_BUCKETS = [
  "active",
  "working_set",
  "frequent",
  "rare",
  "restricted",
] as const;

export type ProfileAppopMode = (typeof PROFILE_APPOP_MODES)[number];
export type ProfileStandbyBucket = (typeof PROFILE_STANDBY_BUCKETS)[number];

export interface ProfilePackages {
  readonly disable: readonly string[];
  readonly uninstallSystem: readonly string[];
}

export interface ProfileSettings {
  readonly global: Readonly<Record<string, string>>;
  readonly secure: Readonly<Record<string, string>>;
  readonly system: Readonly<Record<string, string>>;
}

export interface ProfileAppopRule {
  readonly packageName: string;
  readonly op: string;
  readonly mode: ProfileAppopMode;
}

export interface ProfileStandbyBucketRule {
  readonly packageName: string;
  readonly bucket: ProfileStandbyBucket;
}

export interface DeviceProfile {
  readonly name: string;
  readonly description?: string;
  readonly guardMode: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly packages: ProfilePackages;
  readonly settings: ProfileSettings;
  readonly appops: readonly ProfileAppopRule[];
  readonly standbyBuckets: readonly ProfileStandbyBucketRule[];
  readonly batteryWhitelist: readonly string[];
}

export interface DeviceProfileInput {
  readonly name: string;
  readonly description?: string;
  readonly guardMode?: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly packages?: {
    readonly disable?: readonly string[];
    readonly uninstallSystem?: readonly string[];
  };
  readonly settings?: {
    readonly global?: Readonly<Record<string, string>>;
    readonly secure?: Readonly<Record<string, string>>;
    readonly system?: Readonly<Record<string, string>>;
  };
  readonly appops?: readonly ProfileAppopRule[];
  readonly standbyBuckets?: readonly ProfileStandbyBucketRule[];
  readonly batteryWhitelist?: readonly string[];
}

export type ProfileChangeKind =
  | "package_disable"
  | "package_uninstall_system"
  | "setting_put"
  | "appop_set"
  | "standby_bucket"
  | "battery_whitelist";

export interface ProfilePlannedChange {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly current: string | null;
  readonly desired: string;
  readonly command: string;
}

export type ProfileSkipReason =
  | "already_disabled"
  | "not_installed"
  | "already_absent"
  | "already_set";

export interface ProfileSkippedNoop {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly reason: ProfileSkipReason;
  readonly current: string | null;
  readonly desired: string;
}

export interface ApplyProfileOptions {
  readonly serial?: string;
  readonly dryRun?: boolean;
  readonly policyOptions?: ProtectedPackageOptions;
  readonly uadCatalog?: UadCatalog;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface ParsedAppopState {
  readonly effectiveMode: AppopMode;
  readonly packageMode: AppopMode;
}

export interface ApplyProfileResult {
  readonly serial: string;
  readonly profileName: string;
  readonly guardMode: GuardMode;
  readonly dryRun: boolean;
  readonly planned: readonly ProfilePlannedChange[];
  readonly applied: readonly ProfilePlannedChange[];
  readonly skippedNoop: readonly ProfileSkippedNoop[];
  readonly historyId: string | null;
}

export interface ProfileDrift {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly expected: string;
  readonly actual: string | null;
  readonly message: string;
}

export interface VerifyProfileOptions {
  readonly serial?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface VerifyProfileResult {
  readonly serial: string;
  readonly profileName: string;
  readonly guardMode: GuardMode;
  readonly compliant: boolean;
  readonly driftCount: number;
  readonly drifts: readonly ProfileDrift[];
}

const SETTING_NAMESPACES: readonly SettingNamespace[] = ["global", "secure", "system"];
const OEM_PROP_KEYS = [
  "ro.product.manufacturer",
  "ro.product.brand",
  "ro.miui.ui.version.name",
] as const;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const PROFILE_APPOP_OP_RE = /^[A-Z][A-Z0-9_]{0,127}$/;
const LIST_SETTING_KEY_RE = /^[A-Za-z0-9_.:/@#,][A-Za-z0-9_.:/@#,-]{0,511}$/;

const ANDROID_FAILURE_LINE_RE =
  /^(?:Error:|Failure\b|Exception\b|SecurityException\b|Permission Denial|Permission denied|Operation not permitted|Unknown package:|Unknown operation|Unknown bucket|No UID for|Invalid\b|Usage:|Can't find service:|Killed|Aborted|Segmentation fault|sh:)/im;
const ANDROID_EXCEPTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|IllegalStateException|RemoteException|Permission Denial|Permission denied|Operation not permitted|inaccessible or not found|No such file or directory|not installed for user)\b/i;

const SIGNAL_OR_CRASH_LINE_RE = /^(?:Killed|Aborted|Segmentation fault|Terminated)\b/im;

function isValidPackageName(value: string): boolean {
  try {
    validatePackageName(value);
    return true;
  } catch {
    return false;
  }
}

function isValidSettingKey(value: string): boolean {
  if (FORBIDDEN_OBJECT_KEYS.has(value)) {
    return false;
  }
  try {
    validateSettingKey(value);
    return true;
  } catch {
    return false;
  }
}

const PackageNameSchema = z
  .string()
  .refine(isValidPackageName, "Invalid Android package name.");

const SettingKeySchema = z
  .string()
  .refine(isValidSettingKey, "Invalid Android setting key.");

const SettingValueSchema = z
  .string()
  .refine((value) => !value.includes("\0"), "Setting value cannot contain NUL bytes.");

const SettingNamespaceRecordSchema = z.record(SettingKeySchema, SettingValueSchema);

const ProfilePackagesSchema = z
  .object({
    disable: z.array(PackageNameSchema).optional(),
    uninstallSystem: z.array(PackageNameSchema).optional(),
  })
  .strict();

const ProfileSettingsSchema = z
  .object({
    global: SettingNamespaceRecordSchema.optional(),
    secure: SettingNamespaceRecordSchema.optional(),
    system: SettingNamespaceRecordSchema.optional(),
  })
  .strict();

const ProfileAppopRuleSchema = z
  .object({
    packageName: PackageNameSchema,
    op: z
      .string()
      .refine(
        (value) => PROFILE_APPOP_OP_RE.test(value) || isRunAnyInBackgroundOp(value),
        "Invalid Android appop name (expected ^[A-Z][A-Z0-9_]*$ up to 128 chars).",
      ),
    mode: z.enum(PROFILE_APPOP_MODES),
  })
  .strict();

const ProfileStandbyBucketRuleSchema = z
  .object({
    packageName: PackageNameSchema,
    bucket: z.enum(PROFILE_STANDBY_BUCKETS),
  })
  .strict();

export const ProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Profile name must be a non-empty string.")
      .max(128, "Profile name cannot exceed 128 characters.")
      .refine(
        (value) => !value.includes("\0") && !/[\r\n]/.test(value),
        "Profile name cannot contain NUL or newline characters.",
      ),
    description: z
      .string()
      .max(512, "Profile description cannot exceed 512 characters.")
      .refine((value) => !value.includes("\0"), "Profile description cannot contain NUL bytes.")
      .optional(),
    guardMode: z.enum(["strict", "open"]).default("strict"),
    lockUiByDefault: z.boolean().optional(),
    packages: ProfilePackagesSchema.optional(),
    settings: ProfileSettingsSchema.optional(),
    appops: z.array(ProfileAppopRuleSchema).optional(),
    standbyBuckets: z.array(ProfileStandbyBucketRuleSchema).optional(),
    batteryWhitelist: z.array(PackageNameSchema).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const disableSet = new Set(data.packages?.disable ?? []);
    const uninstallList = data.packages?.uninstallSystem ?? [];
    const uninstallSet = new Set<string>();
    for (let i = 0; i < uninstallList.length; i += 1) {
      const pkg = uninstallList[i];
      if (pkg !== undefined) {
        uninstallSet.add(pkg);
        if (disableSet.has(pkg)) {
          ctx.addIssue({
            code: "custom",
            path: ["packages", "uninstallSystem", i],
            message: `Package "${pkg}" cannot appear in both packages.disable and packages.uninstallSystem.`,
          });
        }
      }
    }

    data.batteryWhitelist?.forEach((pkg, i) => {
      if (uninstallSet.has(pkg)) {
        ctx.addIssue({
          code: "custom",
          path: ["batteryWhitelist", i],
          message: `Package "${pkg}" cannot appear in both packages.uninstallSystem and batteryWhitelist.`,
        });
      }
    });

    const seenAppops = new Map<string, ProfileAppopMode>();
    const appops = data.appops ?? [];
    for (let i = 0; i < appops.length; i += 1) {
      const rule = appops[i];
      if (rule === undefined) {
        continue;
      }
      if (uninstallSet.has(rule.packageName)) {
        ctx.addIssue({
          code: "custom",
          path: ["appops", i, "packageName"],
          message: `Package "${rule.packageName}" cannot appear in both packages.uninstallSystem and appops.`,
        });
      }
      const canonicalOp = normalizeAppopCommandName(rule.op);
      const effectiveMode = resolveSafeAppopSetMode(canonicalOp, rule.mode);
      const key = `${rule.packageName}:${canonicalOp}`;
      const existing = seenAppops.get(key);
      if (existing !== undefined && existing !== effectiveMode) {
        ctx.addIssue({
          code: "custom",
          path: ["appops", i],
          message: `Conflicting appops rules for "${rule.packageName}" "${canonicalOp}" ("${existing}" vs "${effectiveMode}").`,
        });
      } else {
        seenAppops.set(key, effectiveMode);
      }
    }

    const seenBuckets = new Map<string, ProfileStandbyBucket>();
    const buckets = data.standbyBuckets ?? [];
    for (let i = 0; i < buckets.length; i += 1) {
      const rule = buckets[i];
      if (rule === undefined) {
        continue;
      }
      if (uninstallSet.has(rule.packageName)) {
        ctx.addIssue({
          code: "custom",
          path: ["standbyBuckets", i, "packageName"],
          message: `Package "${rule.packageName}" cannot appear in both packages.uninstallSystem and standbyBuckets.`,
        });
      }
      const existing = seenBuckets.get(rule.packageName);
      if (existing !== undefined && existing !== rule.bucket) {
        ctx.addIssue({
          code: "custom",
          path: ["standbyBuckets", i],
          message: `Conflicting standbyBuckets rules for "${rule.packageName}" ("${existing}" vs "${rule.bucket}").`,
        });
      } else {
        seenBuckets.set(rule.packageName, rule.bucket);
      }
    }
  });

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

function firstLine(text: string): string {
  const trimmed = text.trim();
  const line = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : trimmed;
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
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

export function parseSettingsListOutput(
  stdout: string,
  namespace: SettingNamespace,
): Map<string, string> {
  const result = new Map<string, string>();
  const normalized = stdout.replaceAll("\r\n", "\n");
  if (normalized.trim().length === 0) {
    return result;
  }

  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  let currentKey: string | null = null;

  for (const line of lines) {
    const eqIndex = line.indexOf("=");
    const candidateKey = eqIndex > 0 ? line.slice(0, eqIndex) : null;

    if (candidateKey !== null && LIST_SETTING_KEY_RE.test(candidateKey)) {
      const value = line.slice(eqIndex + 1);
      result.set(candidateKey, value);
      currentKey = candidateKey;
      continue;
    }

    if (currentKey !== null) {
      const prev = result.get(currentKey) ?? "";
      result.set(currentKey, `${prev}\n${line}`);
      continue;
    }

    if (line.trim().length === 0) {
      continue;
    }

    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unexpected output from "settings list ${namespace}": ${firstLine(line)}`,
      retryable: false,
    });
  }

  return result;
}

export function parseSettingGetOutput(stdout: string): string {
  const normalized = stdout.replaceAll("\r\n", "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

const VALID_APPOP_MODE_SET: ReadonlySet<string> = new Set<AppopMode>(PROFILE_APPOP_MODES);

function normalizeAppopModeToken(raw: string): AppopMode | null {
  const lower = raw.trim().toLowerCase();
  return VALID_APPOP_MODE_SET.has(lower) ? (lower as AppopMode) : null;
}

interface DetailedAppopState extends ParsedAppopState {
  readonly uidMode: AppopMode | null;
}

function parseDetailedAppopStateOutput(
  stdout: string,
  op: string,
  packageName: string,
): DetailedAppopState {
  const normalized = stdout.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Empty output from "cmd appops get ${packageName} ${op}".`,
      retryable: false,
    });
  }

  if (ANDROID_FAILURE_LINE_RE.test(normalized) || ANDROID_EXCEPTION_TOKEN_RE.test(normalized)) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading appop "${op}" for "${packageName}" failed: ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const canonicalOp = /^OP_.+/i.test(op) ? op.slice(3) : op;
  const escapedOp = escapeRegExp(canonicalOp);
  const noOperationsRe = /^No operations\.?$/i;
  const packageOpRe = new RegExp(
    `^\\s*(?:OP_)?${escapedOp}\\s*:\\s*([A-Za-z]+)(?:\\s*[;,(]|\\s*$)`,
    "i",
  );
  const uidOpWithNameRe = new RegExp(
    `^\\s*Uid\\s+mode\\s*:\\s*(?:OP_)?${escapedOp}\\s*:\\s*([A-Za-z]+)(?:\\s*[;,(]|\\s*$)`,
    "i",
  );
  const uidBareModeRe = /^\s*Uid\s+mode\s*:\s*([A-Za-z]+)(?:\s*[;,(]|\s*$)/i;
  const defaultModeRe = /^\s*Default\s+mode\s*:\s*([A-Za-z]+)(?:\s*[;,(]|\s*$)/i;

  let packageMode: AppopMode | null = null;
  let uidMode: AppopMode | null = null;
  let defaultMode: AppopMode | null = null;
  let hasNoOperations = false;
  let hasUnrecognizedLine = false;

  const lines = normalized.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (noOperationsRe.test(trimmed)) {
      hasNoOperations = true;
      continue;
    }

    const uidNamedMatch = uidOpWithNameRe.exec(trimmed);
    if (uidNamedMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(uidNamedMatch[1]);
      if (parsedMode !== null) {
        uidMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const uidBareMatch = uidBareModeRe.exec(trimmed);
    if (uidBareMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(uidBareMatch[1]);
      if (parsedMode !== null) {
        uidMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const defaultMatch = defaultModeRe.exec(trimmed);
    if (defaultMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(defaultMatch[1]);
      if (parsedMode !== null) {
        if (defaultMode !== null && defaultMode !== parsedMode) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: `Conflicting default appop modes for "${packageName}" "${op}": "${defaultMode}" vs "${parsedMode}".`,
            retryable: false,
          });
        }
        defaultMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const pkgMatch = packageOpRe.exec(trimmed);
    if (pkgMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(pkgMatch[1]);
      if (parsedMode !== null) {
        packageMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    hasUnrecognizedLine = true;
  }

  if (hasNoOperations && hasUnrecognizedLine) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unable to parse appop mode for "${packageName}" "${op}": ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const isRunAnyBg = isRunAnyInBackgroundOp(op);

  if (isRunAnyBg) {
    if (uidMode !== null && uidMode !== "allow" && uidMode !== "default") {
      // In AOSP AppOpsService, an explicit non-default UID mode takes precedence over package mode.
      return {
        effectiveMode: uidMode,
        packageMode: packageMode ?? "default",
        uidMode,
      };
    }
    if (packageMode !== null) {
      if (packageMode === "default") {
        // AOSP AppStateTrackerImpl treats persisted MODE_DEFAULT (3) != MODE_ALLOWED (0)
        // as background-restricted, so an explicit "default" entry is NOT effectively "allow".
        return { effectiveMode: "default", packageMode: "default", uidMode };
      }
      if (packageMode === "allow" && uidMode === "default") {
        // Persisted UID MODE_DEFAULT (3) != MODE_ALLOWED (0) keeps the UID restricted even if package is allow.
        return { effectiveMode: "default", packageMode: "allow", uidMode };
      }
      return { effectiveMode: packageMode, packageMode, uidMode };
    }
    if (uidMode !== null) {
      return { effectiveMode: uidMode, packageMode: "default", uidMode };
    }
    if (hasNoOperations) {
      return { effectiveMode: defaultMode ?? "allow", packageMode: "default", uidMode: null };
    }
  } else {
    if (packageMode !== null) {
      if (packageMode === "default") {
        const effective =
          uidMode !== null && uidMode !== "default" ? uidMode : (defaultMode ?? "default");
        return { effectiveMode: effective, packageMode: "default", uidMode };
      }
      return { effectiveMode: packageMode, packageMode, uidMode };
    }
    if (uidMode !== null) {
      // Only Uid mode is set; no package-level override exists ("default").
      const effective = uidMode === "default" ? (defaultMode ?? "default") : uidMode;
      return { effectiveMode: effective, packageMode: "default", uidMode };
    }
    if (hasNoOperations) {
      return { effectiveMode: defaultMode ?? "default", packageMode: "default", uidMode: null };
    }
  }

  if (lines.length === 1) {
    const bare = normalizeAppopModeToken(normalized);
    if (bare !== null) {
      return { effectiveMode: bare, packageMode: bare, uidMode: null };
    }
  }

  throw new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: `Unable to parse appop mode for "${packageName}" "${op}": ${firstLine(normalized)}`,
    retryable: false,
  });
}

export function parseAppopStateOutput(
  stdout: string,
  op: string,
  packageName: string,
): ParsedAppopState {
  const { effectiveMode, packageMode } = parseDetailedAppopStateOutput(stdout, op, packageName);
  return { effectiveMode, packageMode };
}

export function parseAppopModeOutput(
  stdout: string,
  op: string,
  packageName: string,
): AppopMode {
  return parseAppopStateOutput(stdout, op, packageName).effectiveMode;
}

const STANDBY_BUCKET_NUMERIC_MAP: ReadonlyMap<string, StandbyBucket> = new Map([
  ["5", "active"],
  ["10", "active"],
  ["20", "working_set"],
  ["30", "frequent"],
  ["40", "rare"],
  ["45", "restricted"],
  ["50", "never"],
]);

const STANDBY_BUCKET_NAME_MAP: ReadonlyMap<string, StandbyBucket> = new Map([
  ["active", "active"],
  ["standby_bucket_active", "active"],
  ["working_set", "working_set"],
  ["working-set", "working_set"],
  ["standby_bucket_working_set", "working_set"],
  ["frequent", "frequent"],
  ["standby_bucket_frequent", "frequent"],
  ["rare", "rare"],
  ["standby_bucket_rare", "rare"],
  ["restricted", "restricted"],
  ["standby_bucket_restricted", "restricted"],
  ["never", "never"],
  ["standby_bucket_never", "never"],
  ["exempted", "exempted"],
  ["standby_bucket_exempted", "exempted"],
]);

export function parseStandbyBucketOutput(
  stdout: string,
  packageName: string,
): StandbyBucket {
  const normalized = stdout.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Empty output from "am get-standby-bucket ${packageName}".`,
      retryable: false,
    });
  }

  if (ANDROID_FAILURE_LINE_RE.test(normalized) || ANDROID_EXCEPTION_TOKEN_RE.test(normalized)) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading standby bucket for "${packageName}" failed: ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unexpected output from "am get-standby-bucket ${packageName}": ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const line = lines[0] ?? "";
  let token = line;
  const colonIdx = line.indexOf(":");
  if (colonIdx > 0) {
    const prefix = line.slice(0, colonIdx).trim();
    if (prefix !== packageName) {
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: `Standby bucket output referenced "${prefix}" instead of "${packageName}".`,
        retryable: false,
      });
    }
    token = line.slice(colonIdx + 1).trim();
  }

  const byNum = STANDBY_BUCKET_NUMERIC_MAP.get(token);
  if (byNum !== undefined) {
    return byNum;
  }

  const byName = STANDBY_BUCKET_NAME_MAP.get(token.toLowerCase());
  if (byName !== undefined) {
    return byName;
  }

  throw new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: `Unable to parse standby bucket for "${packageName}": ${firstLine(normalized)}`,
    retryable: false,
  });
}

const MAX_NULL_DISAMBIGUATION_LOOKUPS = 32;

async function readSettingRawCached(
  transport: AdbTransport,
  serial: string,
  namespace: SettingNamespace,
  key: string,
  listLines: ReadonlySet<string>,
  cache: Map<string, string>,
  shellOpts: ShellExecOptions | undefined,
): Promise<string> {
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const getCmd = buildShellCommand(["settings", "get", namespace, key]);
  const getRes = await transport.shell(serial, getCmd, shellOpts);
  assertReadShellOk(getRes, `Reading Android ${namespace} setting "${key}"`);
  const rawValue = parseSettingGetOutput(getRes.stdout);

  if (
    getRes.exitCode === null &&
    rawValue.length > 0 &&
    ANDROID_FAILURE_LINE_RE.test(rawValue) &&
    !listLines.has(`${key}=${firstLine(rawValue)}`)
  ) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading Android ${namespace} setting "${key}" failed: ${firstLine(rawValue)}`,
      retryable: false,
    });
  }

  cache.set(key, rawValue);
  return rawValue;
}

async function resolveNullSettingExistence(
  transport: AdbTransport,
  serial: string,
  namespace: SettingNamespace,
  key: string,
  rawLines: readonly string[],
  listLines: ReadonlySet<string>,
  keyLineCounts: ReadonlyMap<string, number>,
  cache: Map<string, string>,
  shellOpts: ShellExecOptions | undefined,
): Promise<boolean> {
  const needle = `${key}=null`;
  const nullLineIndices: number[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (rawLines[idx] === needle) {
      nullLineIndices.push(idx);
    }
  }
  if (nullLineIndices.length === 0) {
    return false;
  }

  let lookups = 0;
  const originMemo = new Map<number, "real" | "swallowed">();

  const classifyLineOrigin = async (targetIdx: number): Promise<"real" | "swallowed"> => {
    const memoized = originMemo.get(targetIdx);
    if (memoized !== undefined) {
      return memoized;
    }

    if (targetIdx === 0) {
      originMemo.set(0, "real");
      return "real";
    }

    let lastUncoveredLine = -1;

    for (let j = targetIdx - 1; j >= 0; j -= 1) {
      const line = rawLines[j] ?? "";
      const eqIndex = line.indexOf("=");
      const candidateKey = eqIndex > 0 ? line.slice(0, eqIndex) : null;

      if (candidateKey === null || !LIST_SETTING_KEY_RE.test(candidateKey)) {
        lastUncoveredLine = Math.max(lastUncoveredLine, j);
        continue;
      }

      const rest = line.slice(eqIndex + 1);
      if (!cache.has(candidateKey)) {
        lookups += 1;
        if (lookups > MAX_NULL_DISAMBIGUATION_LOOKUPS) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset (exceeded multiline disambiguation limit).`,
            retryable: false,
          });
        }
      }

      const candidateVal = await readSettingRawCached(
        transport,
        serial,
        namespace,
        candidateKey,
        listLines,
        cache,
        shellOpts,
      );
      const valLines = candidateVal.split("\n");
      const matchesAtJ =
        valLines[0] === rest &&
        j + valLines.length <= rawLines.length &&
        valLines.every((vLine, offset) =>
          offset === 0 ? true : rawLines[j + offset] === vLine,
        );

      if (!matchesAtJ) {
        lastUncoveredLine = Math.max(lastUncoveredLine, j);
        continue;
      }

      if (candidateVal === "null") {
        // Could be a genuine single-line "x=null" or swallowed by an earlier multiline value.
        continue;
      }

      // Prove candidateKey at line j is a genuine top-level entry before trusting its span.
      const isUniqueKeyLine = (keyLineCounts.get(candidateKey) ?? 0) === 1;
      if (!isUniqueKeyLine && j > 0) {
        const candidateOrigin = await classifyLineOrigin(j);
        if (candidateOrigin === "swallowed") {
          lastUncoveredLine = Math.max(lastUncoveredLine, j);
          continue;
        }
      }

      if (j + valLines.length > targetIdx) {
        originMemo.set(targetIdx, "swallowed");
        return "swallowed";
      }

      if (j + valLines.length > lastUncoveredLine) {
        originMemo.set(targetIdx, "real");
        return "real";
      }

      // A proven real entry ended before an unexplained line; fail closed.
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset.`,
        retryable: false,
      });
    }

    if (lastUncoveredLine === -1) {
      originMemo.set(targetIdx, "real");
      return "real";
    }

    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset.`,
      retryable: false,
    });
  };

  for (const idx of nullLineIndices) {
    if ((await classifyLineOrigin(idx)) === "real") {
      return true;
    }
  }

  return false;
}

function assertReadShellOk(res: ShellExecResult, actionLabel: string): void {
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

interface InternalPlannedStep {
  readonly change: ProfilePlannedChange;
  readonly historyEntry: HistoryEntry | null;
  readonly driftMessage: string;
  readonly packageName?: string;
  readonly systemCodePath?: string;
}

interface ProfileInspectionResult {
  readonly oem: NormalizedOem | null;
  readonly uadCatalog: UadCatalog | null;
  readonly steps: readonly InternalPlannedStep[];
  readonly skippedNoop: readonly ProfileSkippedNoop[];
}

function assertNotUadUnsafe(pkg: string, catalog: UadCatalog): void {
  const entry = lookupUadPackage(catalog, pkg);
  if (entry?.removal === "Unsafe") {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Package "${pkg}" is classified as Unsafe in UAD-ng and cannot be modified by a profile.`,
      retryable: false,
    });
  }
}

async function inspectProfileAgainstDevice(
  transport: AdbTransport,
  serial: string,
  profile: DeviceProfile,
  options: {
    readonly enforcePolicy: boolean;
    readonly policyOptions?: ProtectedPackageOptions | undefined;
    readonly uadCatalog?: UadCatalog | undefined;
    readonly dataDir?: string | undefined;
    readonly timeoutMs?: number | undefined;
  },
): Promise<ProfileInspectionResult> {
  const shellOpts = buildShellOptions(options.timeoutMs);
  const steps: InternalPlannedStep[] = [];
  const skippedNoop: ProfileSkippedNoop[] = [];
  let oem: NormalizedOem | null = null;
  let uadCatalog: UadCatalog | null = null;

  const hasPackageRules =
    profile.packages.disable.length > 0 || profile.packages.uninstallSystem.length > 0;

  if (hasPackageRules) {
    if (options.enforcePolicy) {
      const props = await transport.getDeviceProps(serial, OEM_PROP_KEYS);
      oem = normalizeOem({
        manufacturer: props["ro.product.manufacturer"],
        brand: props["ro.product.brand"],
        miuiVersion: props["ro.miui.ui.version.name"],
      });

      // Anti-bootloop OEM policy ALWAYS overrides profile YAML.
      for (const pkg of profile.packages.disable) {
        assertMutablePackage(pkg, oem, options.policyOptions);
      }
      for (const pkg of profile.packages.uninstallSystem) {
        assertMutablePackage(pkg, oem, options.policyOptions);
      }

      // UAD-ng Unsafe packages are ALWAYS blocked on package mutations (fail-closed).
      uadCatalog = options.uadCatalog ?? (await loadUadCatalog(options.dataDir));
      for (const pkg of profile.packages.disable) {
        assertNotUadUnsafe(pkg, uadCatalog);
      }
      for (const pkg of profile.packages.uninstallSystem) {
        assertNotUadUnsafe(pkg, uadCatalog);
      }
    }

    const listOpts = options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {};
    const allApps = await listAppsForSerial(transport, serial, {
      ...listOpts,
      filter: "all",
      userId: 0,
    });
    const installedByName = new Map<string, InstalledAppInfo>();
    for (const app of allApps.apps) {
      installedByName.set(app.packageName, app);
    }

    const disabledSet = new Set<string>();
    if (profile.packages.disable.length > 0) {
      const disabledApps = await listAppsForSerial(transport, serial, {
        ...listOpts,
        filter: "disabled",
        userId: 0,
      });
      for (const app of disabledApps.apps) {
        disabledSet.add(app.packageName);
      }
    }

    for (const pkg of profile.packages.disable) {
      const installed = installedByName.get(pkg);
      if (installed === undefined) {
        skippedNoop.push({
          kind: "package_disable",
          target: pkg,
          reason: "not_installed",
          current: "absent",
          desired: "disabled",
        });
        continue;
      }
      if (disabledSet.has(pkg)) {
        skippedNoop.push({
          kind: "package_disable",
          target: pkg,
          reason: "already_disabled",
          current: "disabled",
          desired: "disabled",
        });
        continue;
      }

      const command = buildShellCommand(["pm", "disable-user", "--user", "0", pkg]);
      steps.push({
        change: {
          kind: "package_disable",
          target: pkg,
          current: "enabled",
          desired: "disabled",
          command,
        },
        historyEntry: {
          type: "package_disable",
          pkg,
          previousState: "enabled",
        },
        driftMessage: `Package "${pkg}" is enabled (expected disabled).`,
        packageName: pkg,
      });
    }

    for (const pkg of profile.packages.uninstallSystem) {
      const installed = installedByName.get(pkg);
      if (installed === undefined) {
        skippedNoop.push({
          kind: "package_uninstall_system",
          target: pkg,
          reason: "already_absent",
          current: "absent",
          desired: "uninstalled",
        });
        continue;
      }

      if (options.enforcePolicy && !isSystemApkPath(installed.codePath)) {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Package "${pkg}" is not a confirmed system APK under /system/, /product/, /vendor/, or /system_ext/ (codePath=${installed.codePath ?? "unknown"}); refusing uninstallSystem on user app.`,
          retryable: false,
        });
      }

      const command = buildShellCommand(["pm", "uninstall", "-k", "--user", "0", pkg]);
      const validSystemPath =
        installed.codePath !== null && isSystemApkPath(installed.codePath)
          ? installed.codePath
          : undefined;

      const step: {
        change: ProfilePlannedChange;
        historyEntry: HistoryEntry | null;
        driftMessage: string;
        packageName: string;
        systemCodePath?: string;
      } = {
        change: {
          kind: "package_uninstall_system",
          target: pkg,
          current: "installed",
          desired: "uninstalled",
          command,
        },
        historyEntry:
          validSystemPath !== undefined
            ? {
                type: "package_uninstall_system",
                pkg,
                systemCodePath: validSystemPath,
              }
            : null,
        driftMessage: `System package "${pkg}" is still installed for user 0 (expected uninstalled).`,
        packageName: pkg,
      };
      if (validSystemPath !== undefined) {
        step.systemCodePath = validSystemPath;
      }
      steps.push(step);
    }
  }

  for (const namespace of SETTING_NAMESPACES) {
    const entries = Object.entries(profile.settings[namespace]);
    if (entries.length === 0) {
      continue;
    }

    const listCmd = buildShellCommand(["settings", "list", namespace]);
    const listRes = await transport.shell(serial, listCmd, shellOpts);
    assertReadShellOk(listRes, `Listing Android ${namespace} settings`);
    const listedSettings = parseSettingsListOutput(listRes.stdout, namespace);
    const normalizedListBody = listRes.stdout.replaceAll("\r\n", "\n");
    const rawLines =
      normalizedListBody.trim().length === 0
        ? []
        : (normalizedListBody.endsWith("\n")
            ? normalizedListBody.slice(0, -1)
            : normalizedListBody
          ).split("\n");
    const listLines = new Set(rawLines);
    const keyLineCounts = new Map<string, number>();
    for (const line of rawLines) {
      const eqIndex = line.indexOf("=");
      if (eqIndex > 0) {
        const candidateKey = line.slice(0, eqIndex);
        if (LIST_SETTING_KEY_RE.test(candidateKey)) {
          keyLineCounts.set(candidateKey, (keyLineCounts.get(candidateKey) ?? 0) + 1);
        }
      }
    }
    const getCache = new Map<string, string>();

    for (const [key, desiredValue] of entries) {
      const target = `${namespace}:${key}`;
      let existed = false;
      let currentValue: string | null = null;

      if (listedSettings.has(key)) {
        const rawValue = await readSettingRawCached(
          transport,
          serial,
          namespace,
          key,
          listLines,
          getCache,
          shellOpts,
        );

        if (rawValue === "null") {
          const isRealNull = await resolveNullSettingExistence(
            transport,
            serial,
            namespace,
            key,
            rawLines,
            listLines,
            keyLineCounts,
            getCache,
            shellOpts,
          );
          if (isRealNull) {
            existed = true;
            currentValue = "null";
          }
        } else {
          existed = true;
          currentValue = rawValue;
        }
      }

      if (existed && currentValue === desiredValue) {
        skippedNoop.push({
          kind: "setting_put",
          target,
          reason: "already_set",
          current: currentValue,
          desired: desiredValue,
        });
        continue;
      }

      const command = buildShellCommand(["settings", "put", namespace, key, desiredValue]);
      const historyEntry: HistoryEntry = existed
        ? {
            type: "setting_put",
            namespace,
            key,
            existed: true,
            previousValue: currentValue ?? "",
          }
        : {
            type: "setting_put",
            namespace,
            key,
            existed: false,
            previousValue: null,
          };

      steps.push({
        change: {
          kind: "setting_put",
          target,
          current: currentValue,
          desired: desiredValue,
          command,
        },
        historyEntry,
        driftMessage: existed
          ? `Setting ${target} is "${currentValue ?? ""}" (expected "${desiredValue}").`
          : `Setting ${target} is unset (expected "${desiredValue}").`,
      });
    }
  }

  for (const rule of profile.appops) {
    const commandOp = normalizeAppopCommandName(rule.op);
    const getCmd = buildShellCommand(["cmd", "appops", "get", rule.packageName, commandOp]);
    const getRes = await transport.shell(serial, getCmd, shellOpts);
    assertReadShellOk(getRes, `Reading appop "${commandOp}" for "${rule.packageName}"`);
    const appopState = parseDetailedAppopStateOutput(getRes.stdout, commandOp, rule.packageName);
    const target = `${rule.packageName}:${rule.op}`;

    const isRunAnyBg = isRunAnyInBackgroundOp(rule.op);
    const desiredMode = resolveSafeAppopSetMode(rule.op, rule.mode);

    // Setting mode "default" clears the package-level override for normal appops;
    // for RUN_ANY_IN_BACKGROUND, "default" maps to "allow" (MODE_ALLOWED) because
    // AOSP AppStateTrackerImpl treats MODE_DEFAULT (3) != MODE_ALLOWED (0) as restricted.
    const alreadyCompliant =
      desiredMode === "default"
        ? appopState.packageMode === "default"
        : appopState.effectiveMode === desiredMode;
    const reportedCurrent =
      desiredMode === "default" ? appopState.packageMode : appopState.effectiveMode;

    if (alreadyCompliant) {
      skippedNoop.push({
        kind: "appop_set",
        target,
        reason: "already_set",
        current: reportedCurrent,
        desired: desiredMode,
      });
      continue;
    }

    const command = buildShellCommand([
      "cmd",
      "appops",
      "set",
      rule.packageName,
      commandOp,
      desiredMode,
    ]);

    const uidBlocksPackageSet =
      isRunAnyBg &&
      appopState.uidMode !== null &&
      appopState.uidMode !== "allow" &&
      !(appopState.uidMode === "default" && desiredMode !== "allow") &&
      appopState.uidMode !== desiredMode;

    if (uidBlocksPackageSet) {
      const uidBlockedMessage = `AppOp ${target} has UID-level mode "${appopState.uidMode}" (expected "${desiredMode}"); package-level "cmd appops set" cannot override a UID-level ${commandOp} restriction.`;
      if (options.enforcePolicy) {
        throw new PalmoError({
          code: "PROFILE_STEP_FAILED",
          message: uidBlockedMessage,
          retryable: false,
        });
      }
      steps.push({
        change: {
          kind: "appop_set",
          target,
          current: reportedCurrent,
          desired: desiredMode,
          command,
        },
        historyEntry: null,
        driftMessage: uidBlockedMessage,
      });
      continue;
    }

    const previousMode = resolveSafeAppopSetMode(rule.op, appopState.packageMode);
    steps.push({
      change: {
        kind: "appop_set",
        target,
        current: reportedCurrent,
        desired: desiredMode,
        command,
      },
      historyEntry: {
        type: "appop_set",
        pkg: rule.packageName,
        op: commandOp,
        previousMode,
      },
      driftMessage: `AppOp ${target} is "${reportedCurrent}" (expected "${desiredMode}").`,
    });
  }

  for (const rule of profile.standbyBuckets) {
    const getCmd = buildShellCommand(["am", "get-standby-bucket", rule.packageName]);
    const getRes = await transport.shell(serial, getCmd, shellOpts);
    assertReadShellOk(getRes, `Reading standby bucket for "${rule.packageName}"`);
    const currentBucket = parseStandbyBucketOutput(getRes.stdout, rule.packageName);

    if (currentBucket === rule.bucket) {
      skippedNoop.push({
        kind: "standby_bucket",
        target: rule.packageName,
        reason: "already_set",
        current: currentBucket,
        desired: rule.bucket,
      });
      continue;
    }

    const command = buildShellCommand([
      "am",
      "set-standby-bucket",
      rule.packageName,
      rule.bucket,
    ]);
    steps.push({
      change: {
        kind: "standby_bucket",
        target: rule.packageName,
        current: currentBucket,
        desired: rule.bucket,
        command,
      },
      historyEntry: {
        type: "standby_bucket",
        pkg: rule.packageName,
        previousBucket: currentBucket,
      },
      driftMessage: `Standby bucket for "${rule.packageName}" is "${currentBucket}" (expected "${rule.bucket}").`,
    });
  }

  if (profile.batteryWhitelist.length > 0) {
    const args = ["dumpsys", "deviceidle", "whitelist"];
    const res = await transport.shell(serial, buildShellCommand(args), shellOpts);
    assertReadShellOk(res, "Reading Doze whitelist");
    const whitelisted = new Set<string>();
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const pkg = /^(?:system-excidle|system|user),([^,\s]+),\d+$/.exec(line.trim())?.[1];
      if (!pkg) {
        throw new PalmoError({
          code: "ADB_COMMAND_FAILED",
          message: "Unexpected output from dumpsys deviceidle whitelist.",
          retryable: false,
        });
      }
      whitelisted.add(pkg);
    }
    for (const pkg of profile.batteryWhitelist) {
      const kind = "battery_whitelist";
      if (whitelisted.has(pkg)) {
        skippedNoop.push({ kind, target: pkg, reason: "already_set", current: "true", desired: "true" });
        continue;
      }
      steps.push({
        change: {
          kind, target: pkg, current: "false", desired: "true",
          command: buildShellCommand([...args, `+${pkg}`]),
        },
        historyEntry: { type: kind, pkg, previousWhitelisted: false },
        driftMessage: `Package "${pkg}" is missing from the Doze whitelist.`,
      });
    }
  }

  return { oem, uadCatalog, steps, skippedNoop };
}

function getMutationFailureDetail(
  step: InternalPlannedStep,
  res: ShellExecResult,
): string | null {
  if (res.truncated) {
    return "command output exceeded the safe buffer limit.";
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    return firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
  }

  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    return firstLine(trimmedStderr);
  }

  const trimmedStdout = res.stdout.trim();
  if (
    trimmedStdout.length > 0 &&
    (ANDROID_FAILURE_LINE_RE.test(trimmedStdout) ||
      ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout))
  ) {
    return firstLine(trimmedStdout);
  }

  switch (step.change.kind) {
    case "package_uninstall_system": {
      if (trimmedStdout !== "Success") {
        return firstLine(res.stdout) || "pm uninstall did not confirm Success.";
      }
      return null;
    }
    case "package_disable": {
      const pkg = step.packageName ?? step.change.target;
      const expected = new RegExp(
        `^Package ${escapeRegExp(pkg)} new state:\\s*disabled(?:-user)?$`,
        "i",
      );
      if (!expected.test(trimmedStdout)) {
        return (
          firstLine(res.stdout) ||
          `pm disable-user did not confirm disabled state for "${pkg}".`
        );
      }
      return null;
    }
    case "battery_whitelist":
      if (trimmedStdout === `Added: ${step.change.target}`) return null;
      return firstLine(trimmedStdout) ||
        `deviceidle did not confirm adding "${step.change.target}" to the whitelist.`;
    case "setting_put":
    case "appop_set":
    case "standby_bucket": {
      if (trimmedStdout.length > 0) {
        return firstLine(trimmedStdout);
      }
      return null;
    }
  }
}

function hasNonErrorStdoutLine(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !ANDROID_FAILURE_LINE_RE.test(trimmed) && !ANDROID_EXCEPTION_TOKEN_RE.test(trimmed);
}

function hasPositiveMutationSignal(step: InternalPlannedStep, stdout: string): boolean {
  const target = escapeRegExp(step.change.target);
  switch (step.change.kind) {
    case "package_uninstall_system":
      return /^\s*Success\s*$/im.test(stdout);
    case "package_disable":
      return new RegExp(
        `^\\s*(?:Package\\s+${target}\\s+)?new state:\\s*disabled(?:-user)?\\b`,
        "im",
      ).test(stdout);
    case "battery_whitelist":
      return new RegExp(`^\\s*Added:\\s*${target}\\s*$`, "im").test(stdout);
    case "setting_put": {
      // `settings put` is silent on standard AOSP success, so empty stdout or a
      // recognized Android failure line does not prove mutation. Treat explicit
      // confirmation lines or unrecognized non-error stdout as ambiguous so undo
      // history is preserved on OEM wrappers or contradictory post-write exits.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|New value:\\s*${desired}\\s*$|Updated\\b|Inserted\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
    case "appop_set": {
      // `cmd appops set` is silent on standard AOSP success. Preserve undo history
      // when stdout contains an explicit mode confirmation or unrecognized non-error
      // output alongside a non-zero exit code.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|(?:New\\s+)?mode\\s*[:=]\\s*${desired}\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
    case "standby_bucket": {
      // `am set-standby-bucket` is silent on standard AOSP success. Preserve undo
      // history when stdout confirms the bucket or contains unrecognized non-error
      // output alongside a non-zero exit code.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|(?:Standby\\s+bucket\\s+set\\s+to|new\\s+standby\\s+bucket\\s*[:=])\\s*${desired}\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
  }
}

/** A non-zero exit proves nothing if the process was killed or stdout confirmed the change. */
function isProvenNoEffectFailure(step: InternalPlannedStep, res: ShellExecResult): boolean {
  return (
    !res.truncated &&
    res.exitCode !== null &&
    res.exitCode > 0 &&
    res.exitCode < 128 &&
    !SIGNAL_OR_CRASH_LINE_RE.test(res.stdout) &&
    !SIGNAL_OR_CRASH_LINE_RE.test(res.stderr) &&
    !hasPositiveMutationSignal(step, res.stdout)
  );
}

export async function applyProfile(
  transport: AdbTransport,
  profileInput: DeviceProfileInput,
  historyStore: HistoryStore,
  options: ApplyProfileOptions = {},
): Promise<ApplyProfileResult> {
  const profile = parseProfile(profileInput, profileInput?.name ?? "profile");
  const dryRun = options.dryRun ?? false;
  const device = await resolveDevice(transport, options.serial, options.env);

  if (dryRun) {
    const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
      enforcePolicy: true,
      policyOptions: options.policyOptions,
      uadCatalog: options.uadCatalog,
      dataDir: historyStore.dataDir,
      timeoutMs: options.timeoutMs,
    });
    return {
      serial: device.serial,
      profileName: profile.name,
      guardMode: profile.guardMode,
      dryRun: true,
      planned: inspection.steps.map((s) => s.change),
      applied: [],
      skippedNoop: inspection.skippedNoop,
      historyId: null,
    };
  }

  return transport.enqueue(device.serial, async () => {
    const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
      enforcePolicy: true,
      policyOptions: options.policyOptions,
      uadCatalog: options.uadCatalog,
      dataDir: historyStore.dataDir,
      timeoutMs: options.timeoutMs,
    });

    if (inspection.steps.length === 0) {
      return {
        serial: device.serial,
        profileName: profile.name,
        guardMode: profile.guardMode,
        dryRun: false,
        planned: [],
        applied: [],
        skippedNoop: inspection.skippedNoop,
        historyId: null,
      };
    }

    const plannedEntries: HistoryEntry[] = [];
    for (const step of inspection.steps) {
      if (step.historyEntry === null) {
        throw new PalmoError({
          code: "INTERNAL_ERROR",
          message: `Missing undo history entry for planned step ${step.change.kind} on "${step.change.target}".`,
          retryable: false,
        });
      }
      plannedEntries.push(step.historyEntry);
    }

    const historySource = `profile:${profile.name}`.slice(0, 256);

    // Persist previous device state BEFORE executing any mutating ADB command.
    const savedRecord = await historyStore.save({
      id: generateHistoryId("profile"),
      createdAt: new Date().toISOString(),
      serial: device.serial,
      source: historySource,
      entries: plannedEntries,
    });

    const shellOpts = buildShellOptions(options.timeoutMs);
    const applied: ProfilePlannedChange[] = [];
    const recordedEntries: HistoryEntry[] = [];
    let inFlightEntry: HistoryEntry | null = null;
    let inFlightProvenNoEffect = false;

    try {
      for (let i = 0; i < inspection.steps.length; i += 1) {
        const step = inspection.steps[i]!;
        const entry = plannedEntries[i]!;

        const packageMutation = step.change.kind === "package_disable" ||
          step.change.kind === "package_uninstall_system";
        if (packageMutation) {
          const pkg = step.packageName ?? step.change.target;
          assertMutablePackage(pkg, inspection.oem ?? undefined, options.policyOptions);
          if (inspection.uadCatalog !== null) {
            assertNotUadUnsafe(pkg, inspection.uadCatalog);
          }
          if (
            step.change.kind === "package_uninstall_system" &&
            !isSystemApkPath(step.systemCodePath ?? null)
          ) {
            throw new PalmoError({
              code: "POLICY_BLOCKED",
              message: `Refusing to uninstall non-system package "${pkg}".`,
              retryable: false,
            });
          }
        }

        inFlightEntry = entry;
        inFlightProvenNoEffect = false;
        let res;
        try {
          res = await transport.shell(device.serial, step.change.command, shellOpts);
        } finally {
          if (packageMutation) invalidateAppResolveCache(transport, device.serial);
        }
        const failureDetail = getMutationFailureDetail(step, res);
        if (failureDetail !== null) {
          inFlightProvenNoEffect = isProvenNoEffectFailure(step, res);
          throw new PalmoError({
            code: "PROFILE_STEP_FAILED",
            message: `Failed to apply ${step.change.kind} on "${step.change.target}": ${failureDetail}`,
            retryable: false,
          });
        }

        inFlightEntry = null;
        recordedEntries.push(entry);
        applied.push(step.change);
      }
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "PROFILE_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      const uncertainEntry =
        inFlightEntry !== null && !inFlightProvenNoEffect ? inFlightEntry : null;
      const entriesToKeep =
        uncertainEntry !== null ? [...recordedEntries, uncertainEntry] : recordedEntries;

      if (entriesToKeep.length === 0) {
        try {
          await historyStore.remove(savedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No changes were confirmed, and cleaning up pre-apply history "${savedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      const progressNote =
        uncertainEntry !== null
          ? `Confirmed ${recordedEntries.length} change(s) and preserved 1 uncertain in-flight step before failure`
          : `Applied ${recordedEntries.length} change(s) before failure`;

      if (entriesToKeep.length < savedRecord.entries.length) {
        try {
          await historyStore.update({
            ...savedRecord,
            entries: entriesToKeep,
          });
        } catch (reconcileError) {
          const reconcileDetail =
            reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} ${progressNote}; reconciling history "${savedRecord.id}" failed (${reconcileDetail}), but the pre-apply backup "${savedRecord.id}" remains intact on disk (run "palmo undo ${savedRecord.id}" to revert).`,
            retryable: baseError.retryable,
          });
        }
      }

      throw new PalmoError({
        code: baseError.code,
        message: `${baseError.message} ${progressNote}; preserved history "${savedRecord.id}" (run "palmo undo ${savedRecord.id}" to revert).`,
        retryable: baseError.retryable,
      });
    }

    return {
      serial: device.serial,
      profileName: profile.name,
      guardMode: profile.guardMode,
      dryRun: false,
      planned: inspection.steps.map((s) => s.change),
      applied,
      skippedNoop: inspection.skippedNoop,
      historyId: savedRecord.id,
    };
  });
}

export async function verifyProfile(
  transport: AdbTransport,
  profileInput: DeviceProfileInput,
  options: VerifyProfileOptions = {},
): Promise<VerifyProfileResult> {
  const profile = parseProfile(profileInput, profileInput?.name ?? "profile");
  const device = await resolveDevice(transport, options.serial, options.env);

  const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
    enforcePolicy: false,
    timeoutMs: options.timeoutMs,
  });

  const drifts: ProfileDrift[] = inspection.steps.map((step) => ({
    kind: step.change.kind,
    target: step.change.target,
    expected: step.change.desired,
    actual: step.change.current,
    message: step.driftMessage,
  }));

  return {
    serial: device.serial,
    profileName: profile.name,
    guardMode: profile.guardMode,
    compliant: drifts.length === 0,
    driftCount: drifts.length,
    drifts,
  };
}
