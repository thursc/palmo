import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { validatePackageName } from "../adb/escape.js";
import type {
  AdbTransport,
  ShellExecResult,
} from "../adb/transport.js";
import type { NormalizedOem } from "../diag/diagnostics.js";
import { getDefaultPolicyPath } from "../paths.js";
import { PalmoError } from "../types.js";

export type GuardMode = "strict" | "open";

export type UiGuardBlockReason =
  | "FORCE_STRICT_ENFORCED"
  | "UI_LOCKED_BY_DEFAULT"
  | "DUMP_PARSE_FAILED"
  | "KEYGUARD_ACTIVE"
  | "NOTIFICATION_SHADE_ACTIVE"
  | "FLAG_SECURE_ACTIVE"
  | "SENSITIVE_APP_VISIBLE";

export interface OemProtectedPolicy {
  readonly version: number;
  readonly common: readonly string[];
  readonly oems: Readonly<Record<string, readonly string[]>>;
}

export interface SensitiveAppsPolicy {
  readonly version: number;
  readonly categories: Readonly<Record<string, readonly string[]>>;
  readonly packages: readonly string[];
}

export interface ProtectedPackageOptions {
  readonly policy?: OemProtectedPolicy;
  readonly policyPath?: string;
  readonly extraProtected?: readonly string[];
}

export interface SensitivePackageOptions {
  readonly policy?: SensitiveAppsPolicy;
  readonly policyPath?: string;
  readonly extraSensitive?: readonly string[];
}

