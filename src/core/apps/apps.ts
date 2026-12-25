import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

import {
  buildShellCommand,
  validatePackageName,
  validateSafeHttpUrl,
} from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type InstallApkOptions,
  type ShellExecOptions,
  type ShellExecResult,
} from "../adb/transport.js";
import { PalmoError } from "../types.js";

export const APP_LIST_FILTERS = ["all", "user", "system", "disabled"] as const;
export type AppListFilter = (typeof APP_LIST_FILTERS)[number];

export interface InstalledAppInfo {
  readonly packageName: string;
  readonly codePath: string | null;
  readonly isSystemPath: boolean;
}

export interface ListAppsOptions {
  readonly filter?: AppListFilter;
  readonly query?: string;
  readonly userId?: number;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface InstallAppOptions extends InstallApkOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface AppExecOptions extends ShellExecOptions {
  readonly env?: NodeJS.ProcessEnv;
}

export interface ListAppsResult {
  readonly serial: string;
  readonly filter: AppListFilter;
  readonly query?: string;
  readonly count: number;
  readonly apps: readonly InstalledAppInfo[];
}

export interface CompactListAppsResult {
  readonly serial: string;
  readonly filter: AppListFilter;
  readonly query?: string;
  readonly count: number;
  readonly packages: readonly string[];
}

export interface InstallAppResult {
  readonly serial: string;
  readonly apkPath: string;
  readonly sizeBytes: number;
  readonly installed: true;
  readonly output: string;
}

export interface LaunchAppResult {
  readonly serial: string;
  readonly packageName: string;
  readonly component: string;
  readonly launched: true;
  readonly matchedQuery?: string;
}

export interface ResolveAppPackageOptions {
  readonly userId?: number;
  readonly timeoutMs?: number;
  readonly useCache?: boolean;
  readonly cacheTtlMs?: number;
  readonly now?: () => number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ResolvedAppPackage {
  readonly serial: string;
  readonly query: string;
  readonly packageName: string;
  readonly score: number;
  readonly cached: boolean;
}

export const DEFAULT_APP_RESOLVE_CACHE_TTL_MS = 5 * 60 * 1_000;
const MAX_APP_RESOLVE_CACHE_ENTRIES = 16;
const MAX_AMBIGUOUS_CANDIDATES_IN_MESSAGE = 10;

interface CachedAppListEntry {
  readonly apps: readonly InstalledAppInfo[];
  readonly cachedAtMs: number;
}

const appResolveCacheByTransport = new WeakMap<
  AdbTransport,
  Map<string, CachedAppListEntry>
>();

export function invalidateAppResolveCache(
  transport: AdbTransport,
  serial?: string,
): void {
  const byKey = appResolveCacheByTransport.get(transport);
  if (byKey === undefined) {
    return;
  }
  if (serial === undefined) {
    byKey.clear();
    return;
  }
  const prefix = `${serial}\0`;
  for (const key of byKey.keys()) {
    if (key.startsWith(prefix)) {
      byKey.delete(key);
    }
  }
}

export function normalizeAppSearchText(raw: string): string {
  return raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function extractApkStem(codePath: string | null): string {
  if (codePath === null || codePath.length === 0) {
    return "";
  }
  const slashIdx = codePath.lastIndexOf("/");
  const baseName = slashIdx >= 0 ? codePath.slice(slashIdx + 1) : codePath;
  const lower = baseName.toLowerCase();
  if (!lower.endsWith(".apk")) {
    return "";
  }
  const stem = lower.slice(0, -4);
  if (stem.length === 0 || stem === "base" || stem.startsWith("split_")) {
    return "";
  }
  return normalizeAppSearchText(stem);
}

export function scoreAppMatch(app: InstalledAppInfo, rawQuery: string): number {
  const q = normalizeAppSearchText(rawQuery);
  const qCompact = q.replace(/[^a-z0-9]+/g, "");
  const qTokens = q.split(/[^a-z0-9]+/).filter((token) => token.length > 0);
  if (qCompact.length === 0 || qTokens.length === 0) {
    return 0;
  }

  const pkgNorm = normalizeAppSearchText(app.packageName);
  const pkgCompact = pkgNorm.replace(/[^a-z0-9]+/g, "");
  const pkgSegments = pkgNorm.split(/[._-]+/).filter((seg) => seg.length > 0);
  const lastSegment = pkgSegments[pkgSegments.length - 1] ?? "";
  const apkStem = extractApkStem(app.codePath);
  const apkCompact = apkStem.replace(/[^a-z0-9]+/g, "");
  const apkTokens = apkStem.split(/[^a-z0-9]+/).filter((token) => token.length > 0);

  if (pkgNorm === q) {
    return 1_000;
  }
  if (lastSegment === qCompact) {
    return 900;
  }
  if (apkCompact.length > 0 && apkCompact === qCompact) {
    return 850;
  }
  if (pkgSegments.some((seg) => seg === qCompact)) {
    return 800;
  }
  if (
    qTokens.length > 1 &&
    qTokens.every((token) => pkgSegments.includes(token) || apkTokens.includes(token))
  ) {
    return 700;
  }
  if (lastSegment.startsWith(qCompact)) {
    return 600;
  }
  if (apkCompact.length > 0 && apkCompact.startsWith(qCompact)) {
    return 550;
  }
  if (pkgSegments.some((seg) => seg.startsWith(qCompact))) {
    return 500;
  }
  if (pkgCompact.includes(qCompact)) {
    return 400;
  }
  if (apkCompact.length > 0 && apkCompact.includes(qCompact)) {
    return 350;
  }
  if (
    qTokens.length > 1 &&
    qTokens.every((token) => pkgNorm.includes(token) || apkStem.includes(token))
  ) {
    return 300;
  }
  return 0;
}

export function matchInstalledAppByQuery(
  apps: readonly InstalledAppInfo[],
  rawQuery: string,
): { readonly app: InstalledAppInfo; readonly score: number } {
  const query = normalizeAppQuery(rawQuery);
  if (query === undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "App launch query must be a non-empty string.",
      retryable: false,
    });
  }
  const normalizedCompact = normalizeAppSearchText(query).replace(/[^a-z0-9]+/g, "");
  if (normalizedCompact.length === 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `App launch query "${query}" must contain alphanumeric characters.`,
      retryable: false,
    });
  }

  let bestScore = 0;
  let bestMatches: InstalledAppInfo[] = [];
  for (const app of apps) {
    const score = scoreAppMatch(app, query);
    if (score === 0) {
      continue;
    }
    if (score > bestScore) {
      bestScore = score;
      bestMatches = [app];
    } else if (score === bestScore) {
      bestMatches.push(app);
    }
  }

  if (bestMatches.length === 0) {
    throw new PalmoError({
      code: "APP_NOT_FOUND",
      message: `No installed package matched query "${query}".`,
      retryable: false,
    });
  }

  if (bestMatches.length > 1) {
    const sorted = bestMatches
      .map((app) => app.packageName)
      .sort((a, b) => a.localeCompare(b));
    const shown = sorted.slice(0, MAX_AMBIGUOUS_CANDIDATES_IN_MESSAGE);
    const extra = sorted.length > shown.length ? `, ... (+${sorted.length - shown.length} more)` : "";
    throw new PalmoError({
      code: "AMBIGUOUS_APP_QUERY",
      message: `Ambiguous app query "${query}" matched ${sorted.length} packages: ${shown.join(", ")}${extra}. Specify packageName explicitly.`,
      retryable: false,
    });
  }

  const matched = bestMatches[0]!;
  return { app: matched, score: bestScore };
}

