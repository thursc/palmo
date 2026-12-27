import { readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { validatePackageName } from "../adb/escape.js";
import type { NormalizedOem } from "../diag/diagnostics.js";
import { getDefaultPolicyPath } from "../paths.js";
import { PalmoError } from "../types.js";
import type {
  OemProtectedPolicy,
  ProtectedPackageOptions,
  SensitiveAppsPolicy,
  SensitivePackageOptions,
} from "./types.js";

const POLICY_PATTERN_RE =
  /^(?:android|[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+\*?|[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*\.\*)$/;

const PolicyPatternSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(POLICY_PATTERN_RE, "Invalid package pattern.");

const OemProtectedPolicySchema = z
  .object({
    version: z.literal(1),
    common: z.array(PolicyPatternSchema).min(1),
    oems: z.record(z.string().min(1), z.array(PolicyPatternSchema)),
  })
  .strict();

const SensitiveAppsPolicySchema = z
  .object({
    version: z.literal(1),
    categories: z.record(z.string().min(1), z.array(PolicyPatternSchema)).optional(),
    packages: z.array(PolicyPatternSchema).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasCategoryEntries =
      data.categories !== undefined &&
      Object.values(data.categories).some((list) => list.length > 0);
    const hasPackageEntries = data.packages !== undefined && data.packages.length > 0;

    if (!hasCategoryEntries && !hasPackageEntries) {
      ctx.addIssue({
        code: "custom",
        message: "Sensitive apps policy must contain at least one package pattern.",
      });
    }
  });

let cachedDefaultOemProtectedPolicy: OemProtectedPolicy | null = null;
let cachedDefaultSensitiveAppsPolicy: SensitiveAppsPolicy | null = null;

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "root";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
}

function readAndParseYamlFile(filePath: string, label: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_POLICY",
      message: `Failed to read ${label} policy file "${filePath}": ${detail}`,
      retryable: false,
    });
  }

  try {
    return parseYaml(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_POLICY",
      message: `Failed to parse YAML in ${label} policy file "${filePath}": ${detail}`,
      retryable: false,
    });
  }
}

export function loadOemProtectedPolicy(filePath?: string): OemProtectedPolicy {
  const resolvedPath = filePath ?? getDefaultPolicyPath("oem-protected.yaml");
  const parsedYaml = readAndParseYamlFile(resolvedPath, "oem-protected");
  const validated = OemProtectedPolicySchema.safeParse(parsedYaml);

  if (!validated.success) {
    throw new PalmoError({
      code: "INVALID_POLICY",
      message: `Invalid oem-protected policy "${resolvedPath}": ${formatZodIssues(validated.error)}`,
      retryable: false,
    });
  }

  const normalizedOems: Record<string, readonly string[]> = {};
  for (const [oemKey, patterns] of Object.entries(validated.data.oems)) {
    const normalizedKey = oemKey.trim().toLowerCase();
    if (normalizedKey.length === 0) {
      continue;
    }
    const existing = normalizedOems[normalizedKey] ?? [];
    normalizedOems[normalizedKey] = [...new Set([...existing, ...patterns])];
  }

  return {
    version: validated.data.version,
    common: [...new Set(validated.data.common)],
    oems: normalizedOems,
  };
}

export function loadSensitiveAppsPolicy(filePath?: string): SensitiveAppsPolicy {
  const resolvedPath = filePath ?? getDefaultPolicyPath("sensitive-apps.yaml");
  const parsedYaml = readAndParseYamlFile(resolvedPath, "sensitive-apps");
  const validated = SensitiveAppsPolicySchema.safeParse(parsedYaml);

  if (!validated.success) {
    throw new PalmoError({
      code: "INVALID_POLICY",
      message: `Invalid sensitive-apps policy "${resolvedPath}": ${formatZodIssues(validated.error)}`,
      retryable: false,
    });
  }

  const categories: Record<string, readonly string[]> = {};
  const flattened = new Set<string>();

  if (validated.data.categories !== undefined) {
    for (const [category, patterns] of Object.entries(validated.data.categories)) {
      const unique = [...new Set(patterns)];
      categories[category] = unique;
      for (const pattern of unique) {
        flattened.add(pattern);
      }
    }
  }

  if (validated.data.packages !== undefined) {
    for (const pattern of validated.data.packages) {
      flattened.add(pattern);
    }
  }

  return {
    version: validated.data.version,
    categories,
    packages: [...flattened],
  };
}