export interface UiAccessOptions {
  readonly mode: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly allowUi?: boolean;
  readonly sensitivePolicy?: SensitiveAppsPolicy;
  readonly sensitivePolicyPath?: string;
  readonly extraSensitiveApps?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export function isForceStrictEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PALMO_FORCE_STRICT;
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

export function isForceStrictEnforced(
  ...envs: ReadonlyArray<NodeJS.ProcessEnv | undefined>
): boolean {
  if (isForceStrictEnabled(process.env)) {
    return true;
  }
  for (const env of envs) {
    if (env !== undefined && isForceStrictEnabled(env)) {
      return true;
    }
  }
  return false;
}

export interface UiVisibleWindowContext {
  readonly identity: string;
  readonly packageName: string | null;
  readonly explicitPackageName: string | null;
  readonly isSystemBar: boolean;
}

export interface UiWindowContext {
  readonly activityComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly visibleWindows: readonly string[];
  readonly resumedPackages: readonly string[];
  readonly currentFocusPackages: readonly (string | null)[];
  readonly visibleWindowDetails: readonly UiVisibleWindowContext[];
  readonly displayRotations: readonly string[];
  readonly hasConflictingRotations: boolean;
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
}

export interface UiAccessResult {
  readonly allowed: boolean;
  readonly mode: GuardMode;
  readonly reason?: UiGuardBlockReason;
  readonly message: string;
  readonly matchedPackages: readonly string[];
  readonly visiblePackages: readonly string[];
  readonly windowContext?: UiWindowContext;
}

export interface ParsedActivitiesDump {
  readonly recognized: boolean;
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly visiblePackages: readonly string[];
  readonly visibleComponents: readonly string[];
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
  readonly resumedPackages: readonly string[];
  readonly displayRotations: readonly string[];
  readonly rotationValues: readonly number[];
}

export interface ParsedWindowEntry {
  readonly windowToken: string | null;
  readonly title: string;
  readonly packageName: string | null;
  readonly explicitPackageName: string | null;
  readonly component: string | null;
  readonly visible: boolean;
  readonly hasVisibilityAttrs: boolean;
  readonly hasInspectableAttrs: boolean;
  readonly hasFlagSecure: boolean;
  readonly isKeyguardWindow: boolean;
  readonly isNotificationShade: boolean;
  readonly isCredentialUi: boolean;
  readonly isInputMethod: boolean;
  readonly isSystemBar: boolean;
}

export interface ParsedWindowsDump {
  readonly recognized: boolean;
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly windows: readonly ParsedWindowEntry[];
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly currentFocusPackages: readonly (string | null)[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
  readonly displayRotations: readonly string[];
  readonly rotationValues: readonly number[];
}

const FLAG_SECURE_BIT = 0x2000;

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

function resolveSensitivePatterns(options: SensitivePackageOptions): readonly string[] {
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

function expandComponentClassName(component: string): {
  readonly packageName: string;
  readonly fullClassName: string;
} | null {
  const slashIndex = component.indexOf("/");
  if (slashIndex <= 0 || slashIndex === component.length - 1) {
    return null;
  }
  const packageName = component.slice(0, slashIndex);
  const classPart = component.slice(slashIndex + 1);
  const fullClassName = classPart.startsWith(".") ? `${packageName}${classPart}` : classPart;
  return { packageName, fullClassName };
}

const COMPONENT_RE =
  /\b([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)(?=$|[\s},;)])/;
const COMPONENT_GLOBAL_RE = new RegExp(COMPONENT_RE.source, "g");

function extractComponentFromText(text: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const match = COMPONENT_RE.exec(text);
  const pkg = match?.[1];
  const cls = match?.[2];
  if (pkg === undefined || cls === undefined) {
    return null;
  }
  return {
    packageName: pkg,
    component: `${pkg}/${cls}`,
  };
}

function extractAllComponentsFromText(text: string): readonly {
  readonly packageName: string;
  readonly component: string;
}[] {
  const results: { readonly packageName: string; readonly component: string }[] = [];
  for (const match of text.matchAll(COMPONENT_GLOBAL_RE)) {
    const pkg = match[1];
    const cls = match[2];
    if (pkg !== undefined && cls !== undefined) {
      results.push({
        packageName: pkg,
        component: `${pkg}/${cls}`,
      });
    }
  }
  return results;
}

const ACTIVITIES_RECOGNIZED_RE =
  /ACTIVITY MANAGER ACTIVITIES|^\s*Display #\d+|^\s*(?:RootTask|Task|Stack)\s*[#{]|\b(?:mResumedActivity|ResumedActivity|topResumedActivity|mFocusedApp)\s*[:=]|\b(?:KeyguardController|mKeyguardShowing|mAodShowing)\b/im;

const KEYGUARD_ACTIVE_RE =
  /\b(?:mKeyguardShowing|KeyguardShowing|mAodShowing|isKeyguardLocked|mShowingLockscreen|mDreamingLockscreen|keyguard)\s*=\s*true\b/i;

const DIRECT_RESUMED_ACTIVITY_RE =
  /\b(?:mResumedActivity|ResumedActivity|topResumedActivity)\s*[:=]\s*([^\r\n]+)/g;
const ACTIVITIES_DISPLAY_ROTATION_RE =
  /\b(?:mCurrentRotation|curRotation|displayRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/g;

const ACTIVITY_RECORD_HEADER_RE = /^\s*(?:\*\s*(?:Hist #\d+:\s*)?)?ActivityRecord\{[^\r\n]*/;
const IGNORED_ACTIVITY_CONTEXT_RE =
  /\b(?:m?LastPausedActivity|mLastNoHistoryActivity|mLastWakeup|mSleepingActivities)\b/;
const ACTIVITY_BOUNDARY_RE = /^\s*(?:Display #\d+|RootTask\s*#|Task\{|Stack\s*#|KeyguardController:)/;
const ACTIVITY_FOCUS_SECTION_RESET_RE =
  /^\s*(?:ACTIVITY MANAGER ACTIVITIES\b|Display #\d+\b)/i;
const ACTIVITY_IGNORED_FOCUS_SECTION_RE =
  /^\s*(?:ACTIVITY MANAGER (?!ACTIVITIES\b)|Recent tasks\b|\*\s*Recent #\d+|(?:\S+\s+){0,3}Event Log\b|(?:\S+\s+){0,3}History(?:\s*\([^)]*\))?\s*:|Historical\b|m?LastPausedActivity\s*:\s*$)/i;
const ACTIVITY_VISIBLE_ATTR_RE =
  /\b(?:mVisible|mVisibleRequested|visible)\s*=\s*true\b|\bstate\s*=\s*RESUMED\b/;
const ACTIVITY_RESUMED_ATTR_RE = /\bstate\s*=\s*RESUMED\b/;

function normalizeDisplayRotation(rawToken: string): number | null {
  switch (rawToken) {
    case "0":
      return 0;
    case "1":
    case "90":
      return 1;
    case "2":
    case "180":
      return 2;
    case "3":
    case "270":
      return 3;
    default:
      return null;
  }
}

// AccessibilityWindowsPopulator lists handles as "Display #0: [...]" without opening a section.
const DISPLAY_SECTION_HEADER_RE = /^\s*Display #(\d+)\b(?!\s*:\s*\[)/;

function extractScopedDisplayRotations(
  lines: readonly string[],
  sourceTag: "act" | "win",
  regex: RegExp,
): { readonly entries: readonly string[]; readonly values: readonly number[] } {
  const entries: string[] = [];
  const values: number[] = [];
  const seenCounts = new Map<string, number>();
  let currentDisplay = "default";

  for (const line of lines) {
    const displayMatch = DISPLAY_SECTION_HEADER_RE.exec(line);
    if (displayMatch?.[1] !== undefined) {
      currentDisplay = displayMatch[1];
    }
    for (const match of line.matchAll(regex)) {
      const token = match[1];
      if (token === undefined) {
        continue;
      }
      const normalized = normalizeDisplayRotation(token);
      if (normalized === null) {
        continue;
      }
      const scopeKey = `${sourceTag}:${currentDisplay}`;
      const occ = seenCounts.get(scopeKey) ?? 0;
      seenCounts.set(scopeKey, occ + 1);
      entries.push(`${scopeKey}#${occ}=${normalized}`);
      values.push(normalized);
    }
  }

  return { entries, values };
}

function leadingIndent(line: string): number {
  const idx = line.search(/\S/);
  return idx === -1 ? line.length : idx;
}

const WINDOW_TOKEN_RE = /^([0-9a-fA-F]+)\s+/;
const WINDOW_TITLE_WITH_USER_RE = /\bu\d+\s+(.+)$/;
const WINDOW_TITLE_FALLBACK_RE = /^[0-9a-fA-F]+\s+(.+)$/;
const KEYGUARD_TITLE_RE =
  /\b(?:Keyguard|StatusBarKeyguard|KeyguardBouncer|KeyguardScrim|Bouncer)\b/i;
const NOTIFICATION_SHADE_TITLE_RE = /\b(?:NotificationShade|StatusBarExpanded)\b/i;
const CREDENTIAL_UI_RE =
  /\b(?:BiometricPrompt|ConfirmDeviceCredential|ConfirmLock(?:Pattern|Password|PIN)|GrantCredentialsPermission)\b/i;
const STRUCTURAL_CURRENT_FOCUS_LINE_RE = /^\s*mCurrentFocus\s*=\s*(.*)$/;
const STRUCTURAL_FOCUSED_APP_LINE_RE = /^\s*mFocusedApp\s*=\s*(.*)$/;
const CURRENT_FOCUS_VALUE_RE = /^Window\{([^}]*)\}$/;
const EXACT_COMPONENT_RE =
  /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)$/;
const FOCUSED_APP_RECORD_BODY_RE =
  /^[0-9A-Za-z]+\s+u-?\d+\s+([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)(?:\s+(?:t-?\d+|d\d+|f))*$/;
const FOCUSED_APP_ACTIVITY_RECORD_RE = /^ActivityRecord\{([^{}]+)\}$/;
const FOCUSED_APP_TOKEN_RE = /^Token\{[0-9A-Za-z]+\s+(ActivityRecord\{[^{}]+\})\}$/;
const FOCUSED_APP_WINDOW_TOKEN_DIRECT_RE = /^AppWindowToken\{([^{}]+)\}$/;
const FOCUSED_APP_WINDOW_TOKEN_WRAPPED_RE =
  /^AppWindowToken\{[0-9A-Za-z]+\s+(?:token=)?(ActivityRecord\{[^{}]+\}|Token\{[0-9A-Za-z]+\s+ActivityRecord\{[^{}]+\}\})\}$/;

function extractComponentFromRecordBody(body: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const match = FOCUSED_APP_RECORD_BODY_RE.exec(body.trim());
  const pkg = match?.[1];
  const cls = match?.[2];
  if (pkg === undefined || cls === undefined) {
    return null;
  }
  return {
    packageName: pkg,
    component: `${pkg}/${cls}`,
  };
}

function parseFocusedAppComponent(rhs: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const exactMatch = EXACT_COMPONENT_RE.exec(rhs);
  if (exactMatch?.[1] !== undefined && exactMatch[2] !== undefined) {
    return {
      packageName: exactMatch[1],
      component: `${exactMatch[1]}/${exactMatch[2]}`,
    };
  }

  const activityRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(rhs);
  if (activityRecordMatch?.[1] !== undefined) {
    return extractComponentFromRecordBody(activityRecordMatch[1]);
  }

  const tokenMatch = FOCUSED_APP_TOKEN_RE.exec(rhs);
  if (tokenMatch?.[1] !== undefined) {
    const innerRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(tokenMatch[1]);
    return innerRecordMatch?.[1] !== undefined
      ? extractComponentFromRecordBody(innerRecordMatch[1])
      : null;
  }

  const appWindowTokenWrappedMatch = FOCUSED_APP_WINDOW_TOKEN_WRAPPED_RE.exec(rhs);
  if (appWindowTokenWrappedMatch?.[1] !== undefined) {
    const inner = appWindowTokenWrappedMatch[1];
    const innerRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(inner);
    if (innerRecordMatch?.[1] !== undefined) {
      return extractComponentFromRecordBody(innerRecordMatch[1]);
    }
    const innerTokenMatch = FOCUSED_APP_TOKEN_RE.exec(inner);
    if (innerTokenMatch?.[1] !== undefined) {
      const nestedRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(innerTokenMatch[1]);
      return nestedRecordMatch?.[1] !== undefined
        ? extractComponentFromRecordBody(nestedRecordMatch[1])
        : null;
    }
    return null;
  }

  const appWindowTokenDirectMatch = FOCUSED_APP_WINDOW_TOKEN_DIRECT_RE.exec(rhs);
  if (appWindowTokenDirectMatch?.[1] !== undefined) {
    return extractComponentFromRecordBody(appWindowTokenDirectMatch[1]);
  }

  return null;
}

function extractWindowToken(insideBraces: string): string | null {
  const match = WINDOW_TOKEN_RE.exec(insideBraces.trim());
  return match?.[1] !== undefined ? match[1].toLowerCase() : null;
}

function extractWindowTitle(insideBraces: string): string {
  const trimmed = insideBraces.trim();
  const withUser = WINDOW_TITLE_WITH_USER_RE.exec(trimmed);
  if (withUser?.[1] !== undefined) {
    return withUser[1].trim();
  }
  const fallback = WINDOW_TITLE_FALLBACK_RE.exec(trimmed);
  if (fallback?.[1] !== undefined) {
    return fallback[1].trim();
  }
  return trimmed;
}

function normalizeComponentKey(component: string): string {
  const trimmed = component.trim();
  const expanded = expandComponentClassName(trimmed);
  if (expanded !== null) {
    return `${expanded.packageName}/${expanded.fullClassName}`;
  }
  return trimmed;
}

function formatWindowIdentity(windowToken: string | null, title: string): string {
  const trimmed = title.trim();
  const extracted = extractComponentFromText(trimmed);
  const normalizedTitle =
    extracted !== null && extracted.component === trimmed
      ? normalizeComponentKey(extracted.component)
      : trimmed;
  return windowToken !== null ? `${windowToken}|${normalizedTitle}` : normalizedTitle;
}

interface ExtractedFocusMetadata {
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly extractedPackages: readonly string[];
  readonly extractedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
}

function extractFocusMetadataFromLines(lines: readonly string[]): ExtractedFocusMetadata {
  let keyguardActive = false;
  let notificationShadeActive = false;
  let hasUnresolvedCurrentFocus = false;
  let hasUnresolvedFocusedApp = false;
  const focusedPackages = new Set<string>();
  const focusedComponents = new Set<string>();
  const extractedPackages = new Set<string>();
  const extractedComponents = new Set<string>();
  const focusedAppComponents = new Set<string>();
  const currentFocusWindows = new Set<string>();

  for (const line of lines) {
    const currentFocusMatch = STRUCTURAL_CURRENT_FOCUS_LINE_RE.exec(line);
    if (currentFocusMatch?.[1] !== undefined) {
      const rhs = currentFocusMatch[1].trim();
      const winMatch = CURRENT_FOCUS_VALUE_RE.exec(rhs);
      const inside = winMatch?.[1]?.trim() ?? "";
      if (winMatch === null || inside.length === 0) {
        hasUnresolvedCurrentFocus = true;
        continue;
      }
      const token = extractWindowToken(inside);
      const title = extractWindowTitle(inside);
      if (title.length === 0) {
        hasUnresolvedCurrentFocus = true;
        continue;
      }
      currentFocusWindows.add(formatWindowIdentity(token, title));
      if (KEYGUARD_TITLE_RE.test(title)) {
        keyguardActive = true;
      }
      if (NOTIFICATION_SHADE_TITLE_RE.test(title)) {
        notificationShadeActive = true;
      }
      const extracted = extractComponentFromText(title);
      if (extracted !== null) {
        focusedPackages.add(extracted.packageName);
        focusedComponents.add(extracted.component);
        extractedPackages.add(extracted.packageName);
        extractedComponents.add(extracted.component);
      } else if (CREDENTIAL_UI_RE.test(title)) {
        focusedComponents.add(`com.android.systemui/${title}`);
      }
      continue;
    }

    const focusedAppMatch = STRUCTURAL_FOCUSED_APP_LINE_RE.exec(line);
    if (focusedAppMatch?.[1] !== undefined) {
      const rhs = focusedAppMatch[1].trim();
      const parsed =
        rhs.length === 0 || /^null\b/i.test(rhs) ? null : parseFocusedAppComponent(rhs);
      if (parsed === null) {
        hasUnresolvedFocusedApp = true;
        for (const fallback of extractAllComponentsFromText(rhs)) {
          focusedPackages.add(fallback.packageName);
          focusedComponents.add(fallback.component);
        }
        continue;
      }
      focusedPackages.add(parsed.packageName);
      focusedComponents.add(parsed.component);
      extractedPackages.add(parsed.packageName);
      extractedComponents.add(parsed.component);
      focusedAppComponents.add(normalizeComponentKey(parsed.component));
    }
  }

  return {
    keyguardActive,
    notificationShadeActive,
    focusedPackages: [...focusedPackages],
    focusedComponents: [...focusedComponents],
    extractedPackages: [...extractedPackages],
    extractedComponents: [...extractedComponents],
    focusedAppComponents: [...focusedAppComponents],
    currentFocusWindows: [...currentFocusWindows].sort(),
    hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp,
  };
}

function extractStructuralActivityFocusLines(lines: readonly string[]): readonly string[] {
  const candidateLines: string[] = [];
  let inIgnoredSection = false;
  let ignoredBlockIndent: number | null = null;
  let activityRecordIndent: number | null = null;

  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    if (ACTIVITY_FOCUS_SECTION_RESET_RE.test(line)) {
      inIgnoredSection = false;
      ignoredBlockIndent = null;
      activityRecordIndent = null;
      continue;
    }

    if (inIgnoredSection) {
      continue;
    }

    const indent = leadingIndent(line);

    if (ignoredBlockIndent !== null) {
      if (indent > ignoredBlockIndent) {
        continue;
      }
      ignoredBlockIndent = null;
    }

    if (activityRecordIndent !== null) {
      if (indent > activityRecordIndent) {
        continue;
      }
      activityRecordIndent = null;
    }

    if (ACTIVITY_IGNORED_FOCUS_SECTION_RE.test(line)) {
      inIgnoredSection = true;
      continue;
    }

    if (IGNORED_ACTIVITY_CONTEXT_RE.test(line)) {
      ignoredBlockIndent = indent;
      continue;
    }

    if (ACTIVITY_RECORD_HEADER_RE.test(line)) {
      activityRecordIndent = indent;
      continue;
    }

    candidateLines.push(line);
  }

  return candidateLines;
}

function resolveCurrentFocusPackages(
  currentFocusWindows: readonly string[],
  windows: readonly ParsedWindowEntry[],
): readonly (string | null)[] {
  return currentFocusWindows.map((focusIdentity) => {
    const matched = windows.filter(
      (win) => win.visible && formatWindowIdentity(win.windowToken, win.title) === focusIdentity,
    );
    if (matched.length === 0) {
      return null;
    }
    const pkgs = new Set<string>();
    for (const win of matched) {
      if (win.explicitPackageName === null) {
        return null;
      }
      pkgs.add(win.explicitPackageName);
    }
    if (pkgs.size !== 1) {
      return null;
    }
    return [...pkgs][0] ?? null;
  });
}

export function parseActivitiesDump(stdout: string): ParsedActivitiesDump {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const recognized = ACTIVITIES_RECOGNIZED_RE.test(normalized);
  if (!recognized) {
    return {
      recognized: false,
      keyguardActive: false,
      notificationShadeActive: false,
      visiblePackages: [],
      visibleComponents: [],
      focusedPackages: [],
      focusedComponents: [],
      focusedAppComponents: [],
      currentFocusWindows: [],
      hasUnresolvedCurrentFocus: false,
      hasUnresolvedFocusedApp: false,
      resumedPackages: [],
      displayRotations: [],
      rotationValues: [],
    };
  }

  const lines = normalized.split("\n");
  const focusMetadata = extractFocusMetadataFromLines(extractStructuralActivityFocusLines(lines));
  const keyguardActive = KEYGUARD_ACTIVE_RE.test(normalized) || focusMetadata.keyguardActive;
  const notificationShadeActive = focusMetadata.notificationShadeActive;
  const visiblePackages = new Set<string>(focusMetadata.extractedPackages);
  const visibleComponents = new Set<string>(focusMetadata.extractedComponents);
  const resumedPackages = new Set<string>();

  for (const match of normalized.matchAll(DIRECT_RESUMED_ACTIVITY_RE)) {
    const fragment = match[1];
    if (fragment === undefined) {
      continue;
    }
    const extracted = extractComponentFromText(fragment);
    if (extracted !== null) {
      visiblePackages.add(extracted.packageName);
      visibleComponents.add(extracted.component);
      resumedPackages.add(extracted.packageName);
    }
  }

  const parsedRotations = extractScopedDisplayRotations(
    lines,
    "act",
    ACTIVITIES_DISPLAY_ROTATION_RE,
  );
  let currentRecord: {
    readonly packageName: string;
    readonly component: string;
    readonly indent: number;
  } | null = null;

  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    if (ACTIVITY_BOUNDARY_RE.test(line) || IGNORED_ACTIVITY_CONTEXT_RE.test(line)) {
      currentRecord = null;
      continue;
    }

    const indent = leadingIndent(line);

    if (ACTIVITY_RECORD_HEADER_RE.test(line)) {
      const extracted = extractComponentFromText(line);
      currentRecord =
        extracted !== null
          ? {
              packageName: extracted.packageName,
              component: extracted.component,
              indent,
            }
          : null;
      if (currentRecord !== null && ACTIVITY_VISIBLE_ATTR_RE.test(line)) {
        visiblePackages.add(currentRecord.packageName);
        visibleComponents.add(currentRecord.component);
        if (ACTIVITY_RESUMED_ATTR_RE.test(line)) {
          resumedPackages.add(currentRecord.packageName);
        }
      }
      continue;
    }

    if (currentRecord !== null) {
      if (indent <= currentRecord.indent) {
        currentRecord = null;
        continue;
      }
      if (ACTIVITY_VISIBLE_ATTR_RE.test(line)) {
        visiblePackages.add(currentRecord.packageName);
        visibleComponents.add(currentRecord.component);
        if (ACTIVITY_RESUMED_ATTR_RE.test(line)) {
          resumedPackages.add(currentRecord.packageName);
        }
      }
    }
  }

  return {
    recognized: true,
    keyguardActive,
    notificationShadeActive,
    visiblePackages: [...visiblePackages],
    visibleComponents: [...visibleComponents],
    focusedPackages: focusMetadata.focusedPackages,
    focusedComponents: focusMetadata.focusedComponents,
    focusedAppComponents: focusMetadata.focusedAppComponents,
    currentFocusWindows: focusMetadata.currentFocusWindows,
    hasUnresolvedCurrentFocus: focusMetadata.hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp: focusMetadata.hasUnresolvedFocusedApp,
    resumedPackages: [...resumedPackages],
    displayRotations: parsedRotations.entries,
    rotationValues: parsedRotations.values,
  };
}

const WINDOWS_RECOGNIZED_RE =
  /WINDOW MANAGER WINDOWS|^\s*Window #\d+\s+Window\{|\bmCurrentFocus\s*=/im;

const WINDOW_HEADER_RE = /^\s*Window #\d+\s+Window\{(.*)\}\s*:?\s*$/i;
const WINDOW_TYPE_KEY_RE = /(?<![A-Za-z0-9_])(?:ty|type)[ \t]*=[ \t]*/gi;
const VALID_TYPE_KEY_DELIM_RE = /^[\s,({]$/;
const VALID_WINDOW_TYPE_VALUE_RE = /^(?:[A-Za-z][A-Za-z0-9_]*|[1-9]\d*)$/;
const INPUT_METHOD_TYPE_VALUE_RE = /^(?:(?:TYPE_)?INPUT_METHOD|2011)$/i;
const SYSTEM_BAR_TYPE_VALUE_RE =
  /^(?:(?:TYPE_)?(?:STATUS_BAR|NAVIGATION_BAR|NAVIGATION_BAR_PANEL)|2000|2019|2024)$/i;
const NOTIFICATION_SHADE_TYPE_VALUE_RE = /^(?:TYPE_)?NOTIFICATION_SHADE$/i;
const WINDOWS_DISPLAY_ROTATION_RE =
  /\b(?:mCurrentRotation|curRotation|displayRotation|mRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/g;
const WINDOW_PACKAGE_RE = /\bpackage[ \t]*=[ \t]*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\b/;
const WINDOW_EXPLICIT_VISIBLE_RE = /\b(?:isVisible|isOnScreen)\s*=\s*true\b/;
const WINDOW_EXPLICIT_HIDDEN_RE =
  /\b(?:isVisible|isOnScreen|mHasSurface)\s*=\s*false\b|\bmViewVisibility\s*=\s*0x[48]\b/i;
const WINDOW_VISIBILITY_ATTR_RE =
  /\b(?:isVisible|isOnScreen|mHasSurface)\s*=\s*(?:true|false)\b|\bmViewVisibility\s*=\s*0x[0-9a-f]+\b/i;
const WINDOW_FLAGS_KEY_RE = /(?<![A-Za-z0-9_])(?:fl|flags)[ \t]*=[ \t]*/g;
const VALID_FLAG_KEY_DELIM_RE = /^[\s,({]$/;
const NEXT_ATTR_KEY_RE = /(?:^|[\s,]+)[A-Za-z_][A-Za-z0-9_]*[ \t]*=/;
const EXPLICIT_HEX_FLAG_RE = /^(?:0x|#)[0-9a-fA-F]{1,8}$/;
const BARE_HEX_FLAG_RE = /^[0-9a-fA-F]{1,8}$/;
const VALID_FLAG_TOKEN_RE = /^(?:[A-Z][A-Z0-9_]*|(?:0x|#)?[0-9a-fA-F]{1,8})$/;
const INSETS_FRAME_PROVIDER_RE = /(?:^|[\s,[])InsetsFrameProvider\s*:\s*/g;
const INSETS_PROVIDER_BRACKET_FLAGS_RE = /^\[([^[\]\r\n{}]*)\]$/;
const INSETS_PROVIDER_DISALLOWED_RE =
  /\b(?:FLAG_SECURE|isSecure|isVisible|isOnScreen|mHasSurface|mViewVisibility)\b/i;
const INSETS_PROVIDER_FORBIDDEN_FLAG_KEY_RE = /(?<![A-Za-z0-9_])fl[ \t]*=/;
const INSETS_PROVIDER_ANY_FLAG_KEY_RE = /(?<![A-Za-z0-9_])(?:fl|flags)[ \t]*=/;
const INSETS_PROVIDER_TOP_ENTRY_RE = /^([A-Za-z][A-Za-z0-9_]*)[ \t]*=[ \t]*(.+)$/;
const INSETS_PROVIDER_NESTED_KEY_RE = /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/g;
const ALLOWED_INSETS_PROVIDER_TOP_KEYS: ReadonlySet<string> = new Set([
  "id",
  "index",
  "type",
  "source",
  "flags",
  "insetsSize",
  "insetsSizeOverrides",
  "insetsSizeOverride",
  "minimalInsetsSizeInDisplayCutoutSafe",
  "mMinimalInsetsSizeInDisplayCutoutSafe",
  "boundingRects",
  "arbitraryRectangle",
]);
const ALLOWED_INSETS_PROVIDER_NESTED_KEYS: ReadonlySet<string> = new Set([
  "windowType",
  "insetsSize",
  "left",
  "top",
  "right",
  "bottom",
  "width",
  "height",
]);
const LOW_INDENT_MATTRS_TAIL_TOKEN_RE =
  /^(?:dimAmount|dimDuration|naviIconColor|alpha|blurBehindRadius|screenBrightness|buttonBrightness|rotationAnimation|userActivityTimeout|dvrrWindowFrameRateHint|samsungFlags|extensionFlags)=(?:[+-]?(?:\d+(?:\.\d+)?|0x[0-9a-fA-F]+)|true|false)$/;
const MATTRS_VALUED_MARKER_RE = /(?:^|[\s,({])(?:ty|type|fmt)[ \t]*=[ \t]*[A-Za-z0-9_.-]+/;
const MATTRS_EMPTY_MARKER_RE =
  /(?:^|[\s,({])(?:ty|type|fmt)[ \t]*=[ \t]*(?=$|[\r\n,)}]|[A-Za-z_][A-Za-z0-9_]*[ \t]*=)/;
const KEYGUARD_TYPE_RE = /\b(?:ty|type)[ \t]*=[ \t]*(?:TYPE_)?KEYGUARD\b/i;

function extractWindowTypeToken(text: string, valueStartIndex: number): string {
  const rest = text.slice(valueStartIndex);
  const delimMatch = /[\s,)}]/.exec(rest);
  return delimMatch !== null ? rest.slice(0, delimMatch.index) : rest;
}

function inspectWindowTypeFields(text: string): {
  readonly count: number;
  readonly allValid: boolean;
  readonly isInputMethodType: boolean;
  readonly hasExplicitNonImeType: boolean;
  readonly isSystemBarType: boolean;
  readonly hasExplicitNonSystemBarType: boolean;
  readonly isNotificationShadeType: boolean;
} {
  let count = 0;
  let allValid = true;
  let sawIme = false;
  let sawNonIme = false;
  let sawSystemBar = false;
  let sawNonSystemBar = false;
  let isNotificationShadeType = false;

  for (const match of text.matchAll(WINDOW_TYPE_KEY_RE)) {
    count += 1;
    const matchIndex = match.index ?? 0;
    const leadingDelim = matchIndex > 0 ? text[matchIndex - 1] : undefined;
    if (leadingDelim !== undefined && !VALID_TYPE_KEY_DELIM_RE.test(leadingDelim)) {
      allValid = false;
      sawNonIme = true;
      sawNonSystemBar = true;
    }
    const valueStart = matchIndex + match[0].length;
    const token = extractWindowTypeToken(text, valueStart);
    if (token.length === 0 || !VALID_WINDOW_TYPE_VALUE_RE.test(token)) {
      allValid = false;
      sawNonIme = true;
      sawNonSystemBar = true;
      continue;
    }
    if (NOTIFICATION_SHADE_TYPE_VALUE_RE.test(token)) {
      isNotificationShadeType = true;
    }
    if (INPUT_METHOD_TYPE_VALUE_RE.test(token)) {
      sawIme = true;
    } else {
      sawNonIme = true;
    }
    if (SYSTEM_BAR_TYPE_VALUE_RE.test(token)) {
      sawSystemBar = true;
    } else {
      sawNonSystemBar = true;
    }
  }

  return {
    count,
    allValid,
    isInputMethodType: allValid && sawIme && !sawNonIme,
    hasExplicitNonImeType: sawNonIme,
    isSystemBarType: allValid && sawSystemBar && !sawNonSystemBar,
    hasExplicitNonSystemBarType: sawNonSystemBar,
    isNotificationShadeType,
  };
}

function extractFlagTokensFromMatch(text: string, valueStartIndex: number): readonly string[] {
  const rest = text.slice(valueStartIndex);
  const lineEndMatch = /[\r\n}]/.exec(rest);
  const rawSegment = lineEndMatch !== null ? rest.slice(0, lineEndMatch.index) : rest;
  const nextKeyMatch = NEXT_ATTR_KEY_RE.exec(rawSegment);
  const segment =
    nextKeyMatch !== null ? rawSegment.slice(0, nextKeyMatch.index) : rawSegment;

  return segment.split(/[\s|,()]+/).filter((token) => token.length > 0);
}

interface ExtractedMattrs {
  readonly body: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

function extractBalancedMattrs(blockText: string): ExtractedMattrs | null {
  const mattrsRe = /\bmAttrs\s*=\s*/g;
  const match = mattrsRe.exec(blockText);
  if (match === null) {
    return null;
  }
  // A valid WindowState block has a single mAttrs field; fail-closed if duplicated.
  if (mattrsRe.exec(blockText) !== null) {
    return null;
  }

  const openIndex = match.index + match[0].length;
  if (blockText[openIndex] !== "{") {
    return null;
  }

  let depth = 0;
  for (let i = openIndex; i < blockText.length; i += 1) {
    const ch = blockText[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: blockText.slice(openIndex + 1, i),
          bodyStart: openIndex + 1,
          bodyEnd: i,
        };
      }
    }
  }

  return null;
}

function splitTopLevelProviderEntries(providerBody: string): readonly string[] | null {
  const entries: string[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let start = 0;

  for (let i = 0; i < providerBody.length; i += 1) {
    const ch = providerBody[i];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) {
        return null;
      }
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        return null;
      }
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return null;
      }
    } else if (ch === "," && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      entries.push(providerBody.slice(start, i));
      start = i + 1;
    }
  }

  if (braceDepth !== 0 || bracketDepth !== 0 || parenDepth !== 0) {
    return null;
  }

  entries.push(providerBody.slice(start));
  return entries;
}

function isValidInsetsProviderBody(providerBody: string): boolean {
  if (
    providerBody.trim().length === 0 ||
    providerBody.includes(";") ||
    INSETS_PROVIDER_DISALLOWED_RE.test(providerBody) ||
    INSETS_PROVIDER_FORBIDDEN_FLAG_KEY_RE.test(providerBody)
  ) {
    return false;
  }

  const entries = splitTopLevelProviderEntries(providerBody);
  if (entries === null || entries.length === 0) {
    return false;
  }

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const entryMatch = INSETS_PROVIDER_TOP_ENTRY_RE.exec(entry);
    if (entryMatch?.[1] === undefined || entryMatch[2] === undefined) {
      return false;
    }

    const key = entryMatch[1];
    const value = entryMatch[2].trim();
    if (!ALLOWED_INSETS_PROVIDER_TOP_KEYS.has(key)) {
      return false;
    }

    if (key === "flags") {
      const bracketMatch = INSETS_PROVIDER_BRACKET_FLAGS_RE.exec(value);
      if (bracketMatch === null) {
        return false;
      }
      const inside = (bracketMatch[1] ?? "").trim();
      if (inside.length > 0) {
        const tokens = inside.split(/[\s,|]+/).filter((token) => token.length > 0);
        if (
          tokens.length === 0 ||
          tokens.some(
            (token) =>
              !VALID_FLAG_TOKEN_RE.test(token) ||
              token === "SECURE" ||
              token === "FLAG_SECURE",
          )
        ) {
          return false;
        }
      }
      continue;
    }

    if (INSETS_PROVIDER_ANY_FLAG_KEY_RE.test(value)) {
      return false;
    }

    for (const nestedMatch of value.matchAll(INSETS_PROVIDER_NESTED_KEY_RE)) {
      const nestedKey = nestedMatch[1];
      if (nestedKey === undefined || !ALLOWED_INSETS_PROVIDER_NESTED_KEYS.has(nestedKey)) {
        return false;
      }
    }
  }

  return true;
}

function sanitizeMattrsBody(mattrsBody: string): {
  readonly sanitized: string;
  readonly malformed: boolean;
} {
  let result = "";
  let cursor = 0;

  INSETS_FRAME_PROVIDER_RE.lastIndex = 0;
  while (true) {
    const match = INSETS_FRAME_PROVIDER_RE.exec(mattrsBody);
    if (match === null) {
      break;
    }

    const matchStart = match.index;
    const prefixChar = mattrsBody[matchStart];
    const providerStart =
      prefixChar !== undefined && /[\s,[]/.test(prefixChar) ? matchStart + 1 : matchStart;
    const openBraceIndex = matchStart + match[0].length;

    if (mattrsBody[openBraceIndex] !== "{") {
      // Abort immediately (O(N)) and keep raw mattrsBody intact for fail-closed + FLAG_SECURE checks.
      return { sanitized: mattrsBody, malformed: true };
    }

    let depth = 0;
    let closeBraceIndex = -1;
    for (let i = openBraceIndex; i < mattrsBody.length; i += 1) {
      const ch = mattrsBody[i];
      if (ch === "\r" || ch === "\n") {
        // InsetsFrameProvider.toString() is single-line; never let an unclosed brace swallow later fl= lines.
        break;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBraceIndex = i;
          break;
        }
      }
    }

    if (closeBraceIndex === -1) {
      // Abort on first unbalanced provider to prevent O(N^2) scanning on nested unclosed input.
      return { sanitized: mattrsBody, malformed: true };
    }

    const nextChar = mattrsBody[closeBraceIndex + 1];
    if (nextChar !== undefined && !/[\s,}\]]/.test(nextChar)) {
      return { sanitized: mattrsBody, malformed: true };
    }

    const providerBody = mattrsBody.slice(openBraceIndex + 1, closeBraceIndex);
    if (!isValidInsetsProviderBody(providerBody)) {
      return { sanitized: mattrsBody, malformed: true };
    }

    result += `${mattrsBody.slice(cursor, providerStart)} `;
    cursor = closeBraceIndex + 1;
    INSETS_FRAME_PROVIDER_RE.lastIndex = cursor;
  }

  result += mattrsBody.slice(cursor);
  return { sanitized: result, malformed: false };
}

function isAllowedLowIndentMattrsContinuation(
  line: string,
  indent: number,
  headerIndent: number,
): boolean {
  // Only allow genuine low-indent LayoutParams tail lines (0 < indent < headerIndent),
  // e.g. Android 16 / One UI 8's 1-space ` dimAmount=0.18 dimDuration=150 naviIconColor=0}`.
  if (indent <= 0 || indent >= headerIndent) {
    return false;
  }

  // One UI 9 can put the closing brace on a later line after more flags.
  const body = line.trim().replace(/\}{1,2}$/, "").trim();
  if (body.length === 0) {
    return false;
  }

  const tokens = body.split(/[ \t]+/);
  return tokens.every((token) => LOW_INDENT_MATTRS_TAIL_TOKEN_RE.test(token));
}

function updateMattrsStateForLine(
  block: { mattrsState: "none" | "open" | "closed"; mattrsBraceDepth: number },
  line: string,
): void {
  if (block.mattrsState === "closed") {
    return;
  }

  let scanStart = 0;
  if (block.mattrsState === "none") {
    const match = /\bmAttrs\s*=\s*/.exec(line);
    if (match === null) {
      return;
    }
    const openIndex = match.index + match[0].length;
    if (line[openIndex] !== "{") {
      return;
    }
    block.mattrsState = "open";
    block.mattrsBraceDepth = 0;
    scanStart = openIndex;
  }

  for (let i = scanStart; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "{") {
      block.mattrsBraceDepth += 1;
    } else if (ch === "}") {
      block.mattrsBraceDepth -= 1;
      if (block.mattrsBraceDepth === 0) {
        block.mattrsState = "closed";
        return;
      }
    }
  }
}

function inspectFlagFields(text: string): {
  readonly count: number;
  readonly allValid: boolean;
  readonly hasSecure: boolean;
} {
  let count = 0;
  let allValid = true;
  let hasSecure = false;

  for (const match of text.matchAll(WINDOW_FLAGS_KEY_RE)) {
    count += 1;
    const matchIndex = match.index ?? 0;
    const leadingDelim = matchIndex > 0 ? text[matchIndex - 1] : undefined;
    if (leadingDelim !== undefined && !VALID_FLAG_KEY_DELIM_RE.test(leadingDelim)) {
      // Unexpected delimiter before fl=/flags= (e.g. `sim={adjust=pan}fl=...` or `;fl=...`):
      // still inspect tokens for FLAG_SECURE, but fail-closed on malformed syntax.
      allValid = false;
    }
    const valueStart = matchIndex + match[0].length;
    const tokens = extractFlagTokensFromMatch(text, valueStart);
    if (tokens.length === 0 || !tokens.every((token) => VALID_FLAG_TOKEN_RE.test(token))) {
      allValid = false;
    }

    for (const token of tokens) {
      if (token === "SECURE" || token === "FLAG_SECURE") {
        hasSecure = true;
      } else if (EXPLICIT_HEX_FLAG_RE.test(token) || BARE_HEX_FLAG_RE.test(token)) {
        const hex = token.replace(/^(?:0x|#)/i, "");
        const flags = Number.parseInt(hex, 16);
        if (!Number.isNaN(flags) && (flags & FLAG_SECURE_BIT) !== 0) {
          hasSecure = true;
        }
      }
    }
  }

  return { count, allValid, hasSecure };
}

function analyzeWindowAttrs(blockText: string): {
  readonly hasInspectableAttrs: boolean;
  readonly hasFlagSecure: boolean;
  readonly isInputMethodType: boolean;
  readonly isSystemBarType: boolean;
  readonly isNotificationShadeType: boolean;
} {
  const explicitSecure =
    /\bFLAG_SECURE\b/.test(blockText) || /\bisSecure\s*=\s*true\b/i.test(blockText);

  if (/\bmAttrs\s*=/.test(blockText)) {
    const extractedMattrs = extractBalancedMattrs(blockText);
    if (extractedMattrs === null || extractedMattrs.body.trim().length === 0) {
      const rawFlags = inspectFlagFields(blockText);
      const sanitizedRaw = sanitizeMattrsBody(blockText);
      const rawTypes = inspectWindowTypeFields(sanitizedRaw.sanitized);
      return {
        hasInspectableAttrs: false,
        hasFlagSecure: explicitSecure || rawFlags.hasSecure,
        isInputMethodType: false,
        isSystemBarType: false,
        isNotificationShadeType: rawTypes.isNotificationShadeType,
      };
    }

    const sanitizedMattrs = sanitizeMattrsBody(extractedMattrs.body);
    const sanitizedBlockText =
      blockText.slice(0, extractedMattrs.bodyStart) +
      sanitizedMattrs.sanitized +
      blockText.slice(extractedMattrs.bodyEnd);

    const mattrsFlagInfo = inspectFlagFields(sanitizedMattrs.sanitized);
    const blockFlagInfo = inspectFlagFields(sanitizedBlockText);
    const allFlagsValid =
      !sanitizedMattrs.malformed &&
      mattrsFlagInfo.allValid &&
      blockFlagInfo.allValid;
    const sanitizedOutside = sanitizeMattrsBody(
      `${blockText.slice(0, extractedMattrs.bodyStart)} ${blockText.slice(extractedMattrs.bodyEnd)}`,
    );
    const mattrsTypeInfo = inspectWindowTypeFields(sanitizedMattrs.sanitized);
    const outsideTypeInfo = inspectWindowTypeFields(sanitizedOutside.sanitized);
    const allTypesValid =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.allValid &&
      outsideTypeInfo.allValid;
    const hasAnyFlagField = mattrsFlagInfo.count > 0 || blockFlagInfo.count > 0;
    const hasEmptyMarker = MATTRS_EMPTY_MARKER_RE.test(sanitizedMattrs.sanitized);
    const hasValuedMarker = MATTRS_VALUED_MARKER_RE.test(sanitizedMattrs.sanitized);
    const hasInspectableAttrs =
      !hasEmptyMarker &&
      allFlagsValid &&
      allTypesValid &&
      (hasAnyFlagField || hasValuedMarker);
    const isInputMethodType =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.isInputMethodType &&
      !outsideTypeInfo.hasExplicitNonImeType;
    const isSystemBarType =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.isSystemBarType &&
      !outsideTypeInfo.hasExplicitNonSystemBarType;
    const isNotificationShadeType =
      mattrsTypeInfo.isNotificationShadeType ||
      outsideTypeInfo.isNotificationShadeType;

    return {
      hasInspectableAttrs,
      hasFlagSecure: explicitSecure || mattrsFlagInfo.hasSecure || blockFlagInfo.hasSecure,
      isInputMethodType,
      isSystemBarType,
      isNotificationShadeType,
    };
  }

  const flagInfo = inspectFlagFields(blockText);
  const sanitizedNoMattrs = sanitizeMattrsBody(blockText);
  const typeInfo = inspectWindowTypeFields(sanitizedNoMattrs.sanitized);
  const allTypesValid = !sanitizedNoMattrs.malformed && typeInfo.allValid;
  const isInputMethodType = allTypesValid && typeInfo.isInputMethodType;
  const isSystemBarType = allTypesValid && typeInfo.isSystemBarType;
  const isNotificationShadeType = typeInfo.isNotificationShadeType;
  if (flagInfo.count > 0) {
    return {
      hasInspectableAttrs: flagInfo.allValid && allTypesValid,
      hasFlagSecure: explicitSecure || flagInfo.hasSecure,
      isInputMethodType,
      isSystemBarType,
      isNotificationShadeType,
    };
  }

  return {
    hasInspectableAttrs: /\bisSecure\s*=\s*(?:true|false)\b/i.test(blockText) && allTypesValid,
    hasFlagSecure: explicitSecure,
    isInputMethodType,
    isSystemBarType,
    isNotificationShadeType,
  };
}

export function parseWindowsDump(stdout: string): ParsedWindowsDump {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const recognized = WINDOWS_RECOGNIZED_RE.test(normalized);
  if (!recognized) {
    return {
      recognized: false,
      keyguardActive: false,
      notificationShadeActive: false,
      windows: [],
      focusedPackages: [],
      focusedComponents: [],
      focusedAppComponents: [],
      currentFocusWindows: [],
      currentFocusPackages: [],
      hasUnresolvedCurrentFocus: false,
      hasUnresolvedFocusedApp: false,
      displayRotations: [],
      rotationValues: [],
    };
  }

  const lines = normalized.split("\n");
  interface RawWindowBlock {
    readonly windowToken: string | null;
    readonly title: string;
    readonly headerIndent: number;
    readonly lines: string[];
    mattrsState: "none" | "open" | "closed";
    mattrsBraceDepth: number;
  }
  const rawBlocks: RawWindowBlock[] = [];
  const outsideWindowLines: string[] = [];
  let currentBlock: RawWindowBlock | null = null;

  for (const line of lines) {
    const headerMatch = WINDOW_HEADER_RE.exec(line);
    if (headerMatch?.[1] !== undefined) {
      currentBlock = {
        windowToken: extractWindowToken(headerMatch[1]),
        title: extractWindowTitle(headerMatch[1]),
        headerIndent: leadingIndent(line),
        lines: [],
        mattrsState: "none",
        mattrsBraceDepth: 0,
      };
      rawBlocks.push(currentBlock);
      continue;
    }

    if (currentBlock !== null) {
      const trimmed = line.trim();
      const indent = leadingIndent(line);
      if (trimmed.length > 0 && indent <= currentBlock.headerIndent) {
        if (
          currentBlock.mattrsState === "open" &&
          isAllowedLowIndentMattrsContinuation(line, indent, currentBlock.headerIndent)
        ) {
          currentBlock.lines.push(line);
          updateMattrsStateForLine(currentBlock, line);
          continue;
        }
        currentBlock = null;
        outsideWindowLines.push(line);
        continue;
      }
      currentBlock.lines.push(line);
      updateMattrsStateForLine(currentBlock, line);
    } else {
      outsideWindowLines.push(line);
    }
  }

  const focusMetadata = extractFocusMetadataFromLines(outsideWindowLines);
  let keyguardActive = KEYGUARD_ACTIVE_RE.test(normalized) || focusMetadata.keyguardActive;
  let notificationShadeActive = focusMetadata.notificationShadeActive;

  const windows: ParsedWindowEntry[] = [];
  for (const block of rawBlocks) {
    const body = block.lines.join("\n");
    const hasMattrsKey = /\bmAttrs\s*=/.test(body);
    const extractedMattrs = hasMattrsKey ? extractBalancedMattrs(body) : null;
    const hasMalformedMattrs = hasMattrsKey && extractedMattrs === null;
    // Never read window visibility or package fields from inside mAttrs={...}.
    const bodyOutsideMattrs =
      extractedMattrs !== null
        ? `${body.slice(0, extractedMattrs.bodyStart)} ${body.slice(extractedMattrs.bodyEnd)}`
        : body;

    const explicitVisible = WINDOW_EXPLICIT_VISIBLE_RE.test(bodyOutsideMattrs);
    const explicitHidden = WINDOW_EXPLICIT_HIDDEN_RE.test(bodyOutsideMattrs);
    const hasVisibilityAttrs = WINDOW_VISIBILITY_ATTR_RE.test(bodyOutsideMattrs);
    const {
      hasInspectableAttrs,
      hasFlagSecure,
      isInputMethodType,
      isSystemBarType,
      isNotificationShadeType,
    } = analyzeWindowAttrs(body);
    // Fail-closed: treat a window as hidden only when mAttrs is well-formed (or absent)
    // and visibility fields outside mAttrs explicitly mark it hidden.
    const visible = hasMalformedMattrs || explicitVisible || !explicitHidden;

    const extractedFromTitle = extractComponentFromText(block.title);
    const packageMatch = WINDOW_PACKAGE_RE.exec(bodyOutsideMattrs);
    const explicitPackageName = packageMatch?.[1] ?? null;
    // Keep title-inferred packageName for fail-closed sensitive-app blocking,
    // while requiring explicitPackageName (package= outside mAttrs) to allow transitions or SystemUI bars.
    const packageName = explicitPackageName ?? extractedFromTitle?.packageName ?? null;
    const component = extractedFromTitle?.component ?? null;
    const isKeyguardWindow =
      visible && (KEYGUARD_TITLE_RE.test(block.title) || KEYGUARD_TYPE_RE.test(body));
    const isNotificationShade =
      visible && (NOTIFICATION_SHADE_TITLE_RE.test(block.title) || isNotificationShadeType);
    const isCredentialUi =
      visible && (CREDENTIAL_UI_RE.test(block.title) || CREDENTIAL_UI_RE.test(component ?? ""));
    // Require an explicit, validated IME window type (ty=INPUT_METHOD) outside InsetsFrameProvider;
    // never trust a window title alone (which can be spoofed by an overlay window).
    const isInputMethod =
      !hasMalformedMattrs &&
      hasInspectableAttrs &&
      !isKeyguardWindow &&
      !isNotificationShade &&
      !isCredentialUi &&
      isInputMethodType;
    // Require validated system bar window type with explicit package=com.android.systemui (never title alone).
    const isSystemBar =
      !hasMalformedMattrs &&
      hasInspectableAttrs &&
      !isKeyguardWindow &&
      !isNotificationShade &&
      !isCredentialUi &&
      isSystemBarType &&
      explicitPackageName === "com.android.systemui";

    if (isKeyguardWindow) {
      keyguardActive = true;
    }
    if (isNotificationShade) {
      notificationShadeActive = true;
    }

    windows.push({
      windowToken: block.windowToken,
      title: block.title,
      packageName,
      explicitPackageName,
      component,
      visible,
      hasVisibilityAttrs,
      hasInspectableAttrs,
      hasFlagSecure,
      isKeyguardWindow,
      isNotificationShade,
      isCredentialUi,
      isInputMethod,
      isSystemBar,
    });
  }

  const currentFocusPackages = resolveCurrentFocusPackages(
    focusMetadata.currentFocusWindows,
    windows,
  );
  const parsedRotations = extractScopedDisplayRotations(
    outsideWindowLines,
    "win",
    WINDOWS_DISPLAY_ROTATION_RE,
  );

  return {
    recognized: true,
    keyguardActive,
    notificationShadeActive,
    windows,
    focusedPackages: focusMetadata.focusedPackages,
    focusedComponents: focusMetadata.focusedComponents,
    focusedAppComponents: focusMetadata.focusedAppComponents,
    currentFocusWindows: focusMetadata.currentFocusWindows,
    currentFocusPackages,
    hasUnresolvedCurrentFocus: focusMetadata.hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp: focusMetadata.hasUnresolvedFocusedApp,
    displayRotations: parsedRotations.entries,
    rotationValues: parsedRotations.values,
  };
}

export function buildUiWindowContext(
  activities: ParsedActivitiesDump,
  windows: ParsedWindowsDump,
): UiWindowContext {
  const activityComponents = [
    ...new Set(activities.visibleComponents.map(normalizeComponentKey)),
  ].sort();
  const focusedAppComponents = [
    ...new Set([
      ...activities.focusedAppComponents.map(normalizeComponentKey),
      ...windows.focusedAppComponents.map(normalizeComponentKey),
    ]),
  ].sort();
  const currentFocusWindows = [
    ...new Set([...activities.currentFocusWindows, ...windows.currentFocusWindows]),
  ].sort();
  const currentFocusPackages = resolveCurrentFocusPackages(currentFocusWindows, windows.windows);
  const resumedPackages = [...new Set(activities.resumedPackages)].sort();
  const displayRotations = [...activities.displayRotations, ...windows.displayRotations];
  const distinctRotationValues = new Set<number>([
    ...activities.rotationValues,
    ...windows.rotationValues,
  ]);
  const hasConflictingRotations = distinctRotationValues.size > 1;
  const hasUnresolvedCurrentFocus =
    activities.hasUnresolvedCurrentFocus || windows.hasUnresolvedCurrentFocus;
  const hasUnresolvedFocusedApp =
    activities.hasUnresolvedFocusedApp || windows.hasUnresolvedFocusedApp;

  const visibleWindowMap = new Map<string, UiVisibleWindowContext>();
  for (const win of windows.windows) {
    if (!win.visible || win.isInputMethod) {
      continue;
    }
    const identity = formatWindowIdentity(win.windowToken, win.title);
    const dedupKey = `${identity}\0${win.packageName ?? ""}\0${win.explicitPackageName ?? ""}\0${win.isSystemBar ? "1" : "0"}`;
    if (!visibleWindowMap.has(dedupKey)) {
      visibleWindowMap.set(dedupKey, {
        identity,
        packageName: win.packageName,
        explicitPackageName: win.explicitPackageName,
        isSystemBar: win.isSystemBar,
      });
    }
  }
  const visibleWindowDetails = [...visibleWindowMap.values()].sort((a, b) => {
    const idCmp = a.identity.localeCompare(b.identity);
    if (idCmp !== 0) {
      return idCmp;
    }
    const pkgCmp = (a.packageName ?? "").localeCompare(b.packageName ?? "");
    if (pkgCmp !== 0) {
      return pkgCmp;
    }
    const expPkgCmp = (a.explicitPackageName ?? "").localeCompare(b.explicitPackageName ?? "");
    if (expPkgCmp !== 0) {
      return expPkgCmp;
    }
    return Number(a.isSystemBar) - Number(b.isSystemBar);
  });
  const visibleWindows = [
    ...new Set(visibleWindowDetails.map((win) => win.identity)),
  ].sort();

  return {
    activityComponents,
    focusedAppComponents,
    currentFocusWindows,
    visibleWindows,
    resumedPackages,
    currentFocusPackages,
    visibleWindowDetails,
    displayRotations,
    hasConflictingRotations,
    hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp,
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function nullableStringArraysEqual(
  a: readonly (string | null)[],
  b: readonly (string | null)[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function visibleWindowDetailsEqual(
  a: readonly UiVisibleWindowContext[],
  b: readonly UiVisibleWindowContext[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left === undefined ||
      right === undefined ||
      left.identity !== right.identity ||
      left.packageName !== right.packageName ||
      left.explicitPackageName !== right.explicitPackageName ||
      left.isSystemBar !== right.isSystemBar
    ) {
      return false;
    }
  }
  return true;
}

export function areUiWindowContextsEquivalent(
  base: UiWindowContext,
  current: UiWindowContext,
): boolean {
  if (
    base.hasConflictingRotations ||
    current.hasConflictingRotations ||
    base.hasUnresolvedCurrentFocus ||
    current.hasUnresolvedCurrentFocus ||
    base.hasUnresolvedFocusedApp ||
    current.hasUnresolvedFocusedApp
  ) {
    return false;
  }
  return (
    stringArraysEqual(base.activityComponents, current.activityComponents) &&
    stringArraysEqual(base.focusedAppComponents, current.focusedAppComponents) &&
    stringArraysEqual(base.currentFocusWindows, current.currentFocusWindows) &&
    stringArraysEqual(base.visibleWindows, current.visibleWindows) &&
    stringArraysEqual(base.resumedPackages, current.resumedPackages) &&
    nullableStringArraysEqual(base.currentFocusPackages, current.currentFocusPackages) &&
    visibleWindowDetailsEqual(base.visibleWindowDetails, current.visibleWindowDetails) &&
    stringArraysEqual(base.displayRotations, current.displayRotations)
  );
}

function visibleWindowDetailKey(win: UiVisibleWindowContext): string {
  return `${win.identity}\0${win.packageName ?? ""}\0${win.explicitPackageName ?? ""}\0${win.isSystemBar ? "1" : "0"}`;
}

export function isGuardedCrossPackageTransitionAllowed(
  base: UiWindowContext,
  current: UiWindowContext,
  expectedPackage?: string,
): boolean {
  const newPkg = current.resumedPackages[0];
  if (!newPkg || base.resumedPackages[0] === newPkg ||
      (expectedPackage !== undefined && newPkg !== expectedPackage) ||
      !stringArraysEqual(base.displayRotations, current.displayRotations) ||
      !isSamePackageUiTransitionAllowed(base, base) ||
      !isSamePackageUiTransitionAllowed(current, current)) {
    return false;
  }
  const baseVisibleSet = new Set(base.visibleWindowDetails.map(visibleWindowDetailKey));
  return current.visibleWindowDetails.every(win =>
    win.isSystemBar || win.explicitPackageName === newPkg || baseVisibleSet.has(visibleWindowDetailKey(win)));
}

export function isSamePackageUiTransitionAllowed(
  base: UiWindowContext,
  current: UiWindowContext,
): boolean {
  if (
    base.hasConflictingRotations ||
    current.hasConflictingRotations ||
    base.hasUnresolvedCurrentFocus ||
    current.hasUnresolvedCurrentFocus ||
    base.hasUnresolvedFocusedApp ||
    current.hasUnresolvedFocusedApp ||
    !stringArraysEqual(base.displayRotations, current.displayRotations)
  ) {
    return false;
  }

  if (base.resumedPackages.length !== 1 || current.resumedPackages.length !== 1) {
    return false;
  }
  const allowedPkg = base.resumedPackages[0];
  if (allowedPkg === undefined || current.resumedPackages[0] !== allowedPkg) {
    return false;
  }

  if (base.focusedAppComponents.length === 0 || current.focusedAppComponents.length === 0) {
    return false;
  }
  for (const comp of [...base.focusedAppComponents, ...current.focusedAppComponents]) {
    const expanded = expandComponentClassName(comp);
    if (expanded === null || expanded.packageName !== allowedPkg) {
      return false;
    }
  }

  if (
    base.currentFocusWindows.length === 0 ||
    current.currentFocusWindows.length === 0 ||
    base.currentFocusPackages.length !== base.currentFocusWindows.length ||
    current.currentFocusPackages.length !== current.currentFocusWindows.length
  ) {
    return false;
  }
  for (const focusPkg of base.currentFocusPackages) {
    if (focusPkg !== allowedPkg) {
      return false;
    }
  }
  for (const focusPkg of current.currentFocusPackages) {
    if (focusPkg !== allowedPkg) {
      return false;
    }
  }

  const baseActivitySet = new Set(base.activityComponents);
  for (const comp of current.activityComponents) {
    if (baseActivitySet.has(comp)) {
      continue;
    }
    const expanded = expandComponentClassName(comp);
    if (expanded === null || expanded.packageName !== allowedPkg) {
      return false;
    }
  }

  const baseVisibleSet = new Set(base.visibleWindowDetails.map(visibleWindowDetailKey));
  for (const win of current.visibleWindowDetails) {
    if (baseVisibleSet.has(visibleWindowDetailKey(win))) {
      continue;
    }
    if (win.explicitPackageName === allowedPkg || win.isSystemBar) {
      continue;
    }
    return false;
  }

  return true;
}

export async function checkUiAccess(
  transport: AdbTransport,
  serial: string,
  options: UiAccessOptions,
): Promise<UiAccessResult> {
  if (options.mode === "open") {
    if (isForceStrictEnforced(options.env)) {
      return {
        allowed: false,
        mode: "strict",
        reason: "FORCE_STRICT_ENFORCED",
        message: 'Guard mode "open" is disabled by PALMO_FORCE_STRICT.',
        matchedPackages: [],
        visiblePackages: [],
      };
    }
    return {
      allowed: true,
      mode: "open",
      message: "UI access allowed in open mode.",
      matchedPackages: [],
      visiblePackages: [],
    };
  }

  if (options.mode !== "strict") {
    return {
      allowed: false,
      mode: "strict",
      reason: "DUMP_PARSE_FAILED",
      message: `Unknown guard mode "${String(options.mode)}"; blocking UI access (fail-closed).`,
      matchedPackages: [],
      visiblePackages: [],
    };
  }

  if (options.lockUiByDefault === true && options.allowUi !== true) {
    return {
      allowed: false,
      mode: "strict",
      reason: "UI_LOCKED_BY_DEFAULT",
      message:
        "UI access is locked by default in strict mode. Pass --allow-ui explicitly to unlock UI commands.",
      matchedPackages: [],
      visiblePackages: [],
    };
  }

  const sensitivePolicyOptions: {
    policy?: SensitiveAppsPolicy;
    policyPath?: string;
    extraSensitive?: readonly string[];
  } = {};
  if (options.sensitivePolicy !== undefined) {
    sensitivePolicyOptions.policy = options.sensitivePolicy;
  }
  if (options.sensitivePolicyPath !== undefined) {
    sensitivePolicyOptions.policyPath = options.sensitivePolicyPath;
  }
  if (options.extraSensitiveApps !== undefined) {
    sensitivePolicyOptions.extraSensitive = options.extraSensitiveApps;
  }

  const sensitivePatterns = resolveSensitivePatterns(sensitivePolicyOptions);
  const nonce = randomBytes(8).toString("hex");
  const act = "__PALMO_ACT_RC_" + nonce;
  const win = "__PALMO_WIN_RC_" + nonce;
  const command = [
    "dumpsys activity activities",
    "printf '\\n" + act + "=%d__\\n' \"$?\"",
    "dumpsys window windows",
    "printf '\\n" + win + "=%d__\\n' \"$?\"",
  ].join("; ");
  const failed = (message: string): UiAccessResult => ({
    allowed: false,
    mode: "strict",
    reason: "DUMP_PARSE_FAILED",
    message,
    matchedPackages: [],
    visiblePackages: [],
  });
  let result: ShellExecResult;
  try {
    result = await transport.shell(serial, command, {
      // Allow XML cleanup to overlap without sharing an in-flight shell frame.
      allowConcurrent: true,
      preferPersistent: true,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("Failed to inspect active UI state (fail-closed): " + detail);
  }

  // Require unique marker prefixes even inside window titles, and only accept exact zero statuses.
  const stdout = result.stdout.replaceAll("\r\n", "\n");
  const actFirst = stdout.indexOf(act);
  const actLast = stdout.lastIndexOf(act);
  const winFirst = stdout.indexOf(win);
  const winLast = stdout.lastIndexOf(win);
  const actEnd = "\n" + act + "=0__\n";
  const winEnd = "\n" + win + "=0__\n";
  const a = stdout.indexOf(actEnd);
  const w = stdout.indexOf(winEnd);
  const extractMarkerCode = (marker: string): { found: boolean; code: string | null } => {
    const needle = "\n" + marker + "=";
    const start = stdout.indexOf(needle);
    if (start < 0) {
      return { found: false, code: null };
    }
    const valStart = start + needle.length;
    const end = stdout.indexOf("__\n", valStart);
    if (end < 0) {
      return { found: true, code: null };
    }
    return { found: true, code: stdout.slice(valStart, end) };
  };
  const actInfo = extractMarkerCode(act);
  const winInfo = extractMarkerCode(win);
  const hasNonZeroCode = (info: { found: boolean; code: string | null }): info is { found: true; code: string } =>
    info.found && info.code !== null && /^\d+$/.test(info.code) && info.code !== "0";

  if (actFirst >= 0 && actFirst !== actLast) {
    return failed(
      "Invalid dumpsys activity activities response: duplicate framing marker (fail-closed).",
    );
  }
  if (winFirst >= 0 && winFirst !== winLast) {
    return failed(
      "Invalid dumpsys window windows response: duplicate framing marker (fail-closed).",
    );
  }
  if (result.truncated) {
    if (a < 0 && hasNonZeroCode(actInfo)) {
      return failed(
        `Failed to read complete activity state from dumpsys activity activities (exit code ${actInfo.code}; output truncated, fail-closed).`,
      );
    }
    if (a >= 0 && w < 0 && hasNonZeroCode(winInfo)) {
      return failed(
        `Failed to read complete window state from dumpsys window windows (exit code ${winInfo.code}; output truncated, fail-closed).`,
      );
    }
    const subcommand =
      a < 0
        ? "dumpsys activity activities"
        : w < 0
          ? "dumpsys window windows"
          : "dumpsys activity activities / dumpsys window windows";
    return failed(
      `Failed to read complete state from ${subcommand}: output truncated (fail-closed).`,
    );
  }
  if (a < 0) {
    const detail = hasNonZeroCode(actInfo)
      ? `exit code ${actInfo.code}`
      : "missing or invalid framing marker";
    return failed(
      `Failed to read complete activity state from dumpsys activity activities (${detail}, fail-closed).`,
    );
  }
  if (w < 0) {
    const detail = hasNonZeroCode(winInfo)
      ? `exit code ${winInfo.code}`
      : "missing or invalid framing marker";
    return failed(
      `Failed to read complete window state from dumpsys window windows (${detail}, fail-closed).`,
    );
  }
  if (w < a + actEnd.length) {
    return failed(
      "Invalid dumpsys activity activities / dumpsys window windows response: out-of-order framing markers (fail-closed).",
    );
  }
  if (stdout.slice(w + winEnd.length).trim() !== "") {
    return failed(
      "Invalid dumpsys window windows response: unexpected trailing output after framing marker (fail-closed).",
    );
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    return failed(
      `Failed to execute dumpsys activity activities / dumpsys window windows (exit code ${result.exitCode}, fail-closed).`,
    );
  }
  const parsedActivities = parseActivitiesDump(stdout.slice(0, a));
  const parsedWindows = parseWindowsDump(stdout.slice(a + actEnd.length, w));


  if (!parsedActivities.recognized || !parsedWindows.recognized) {
    const missing =
      !parsedActivities.recognized && !parsedWindows.recognized
        ? "dumpsys activity activities and dumpsys window windows"
        : !parsedActivities.recognized
          ? "dumpsys activity activities"
          : "dumpsys window windows";
    return failed(`Could not parse ${missing} output in strict mode (fail-closed).`);
  }

  const visiblePackageSet = new Set<string>([
    ...parsedActivities.visiblePackages,
    ...parsedActivities.focusedPackages,
    ...parsedWindows.focusedPackages,
  ]);
  const visibleComponentSet = new Set<string>([
    ...parsedActivities.visibleComponents,
    ...parsedActivities.focusedComponents,
    ...parsedWindows.focusedComponents,
  ]);

  for (const win of parsedWindows.windows) {
    if (!win.visible) {
      continue;
    }
    if (win.packageName !== null) {
      visiblePackageSet.add(win.packageName);
    }
    if (win.component !== null) {
      visibleComponentSet.add(win.component);
    }
  }

  const visiblePackages = [...visiblePackageSet];

  if (parsedActivities.keyguardActive || parsedWindows.keyguardActive) {
    return {
      allowed: false,
      mode: "strict",
      reason: "KEYGUARD_ACTIVE",
      message: "Device lockscreen/keyguard is active; UI access blocked in strict mode.",
      matchedPackages: [],
      visiblePackages,
    };
  }

  if (parsedActivities.notificationShadeActive || parsedWindows.notificationShadeActive) {
    return {
      allowed: false,
      mode: "strict",
      reason: "NOTIFICATION_SHADE_ACTIVE",
      message: "Notification shade is active; UI access blocked in strict mode.",
      matchedPackages: [],
      visiblePackages,
    };
  }

  if (parsedActivities.visiblePackages.length === 0 || parsedWindows.windows.length === 0) {
    return {
      allowed: false,
      mode: "strict",
      reason: "DUMP_PARSE_FAILED",
      message:
        "Incomplete active activity or window state parsed from dumpsys output (fail-closed).",
      matchedPackages: [],
      visiblePackages,
    };
  }

  const secureWindows = parsedWindows.windows.filter((win) => win.visible && win.hasFlagSecure);
  if (secureWindows.length > 0) {
    const matchedSecure = [
      ...new Set(
        secureWindows
          .map((win) => win.packageName ?? win.title)
          .filter((value) => value.length > 0),
      ),
    ];
    return {
      allowed: false,
      mode: "strict",
      reason: "FLAG_SECURE_ACTIVE",
      message: `Visible window with FLAG_SECURE detected (${matchedSecure.join(", ")}); UI access blocked in strict mode.`,
      matchedPackages: matchedSecure,
      visiblePackages,
    };
  }

  const matchedSensitive = new Set<string>();

  for (const pkg of visiblePackageSet) {
    if (sensitivePatterns.some((pattern) => matchesPackagePattern(pkg, pattern))) {
      matchedSensitive.add(pkg);
    }
  }

  for (const comp of visibleComponentSet) {
    const expanded = expandComponentClassName(comp);
    if (expanded !== null) {
      if (
        sensitivePatterns.some(
          (pattern) =>
            matchesPackagePattern(expanded.packageName, pattern) ||
            matchesPackagePattern(expanded.fullClassName, pattern),
        ) ||
        CREDENTIAL_UI_RE.test(expanded.fullClassName)
      ) {
        matchedSensitive.add(expanded.packageName);
      }
    }
  }

  for (const win of parsedWindows.windows) {
    if (win.visible && win.isCredentialUi) {
      matchedSensitive.add(win.packageName ?? win.title);
    }
  }

  if (matchedSensitive.size > 0) {
    const matchedList = [...matchedSensitive];
    return {
      allowed: false,
      mode: "strict",
      reason: "SENSITIVE_APP_VISIBLE",
      message: `Sensitive app visible (${matchedList.join(", ")}); UI access blocked in strict mode.`,
      matchedPackages: matchedList,
      visiblePackages,
    };
  }

  const visibleWindows = parsedWindows.windows.filter((win) => win.visible);
  if (
    visibleWindows.length === 0 ||
    visibleWindows.some((win) => !win.hasInspectableAttrs || !win.hasVisibilityAttrs)
  ) {
    return {
      allowed: false,
      mode: "strict",
      reason: "DUMP_PARSE_FAILED",
      message:
        "Visible window blocks lack required visibility or layout attributes to verify FLAG_SECURE (fail-closed).",
      matchedPackages: [],
      visiblePackages,
    };
  }

  return {
    allowed: true,
    mode: "strict",
    message: "UI access allowed in strict mode.",
    matchedPackages: [],
    visiblePackages,
    windowContext: buildUiWindowContext(parsedActivities, parsedWindows),
  };
}

export async function assertUiAllowed(
  transport: AdbTransport,
  serial: string,
  options: UiAccessOptions,
): Promise<UiAccessResult> {
  const result = await checkUiAccess(transport, serial, options);
  if (!result.allowed) {
    const reasonTag = result.reason !== undefined ? ` (${result.reason})` : "";
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `${result.message}${reasonTag}`,
      retryable: false,
    });
  }
  return result;
}

const DUMPSYS_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-t",
  "-T",
  "--priority",
  "--skip",
]);
const CMD_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["-u", "--user"]);
const BLOCKED_SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "ash",
  "dash",
  "zsh",
  "mksh",
  "ksh",
  "eval",
  "exec",
  "su",
  "env",
  "xargs",
  "nohup",
  "timeout",
  "time",
  "toybox",
  "busybox",
  "command",
  "source",
  ".",
  "setsid",
  "run-as",
]);
const ALLOWED_STRICT_COMMANDS: ReadonlySet<string> = new Set([
  "getprop",
  "dumpsys",
  "cmd",
  "pm",
  "am",
  "settings",
  "appops",
  "wm",
  "df",
  "uiautomator",
  "screencap",
  "input",
  "cat",
]);
const UNQUOTED_SHELL_METACHAR_RE = /[;|&><()`$*?[\]{}]/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRUSTED_SYSTEM_BIN_PREFIX = "/system/bin/";

function isAsciiControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x1f || code === 0x7f;
}

function basenameCommand(token: string): string {
  const slashIndex = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return (slashIndex >= 0 ? token.slice(slashIndex + 1) : token).toLowerCase();
}

function resolveTrustedStrictCommand(head: string): string | null {
  if (head.includes("\\")) {
    return null;
  }
  if (!head.includes("/")) {
    return head;
  }
  if (head.startsWith(TRUSTED_SYSTEM_BIN_PREFIX)) {
    const name = head.slice(TRUSTED_SYSTEM_BIN_PREFIX.length);
    if (name.length > 0 && !name.includes("/") && name !== "." && name !== "..") {
      return name;
    }
  }
  return null;
}

function scanSimpleShellArgv(
  input: string,
): { readonly ok: true; readonly argv: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (/[\0\r\n]/.test(input)) {
    return { ok: false, reason: "control or newline characters in shell command" };
  }

  const argv: string[] = [];
  let current = "";
  let inWord = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (ch === undefined) {
      break;
    }

    if (ch === " " || ch === "\t") {
      if (inWord) {
        argv.push(current);
        current = "";
        inWord = false;
      }
      i += 1;
      continue;
    }

    if (ch === "'") {
      inWord = true;
      const close = input.indexOf("'", i + 1);
      if (close === -1) {
        return { ok: false, reason: "unterminated single quote" };
      }
      current += input.slice(i + 1, close);
      i = close + 1;
      continue;
    }

    if (ch === '"') {
      inWord = true;
      i += 1;
      let closed = false;
      while (i < input.length) {
        const inner = input[i];
        if (inner === undefined) {
          break;
        }
        if (inner === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (inner === "\\") {
          const next = input[i + 1];
          if (next === undefined || isAsciiControlChar(next)) {
            return { ok: false, reason: "invalid backslash escape in double quotes" };
          }
          current +=
            next === '"' || next === "\\" || next === "$" || next === "`" ? next : `\\${next}`;
          i += 2;
          continue;
        }
        if (inner === "$" || inner === "`") {
          return { ok: false, reason: "shell expansion or substitution in double quotes" };
        }
        if (isAsciiControlChar(inner)) {
          return { ok: false, reason: "control character in double quotes" };
        }
        current += inner;
        i += 1;
      }
      if (!closed) {
        return { ok: false, reason: "unterminated double quote" };
      }
      continue;
    }