export async function resolveAppPackageByQuery(
  transport: AdbTransport,
  serial: string | undefined,
  rawQuery: string,
  options: ResolveAppPackageOptions = {},
): Promise<ResolvedAppPackage> {
  const query = normalizeAppQuery(rawQuery);
  if (query === undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "App launch query must be a non-empty string.",
      retryable: false,
    });
  }
  const userId = options.userId ?? 0;
  if (!Number.isInteger(userId) || userId < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid Android userId: ${String(options.userId)}.`,
      retryable: false,
    });
  }
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_APP_RESOLVE_CACHE_TTL_MS;
  if (!Number.isFinite(cacheTtlMs) || cacheTtlMs < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid cacheTtlMs value: ${String(options.cacheTtlMs)}.`,
      retryable: false,
    });
  }

  const now = options.now ?? Date.now;
  const useCache = options.useCache !== false && cacheTtlMs > 0;
  const device = await resolveDevice(transport, serial, options.env);
  const cacheKey = `${device.serial}\0${userId}`;

  let apps: readonly InstalledAppInfo[] | undefined;
  let cached = false;

  if (useCache) {
    const byKey = appResolveCacheByTransport.get(transport);
    const entry = byKey?.get(cacheKey);
    if (entry !== undefined) {
      const ageMs = now() - entry.cachedAtMs;
      if (ageMs >= 0 && ageMs <= cacheTtlMs) {
        apps = entry.apps;
        cached = true;
      } else {
        byKey?.delete(cacheKey);
      }
    }
  }

  if (apps === undefined) {
    const listed = await listAppsForSerial(transport, device.serial, {
      filter: "all",
      userId,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
    apps = listed.apps;
    if (useCache) {
      let byKey = appResolveCacheByTransport.get(transport);
      if (byKey === undefined) {
        byKey = new Map();
        appResolveCacheByTransport.set(transport, byKey);
      }
      byKey.delete(cacheKey);
      if (byKey.size >= MAX_APP_RESOLVE_CACHE_ENTRIES) {
        const oldestKey = byKey.keys().next().value;
        if (oldestKey !== undefined) {
          byKey.delete(oldestKey);
        }
      }
      byKey.set(cacheKey, { apps, cachedAtMs: now() });
    }
  }

  const matched = matchInstalledAppByQuery(apps, query);
  return {
    serial: device.serial,
    query,
    packageName: matched.app.packageName,
    score: matched.score,
    cached,
  };
}

export interface StopAppResult {
  readonly serial: string;
  readonly packageName: string;
  readonly stopped: true;
}

export interface OpenUrlResult {
  readonly serial: string;
  readonly url: string;
  readonly opened: true;
}

const VALID_FILTERS: ReadonlySet<string> = new Set<AppListFilter>(APP_LIST_FILTERS);
const SYSTEM_APK_PREFIXES = [
  "/system/",
  "/product/",
  "/vendor/",
  "/system_ext/",
] as const;

const ACTIVITY_CLASS_RE = /^[A-Za-z0-9_.$]+$/;
const ANDROID_SHELL_FAILURE_RE =
  /^(?:Error:|Failure\b|Exception\b|SecurityException\b|Permission Denial|Permission denied|Operation not permitted|Unknown package:|Can't find service:|Usage:|Killed|Aborted|Segmentation fault|sh:)/im;
const ANDROID_EXCEPTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|IllegalStateException|RemoteException|Permission Denial|Permission denied|Operation not permitted|unable to resolve Intent|does not exist|inaccessible or not found|No such file or directory)\b/i;
const BENIGN_AM_START_WARNING_RE =
  /^Warning: Activity not started, (?:its current task has been brought to the front|intent has been delivered to currently running top-most instance)\.?$/;
const AM_START_CONFIRMATION_RE = /^\s*Starting:\s+Intent\b/im;
const AM_START_ERROR_TOKEN_RE =
  /\b(?:Error:|Error\s+type\s+\d+\b|Failure\b|[A-Za-z0-9_.$]*Exception\b)/i;

function stripAmStartIntentFields(line: string): string {
  const match = /^Starting:\s+Intent\s*\{/i.exec(line);
  if (match === null) {
    return line;
  }
  const openBraceIndex = match[0].length - 1;
  const closeBraceIndex = line.indexOf("}", openBraceIndex + 1);
  if (closeBraceIndex === -1) {
    return line;
  }
  const prefix = line.slice(0, openBraceIndex + 1);
  const body = line
    .slice(openBraceIndex + 1, closeBraceIndex)
    .replace(/(^|\s)(dat|cmp|pkg)=\S+/gi, "$1$2=");
  const suffix = line.slice(closeBraceIndex);
  return `${prefix}${body}${suffix}`;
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

function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
}

function normalizeAppQuery(query: string | undefined): string | undefined {
  if (query === undefined) {
    return undefined;
  }
  if (query.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "App list query cannot contain NUL bytes.",
      retryable: false,
    });
  }
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "App list query must be a non-empty string.",
      retryable: false,
    });
  }
  return trimmed;
}

