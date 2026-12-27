import { z } from "zod";

import { validatePackageName, validateSettingKey } from "../adb/escape.js";
import {
  isRunAnyInBackgroundOp,
  normalizeAppopCommandName,
  resolveSafeAppopSetMode,
} from "../history/history.js";
import {
  PROFILE_APPOP_MODES,
  PROFILE_STANDBY_BUCKETS,
  type ProfileAppopMode,
  type ProfileStandbyBucket,
} from "./types.js";

export const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const PROFILE_APPOP_OP_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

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