function getDefaultOemProtectedPolicy(): OemProtectedPolicy {
  if (cachedDefaultOemProtectedPolicy === null) {
    cachedDefaultOemProtectedPolicy = loadOemProtectedPolicy();
  }
  return cachedDefaultOemProtectedPolicy;
}

function getDefaultSensitiveAppsPolicy(): SensitiveAppsPolicy {
  if (cachedDefaultSensitiveAppsPolicy === null) {
    cachedDefaultSensitiveAppsPolicy = loadSensitiveAppsPolicy();
  }
  return cachedDefaultSensitiveAppsPolicy;
}

function validateExtraPatterns(patterns: readonly string[] | undefined): readonly string[] {
  if (patterns === undefined || patterns.length === 0) {
    return [];
  }
  for (const pattern of patterns) {
    const parsed = PolicyPatternSchema.safeParse(pattern);
    if (!parsed.success) {
      throw new PalmoError({
        code: "INVALID_POLICY",
        message: `Invalid package pattern "${pattern}" in policy override.`,
        retryable: false,
      });
    }
  }
  return patterns;
}

export function matchesPackagePattern(target: string, pattern: string): boolean {
  if (target.length === 0 || pattern.length === 0) {
    return false;
  }
  if (pattern.endsWith("*")) {
    const prefix = pattern.slice(0, -1);
    return prefix.length > 0 && target.startsWith(prefix);
  }
  return target === pattern;
}

export function isProtectedPackage(
  pkg: string,
  oem?: NormalizedOem | string,
  options: ProtectedPackageOptions = {},
): boolean {
  const policy =
    options.policy ??
    (options.policyPath !== undefined
      ? loadOemProtectedPolicy(options.policyPath)
      : getDefaultOemProtectedPolicy());
  const extraProtected = validateExtraPatterns(options.extraProtected);

  const patterns: string[] = [...policy.common, ...extraProtected];
  const normalizedOem = oem?.trim().toLowerCase();
  const matchedOemPatterns =
    normalizedOem !== undefined &&
    normalizedOem.length > 0 &&
    normalizedOem !== "other" &&
    Object.hasOwn(policy.oems, normalizedOem)
      ? policy.oems[normalizedOem]
      : undefined;

  if (matchedOemPatterns !== undefined) {
    patterns.push(...matchedOemPatterns);
  } else {
    for (const oemPatterns of Object.values(policy.oems)) {
      patterns.push(...oemPatterns);
    }
  }

  return patterns.some((pattern) => matchesPackagePattern(pkg, pattern));
}

export function assertMutablePackage(
  pkg: string,
  oem?: NormalizedOem | string,
  options: ProtectedPackageOptions = {},
): string {
  if (isProtectedPackage(pkg, oem, options)) {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Package "${pkg}" is protected by anti-bootloop policy and cannot be modified.`,
      retryable: false,
    });
  }

  return validatePackageName(pkg);
}

export function resolveSensitivePatterns(options: SensitivePackageOptions): readonly string[] {
  const policy =
    options.policy ??
    (options.policyPath !== undefined
      ? loadSensitiveAppsPolicy(options.policyPath)
      : getDefaultSensitiveAppsPolicy());
  const extra = validateExtraPatterns(options.extraSensitive);
  return extra.length > 0 ? [...policy.packages, ...extra] : policy.packages;
}

export function isSensitivePackage(
  pkg: string,
  options: SensitivePackageOptions = {},
): boolean {
  const patterns = resolveSensitivePatterns(options);
  return patterns.some((pattern) => matchesPackagePattern(pkg, pattern));
}