export function formatCompactAppsList(result: ListAppsResult): CompactListAppsResult {
  const compact: {
    serial: string;
    filter: AppListFilter;
    query?: string;
    count: number;
    packages: readonly string[];
  } = {
    serial: result.serial,
    filter: result.filter,
    count: result.count,
    packages: result.apps.map((app) => app.packageName),
  };
  if (result.query !== undefined) {
    compact.query = result.query;
  }
  return compact;
}

export function isSystemApkPath(codePath: string | null): boolean {
  if (codePath === null || codePath.length === 0) {
    return false;
  }
  if (codePath.includes("\0") || /[\r\n]/.test(codePath)) {
    return false;
  }
  if (
    codePath.includes("/../") ||
    codePath.endsWith("/..") ||
    codePath.includes("/./")
  ) {
    return false;
  }
  return SYSTEM_APK_PREFIXES.some((prefix) => codePath.startsWith(prefix));
}

export function parsePmListPackagesOutput(stdout: string): readonly InstalledAppInfo[] {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const byPackage = new Map<string, InstalledAppInfo>();

  for (const rawLine of normalized.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("package:")) {
      continue;
    }

    const body = line.slice("package:".length).trim();
    if (body.length === 0) {
      continue;
    }

    const lastEq = body.lastIndexOf("=");
    let codePath: string | null;
    let packageName: string;

    if (lastEq > 0) {
      codePath = body.slice(0, lastEq).trim();
      packageName = body.slice(lastEq + 1).trim();
    } else if (lastEq === -1 && !body.startsWith("/")) {
      codePath = null;
      packageName = body;
    } else {
      continue;
    }

    if (
      packageName.length === 0 ||
      /\s/.test(packageName) ||
      packageName.includes("\0")
    ) {
      continue;
    }

    const existing = byPackage.get(packageName);
    if (existing === undefined || (existing.codePath === null && codePath !== null)) {
      byPackage.set(packageName, {
        packageName,
        codePath,
        isSystemPath: isSystemApkPath(codePath),
      });
    }
  }

  return [...byPackage.values()].sort((a, b) =>
    a.packageName.localeCompare(b.packageName),
  );
}