    if (ch === "\\") {
      const next = input[i + 1];
      if (next === undefined || isAsciiControlChar(next)) {
        return { ok: false, reason: "invalid backslash escape" };
      }
      inWord = true;
      current += next;
      i += 2;
      continue;
    }

    if (UNQUOTED_SHELL_METACHAR_RE.test(ch) || (!inWord && ch === "#") || isAsciiControlChar(ch)) {
      return { ok: false, reason: `disallowed shell syntax "${ch}"` };
    }

    inWord = true;
    current += ch;
    i += 1;
  }

  if (inWord) {
    argv.push(current);
  }
  return { ok: true, argv };
}

function findBlockedPrivacyReasonInArgv(tokens: readonly string[]): string | null {
  for (const token of tokens) {
    if (/[\0\r\n]/.test(token)) {
      return "control or newline characters in command arguments";
    }
  }

  const head = tokens[0];
  if (head === undefined) {
    return "empty command";
  }
  if (ENV_ASSIGNMENT_RE.test(head)) {
    return "shell environment variable assignment";
  }

  const rawBase = basenameCommand(head);
  if (BLOCKED_SHELL_WRAPPERS.has(rawBase)) {
    return `shell/execution wrapper "${rawBase}"`;
  }

  const cmd = resolveTrustedStrictCommand(head);
  if (cmd === null) {
    return `untrusted executable path "${head}"`;
  }
  if (!ALLOWED_STRICT_COMMANDS.has(cmd)) {
    return `disallowed command "${cmd}"`;
  }

  const args = tokens.slice(1);

  if (cmd === "dumpsys") {
    let listOnly = false;
    let serviceName: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) {
        continue;
      }
      if (arg === "--") {
        serviceName = args[i + 1]?.toLowerCase() ?? null;
        break;
      }
      if (arg === "-l" || arg === "--help") {
        listOnly = true;
        continue;
      }
      if (DUMPSYS_OPTIONS_WITH_VALUE.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
      serviceName = arg.toLowerCase();
      break;
    }

    if (serviceName === "notification") {
      return "notification reading";
    }
    if (serviceName === "clipboard") {
      return "clipboard access";
    }
    if (serviceName === null && !listOnly) {
      return "unscoped dumpsys (includes notifications and clipboard)";
    }
    return null;
  }

  if (cmd === "cmd") {
    let serviceName: string | null = null;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === undefined) {
        continue;
      }
      if (arg === "--") {
        serviceName = args[i + 1]?.toLowerCase() ?? null;
        break;
      }
      if (CMD_OPTIONS_WITH_VALUE.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) {
        continue;
      }
      serviceName = arg.toLowerCase();
      break;
    }

    if (serviceName === "notification") {
      return "notification reading";
    }
    if (serviceName === "clipboard") {
      return "clipboard access";
    }
    return null;
  }

  if (cmd === "cat") {
    if (args.length !== 1 || args[0] !== "/proc/meminfo") {
      return "restricted file read via cat";
    }
    return null;
  }

  return null;
}

export function assertPrivacySafeCommand(
  command: string | readonly string[],
  mode: GuardMode,
): void {
  if (mode === "open") {
    return;
  }

  if (mode !== "strict") {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Unknown guard mode "${String(mode)}"; command blocked (fail-closed).`,
      retryable: false,
    });
  }

  let blockedReason: string | null;
  if (typeof command === "string") {
    const scanned = scanSimpleShellArgv(command);
    blockedReason = scanned.ok ? findBlockedPrivacyReasonInArgv(scanned.argv) : scanned.reason;
  } else {
    blockedReason = findBlockedPrivacyReasonInArgv(command);
  }

  if (blockedReason !== null) {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Command blocked in strict mode: ${blockedReason} is prohibited.`,
      retryable: false,
    });
  }
}