export function parseResolvedActivityComponent(
  stdout: string,
  expectedPackage: string,
): string | null {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined || line === "No activity found") {
      continue;
    }
    const slashIndex = line.indexOf("/");
    if (slashIndex <= 0 || slashIndex === line.length - 1) {
      continue;
    }
    const pkg = line.slice(0, slashIndex);
    const cls = line.slice(slashIndex + 1);
    if (pkg === expectedPackage && ACTIVITY_CLASS_RE.test(cls)) {
      return `${pkg}/${cls}`;
    }
  }

  return null;
}

function assertShellSucceeded(
  res: ShellExecResult,
  errorCode: string,
  actionLabel: string,
): void {
  if (res.truncated) {
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} failed: ${detail}`,
      retryable: false,
    });
  }

  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} failed: ${firstLine(trimmedStderr)}`,
      retryable: false,
    });
  }

  const trimmedStdout = res.stdout.trim();
  if (
    trimmedStdout.length > 0 &&
    (ANDROID_SHELL_FAILURE_RE.test(trimmedStdout) ||
      ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout))
  ) {
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} failed: ${firstLine(trimmedStdout)}`,
      retryable: false,
    });
  }
}

function assertAmStartSucceeded(
  res: ShellExecResult,
  errorCode: string,
  actionLabel: string,
): void {
  if (res.truncated) {
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} failed: ${detail}`,
      retryable: false,
    });
  }

  const stderrLines = res.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (const line of stderrLines) {
    if (!BENIGN_AM_START_WARNING_RE.test(line)) {
      throw new PalmoError({
        code: errorCode,
        message: `${actionLabel} failed: ${line}`,
        retryable: false,
      });
    }
  }
  const hasBenignStderrWarning = stderrLines.length > 0;

  let hasBenignStdoutWarning = false;
  const trimmedStdout = res.stdout.trim();
  if (trimmedStdout.length > 0) {
    const stdoutLines = trimmedStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    for (const line of stdoutLines) {
      const sanitizedLine = stripAmStartIntentFields(line);
      if (
        ANDROID_SHELL_FAILURE_RE.test(sanitizedLine) ||
        ANDROID_EXCEPTION_TOKEN_RE.test(sanitizedLine) ||
        AM_START_ERROR_TOKEN_RE.test(sanitizedLine)
      ) {
        throw new PalmoError({
          code: errorCode,
          message: `${actionLabel} failed: ${line}`,
          retryable: false,
        });
      }
      if (/^Starting:\s+Intent\b/i.test(line)) {
        continue;
      }
      if (/\bWarning:/i.test(line)) {
        if (BENIGN_AM_START_WARNING_RE.test(line)) {
          hasBenignStdoutWarning = true;
          continue;
        }
        throw new PalmoError({
          code: errorCode,
          message: `${actionLabel} failed: ${line}`,
          retryable: false,
        });
      }
    }
  }

  const hasStartConfirmation = AM_START_CONFIRMATION_RE.test(res.stdout);
  if ((hasBenignStderrWarning || hasBenignStdoutWarning || res.exitCode === null) && !hasStartConfirmation) {
    const detail =
      firstLine(res.stdout) ||
      firstLine(res.stderr) ||
      (res.exitCode === null
        ? "am start did not return launch confirmation (exitCode=null)."
        : "am start did not return launch confirmation.");
    throw new PalmoError({
      code: errorCode,
      message: `${actionLabel} failed: ${detail}`,
      retryable: false,
    });
  }
}

export async function listAppsForSerial(
  transport: AdbTransport,
  serial: string,
  options: ListAppsOptions = {},
): Promise<ListAppsResult> {
  const filter = options.filter ?? "all";
  if (!VALID_FILTERS.has(filter)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid app list filter "${String(filter)}". Expected one of: ${APP_LIST_FILTERS.join(", ")}.`,
      retryable: false,
    });
  }

  const userId = options.userId ?? 0;
  if (!Number.isInteger(userId) || userId < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid Android userId: ${String(options.userId)}.`,
      retryable: false,
    });
  }

  const query = normalizeAppQuery(options.query);

  const argv: string[] = ["pm", "list", "packages", "-f"];
  if (filter === "user") {
    argv.push("-3");
  } else if (filter === "system") {
    argv.push("-s");
  } else if (filter === "disabled") {
    argv.push("-d");
  }
  argv.push("--user", String(userId));

  const res = await transport.shell(
    serial,
    buildShellCommand(argv),
    buildShellOptions(options.timeoutMs),
  );
  assertShellSucceeded(res, "ADB_COMMAND_FAILED", "Listing installed packages");

  const allApps = parsePmListPackagesOutput(res.stdout);
  if (res.stdout.trim().length > 0 && allApps.length === 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unexpected output while listing installed packages: ${firstLine(res.stdout)}`,
      retryable: false,
    });
  }

  const apps =
    query !== undefined
      ? allApps.filter((app) => app.packageName.toLowerCase().includes(query.toLowerCase()))
      : allApps;

  const result: {
    serial: string;
    filter: AppListFilter;
    query?: string;
    count: number;
    apps: readonly InstalledAppInfo[];
  } = {
    serial,
    filter,
    count: apps.length,
    apps,
  };
  if (query !== undefined) {
    result.query = query;
  }
  return result;
}

export async function listApps(
  transport: AdbTransport,
  serial?: string,
  options: ListAppsOptions = {},
): Promise<ListAppsResult> {
  const filter = options.filter ?? "all";
  if (!VALID_FILTERS.has(filter)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid app list filter "${String(filter)}". Expected one of: ${APP_LIST_FILTERS.join(", ")}.`,
      retryable: false,
    });
  }

  if (
    options.userId !== undefined &&
    (!Number.isInteger(options.userId) || options.userId < 0)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid Android userId: ${String(options.userId)}.`,
      retryable: false,
    });
  }

  normalizeAppQuery(options.query);

  const device = await resolveDevice(transport, serial, options.env);
  return listAppsForSerial(transport, device.serial, options);
}

function toShellExecOptions(options: AppExecOptions): ShellExecOptions {
  const shellOpts: {
    timeoutMs?: number;
    maxOutputBytes?: number;
    allowConcurrent?: boolean;
  } = {};
  if (options.timeoutMs !== undefined) {
    shellOpts.timeoutMs = options.timeoutMs;
  }
  if (options.maxOutputBytes !== undefined) {
    shellOpts.maxOutputBytes = options.maxOutputBytes;
  }
  if (options.allowConcurrent !== undefined) {
    shellOpts.allowConcurrent = options.allowConcurrent;
  }
  return shellOpts;
}

function toInstallApkOptions(options: InstallAppOptions): InstallApkOptions {
  const apkOpts: { timeoutMs?: number; maxOutputBytes?: number } = {};
  if (options.timeoutMs !== undefined) {
    apkOpts.timeoutMs = options.timeoutMs;
  }
  if (options.maxOutputBytes !== undefined) {
    apkOpts.maxOutputBytes = options.maxOutputBytes;
  }
  return apkOpts;
}

export async function installApp(
  transport: AdbTransport,
  serial: string | undefined,
  apkPath: string,
  options: InstallAppOptions = {},
): Promise<InstallAppResult> {
  if (apkPath.trim().length === 0 || apkPath.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_APK",
      message: "APK path must be a non-empty file path.",
      retryable: false,
    });
  }

  const resolvedPath = path.resolve(apkPath);
  if (path.extname(resolvedPath).toLowerCase() !== ".apk") {
    throw new PalmoError({
      code: "INVALID_APK",
      message: `Expected an ".apk" file path, received "${resolvedPath}".`,
      retryable: false,
    });
  }

  let sizeBytes: number;
  try {
    const fileStats = await stat(resolvedPath);
    if (!fileStats.isFile()) {
      throw new PalmoError({
        code: "INVALID_APK",
        message: `APK path is not a regular file: "${resolvedPath}".`,
        retryable: false,
      });
    }
    if (fileStats.size === 0) {
      throw new PalmoError({
        code: "INVALID_APK",
        message: `APK file is empty: "${resolvedPath}".`,
        retryable: false,
      });
    }
    sizeBytes = fileStats.size;
    await access(resolvedPath, fsConstants.R_OK);
  } catch (error) {
    if (error instanceof PalmoError) {
      throw error;
    }
    const code = getErrnoCode(error);
    const detail = error instanceof Error ? error.message : String(error);
    if (code === "ENOENT") {
      throw new PalmoError({
        code: "APK_NOT_FOUND",
        message: `APK file not found: "${resolvedPath}".`,
        retryable: false,
      });
    }
    throw new PalmoError({
      code: "INVALID_APK",
      message: `Cannot read APK file "${resolvedPath}": ${detail}`,
      retryable: false,
    });
  }

  const device = await resolveDevice(transport, serial, options.env);
  if (typeof transport.installApk !== "function") {
    throw new PalmoError({
      code: "UNSUPPORTED_TRANSPORT",
      message: "Current ADB transport does not support APK installation.",
      retryable: false,
    });
  }

  const res = await transport.installApk(
    device.serial,
    resolvedPath,
    toInstallApkOptions(options),
  );
  assertShellSucceeded(res, "APP_INSTALL_FAILED", "Installing APK");

  if (!/^\s*Success\s*$/m.test(res.stdout)) {
    const detail = firstLine(res.stdout) || "pm install did not confirm Success.";
    throw new PalmoError({
      code: "APP_INSTALL_FAILED",
      message: `Installing APK failed: ${detail}`,
      retryable: false,
    });
  }

  invalidateAppResolveCache(transport, device.serial);

  return {
    serial: device.serial,
    apkPath: resolvedPath,
    sizeBytes,
    installed: true,
    output: res.stdout.trim(),
  };
}

export async function launchApp(
  transport: AdbTransport,
  serial: string | undefined,
  packageName: string,
  options: AppExecOptions = {},
): Promise<LaunchAppResult> {
  const pkg = validatePackageName(packageName);
  const device = await resolveDevice(transport, serial, options.env);
  const shellOpts = toShellExecOptions(options);

  return transport.enqueue(device.serial, async () => {
    const resolveCmd = buildShellCommand([
      "cmd",
      "package",
      "resolve-activity",
      "--brief",
      pkg,
    ]);
    const resolveRes = await transport.shell(device.serial, resolveCmd, shellOpts);
    const resolveNonComponentStdout = resolveRes.stdout
      .split(/\r?\n/)
      .filter((line) => parseResolvedActivityComponent(line, pkg) === null)
      .join("\n");
    assertShellSucceeded(
      { ...resolveRes, stdout: resolveNonComponentStdout },
      "APP_LAUNCH_FAILED",
      `Resolving launcher activity for "${pkg}"`,
    );

    const component = parseResolvedActivityComponent(resolveRes.stdout, pkg);
    if (component === null) {
      invalidateAppResolveCache(transport, device.serial);
      throw new PalmoError({
        code: "APP_LAUNCH_FAILED",
        message: `No launchable activity found for package "${pkg}".`,
        retryable: false,
      });
    }

    const startCmd = buildShellCommand(["am", "start", "-n", component]);
    const startRes = await transport.shell(device.serial, startCmd, shellOpts);
    try {
      assertAmStartSucceeded(startRes, "APP_LAUNCH_FAILED", `Launching "${pkg}"`);
    } catch (error) {
      invalidateAppResolveCache(transport, device.serial);
      throw error;
    }

    return {
      serial: device.serial,
      packageName: pkg,
      component,
      launched: true,
    };
  });
}

export async function stopApp(
  transport: AdbTransport,
  serial: string | undefined,
  packageName: string,
  options: AppExecOptions = {},
): Promise<StopAppResult> {
  const pkg = validatePackageName(packageName);
  const device = await resolveDevice(transport, serial, options.env);
  const shellOpts = toShellExecOptions(options);

  return transport.enqueue(device.serial, async () => {
    const cmd = buildShellCommand(["am", "force-stop", pkg]);
    const res = await transport.shell(device.serial, cmd, shellOpts);
    assertShellSucceeded(res, "APP_STOP_FAILED", `Stopping "${pkg}"`);

    if (res.stdout.trim().length > 0) {
      throw new PalmoError({
        code: "APP_STOP_FAILED",
        message: `Stopping "${pkg}" failed: ${firstLine(res.stdout)}`,
        retryable: false,
      });
    }

    return {
      serial: device.serial,
      packageName: pkg,
      stopped: true,
    };
  });
}

export async function openUrl(
  transport: AdbTransport,
  serial: string | undefined,
  rawUrl: string,
  options: AppExecOptions = {},
): Promise<OpenUrlResult> {
  const safeUrl = validateSafeHttpUrl(rawUrl);
  const device = await resolveDevice(transport, serial, options.env);
  const shellOpts = toShellExecOptions(options);

  return transport.enqueue(device.serial, async () => {
    const cmd = buildShellCommand([
      "am",
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      safeUrl,
    ]);
    const res = await transport.shell(device.serial, cmd, shellOpts);
    assertAmStartSucceeded(res, "OPEN_URL_FAILED", `Opening URL "${safeUrl}"`);

    return {
      serial: device.serial,
      url: safeUrl,
      opened: true,
    };
  });
}
