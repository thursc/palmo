import {
  buildAtomicStorageMoveCommand,
  buildShellCommand,
  buildStorageProbeCommand,
  getParentStoragePath,
  isStorageTrashPath,
  normalizeStoragePath,
  parseAtomicStorageMoveOutcome,
  parseStorageProbeKind,
  STORAGE_EMULATED_ROOT,
  STORAGE_ROOT,
  STORAGE_TRASH_ROOT,
  validateStoragePath,
  type StoragePathValidationOptions,
  type StorageProbeKind,
} from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
  type ShellExecResult,
} from "../adb/transport.js";
import { isForceStrictEnforced, type GuardMode } from "../guard/guard.js";
import {
  generateHistoryId,
  type HistoryRecord,
  type HistoryStore,
  type StorageMoveHistoryEntry,
  type StorageTrashHistoryEntry,
} from "../history/history.js";
import { PalmoError } from "../types.js";

export {
  isStorageTrashPath,
  normalizeStoragePath,
  STORAGE_EMULATED_ROOT,
  STORAGE_ROOT,
  STORAGE_TRASH_ROOT,
  validateStoragePath,
  type StoragePathValidationOptions,
};

export const STORAGE_DOWNLOAD_ROOT = "/sdcard/Download";
export const STORAGE_ANDROID_ROOT = "/sdcard/Android";
export const STORAGE_ANDROID_DATA_ROOT = "/sdcard/Android/data";
export const STORAGE_ANDROID_OBB_ROOT = "/sdcard/Android/obb";
export const STORAGE_ANDROID_MEDIA_ROOT = "/sdcard/Android/media";
export const MAX_STORAGE_LIST_LIMIT = 200;
export const DEFAULT_ANALYZE_LIMIT = 20;
export const DEFAULT_ANALYZE_MIN_SIZE_MB = 10;
export const DEFAULT_STORAGE_ANALYZE_TIMEOUT_MS = 60_000;
export const DEFAULT_MCP_STORAGE_ANALYZE_MAX_BYTES = 8_192;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_STORAGE_TRASH_PATHS = 100;

export const STRICT_PROTECTED_STORAGE_PATHS = [
  "/sdcard/DCIM/Camera",
  "/sdcard/DCIM",
  "/sdcard/Android/data",
  "/sdcard/Android/obb",
  "/sdcard/WhatsApp/Databases",
  "/sdcard/WhatsApp/Backups",
  "/sdcard/Android/media/com.whatsapp/WhatsApp/Databases",
  "/sdcard/Android/media/com.whatsapp/WhatsApp/Backups",
] as const;

export type StorageEntryKind = "file" | "dir";

export interface StorageDirectoryEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sizeMb: number;
}

export interface StorageFileEntry {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sizeMb: number;
}

export interface StorageCleanupCandidates {
  readonly staleApks: readonly StorageFileEntry[];
  readonly trashPath: string;
  readonly trashSizeBytes: number;
  readonly trashSizeMb: number;
}

export interface StorageDiskstatsSummary {
  readonly appSizeMb: number | null;
  readonly appDataSizeMb: number | null;
  readonly appCacheSizeMb: number | null;
  readonly photosSizeMb: number | null;
  readonly videosSizeMb: number | null;
  readonly audioSizeMb: number | null;
  readonly downloadsSizeMb: number | null;
  readonly otherSizeMb: number | null;
}

export interface AnalyzeStorageOptions {
  readonly serial?: string;
  readonly path?: string;
  readonly limit?: number;
  readonly minSizeMb?: number;
  readonly includeAndroid?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface StorageAnalyzeResult {
  readonly serial: string;
  readonly path: string;
  readonly limit: number;
  readonly minSizeMb: number;
  readonly excludedPaths: readonly string[];
  readonly storageSummary: StorageDiskstatsSummary | null;
  readonly topDirectories: readonly StorageDirectoryEntry[];
  readonly largestFiles: readonly StorageFileEntry[];
  readonly cleanupCandidates: StorageCleanupCandidates;
}

export interface StorageAnalyzeOmittedCounts {
  readonly topDirectories: number;
  readonly largestFiles: number;
  readonly staleApks: number;
}

export interface BoundedStorageAnalyzeResult extends StorageAnalyzeResult {
  readonly truncated?: boolean;
  readonly omittedCounts?: StorageAnalyzeOmittedCounts;
}

export interface ListStorageOptions {
  readonly serial?: string;
  readonly path?: string;
  readonly limit?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface StorageListEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: StorageEntryKind;
  readonly sizeBytes: number;
  readonly modifiedEpochSec: number | null;
}

export interface StorageListResult {
  readonly serial: string;
  readonly path: string;
  readonly limit: number;
  readonly count: number;
  readonly truncated: boolean;
  readonly entries: readonly StorageListEntry[];
}

export interface TrashStorageOptions {
  readonly paths: readonly string[];
  readonly serial?: string;
  readonly dryRun?: boolean;
  readonly guardMode?: GuardMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface PlannedTrashItem {
  readonly originalPath: string;
  readonly trashPath: string;
  readonly kind: StorageEntryKind;
}

export interface MovedTrashItem extends PlannedTrashItem {
  readonly command: string;
}

export type StorageSkipReason = "NOT_FOUND" | "DUPLICATE_TARGET" | "UNSUPPORTED_TYPE";

export interface SkippedStorageItem {
  readonly path: string;
  readonly reason: StorageSkipReason;
  readonly message: string;
}

export interface TrashStorageResult {
  readonly serial: string;
  readonly dryRun: boolean;
  readonly guardMode: GuardMode;
  readonly trashRoot: string;
  readonly historyId: string | null;
  readonly planned: readonly PlannedTrashItem[];
  readonly moved: readonly MovedTrashItem[];
  readonly skipped: readonly SkippedStorageItem[];
}

export interface MoveStorageOptions {
  readonly from: string;
  readonly to: string;
  readonly serial?: string;
  readonly dryRun?: boolean;
  readonly guardMode?: GuardMode;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface MoveStorageResult {
  readonly serial: string;
  readonly dryRun: boolean;
  readonly guardMode: GuardMode;
  readonly from: string;
  readonly to: string;
  readonly kind: StorageEntryKind;
  readonly historyId: string | null;
  readonly moved: boolean;
  readonly command: string | null;
}

const BYTES_PER_MIB = 1024 * 1024;
const DEFAULT_DISKSTATS_TIMEOUT_MS = 10_000;
const MEDIASTORE_PRIMARY_FILE_URI = "content://media/external_primary/file";
const MEDIASTORE_LARGEST_FILES_MIN_CAP = 500;
const MEDIASTORE_LARGEST_FILES_MAX_CAP = 2000;
const MEDIASTORE_CONTENT_OK_SENTINEL = "__PALMO_CONTENT_OK__";
const MEDIASTORE_CAPPED_SENTINEL = "__PALMO_MEDIASTORE_CAPPED__";
const DU_LINE_RE = /^\s*(\d+)\s+(\/.+)$/;
const STAT_SIZE_PATH_RE = /^\s*(\d+)\s+(\/.+)$/;
const STAT_LIST_LINE_RE = /^([^|]+)\|(\d+)\|([^|]*)\|(\/.+)$/;
const MEDIASTORE_NO_RESULT_RE = /^[ \t]*No result found\.?[ \t]*$/i;
const MEDIASTORE_ROW_ANY_RE = /^Row:\s*\d+\s+_size=(\d+|NULL),\s*_data=(.*)$/;
const MEDIASTORE_ROW_SIZED_RE = /^Row:\s*\d+\s+_size=(\d+),\s*_data=(.+)$/;
const MEDIASTORE_SUMMARY_LINE_RE = /^\s*(\d+)\s+(\d+)\s*$/;
const DISKSTATS_LINE_RE =
  /^\s*(App Size|App Data Size|App Cache Size|Photos Size|Videos Size|Audio Size|Downloads Size|Other Size)\s*:\s*(\d+)\s*$/i;
const DISKSTATS_FIELD_MAP: Readonly<Record<string, keyof StorageDiskstatsSummary>> = {
  "app size": "appSizeMb",
  "app data size": "appDataSizeMb",
  "app cache size": "appCacheSizeMb",
  "photos size": "photosSizeMb",
  "videos size": "videosSizeMb",
  "audio size": "audioSizeMb",
  "downloads size": "downloadsSizeMb",
  "other size": "otherSizeMb",
};
const PERMISSION_WARNING_RE = /permission denied|operation not permitted/i;
const FATAL_SHELL_ERROR_RE =
  /not found|inaccessible or not found|no such file or directory|invalid option|unknown option|bad option|unrecognized option|syntax error|usage:/i;

export const MEDIASTORE_ANDROID_MEDIA_SUM_AWK_PROGRAM = [
  '{ sub(/\\r$/, "") }',
  `$0 == "${MEDIASTORE_CONTENT_OK_SENTINEL}" { ok=1; next }`,
  '/^Row:[ \\t]*[0-9]+[ \\t]+_size=[0-9]+[ \\t]*$/ { s+=$2; c++; rows=1; next }',
  '/^Row:[ \\t]*[0-9]+[ \\t]+_size=NULL[ \\t]*$/ { rows=1; next }',
  '/^No result found\\.?[ \\t]*$/ { empty=1; next }',
  '/^[ \\t]*$/ { next }',
  "{ bad=1; exit 2 }",
  'END { if (!ok || bad || (!rows && !empty) || (rows && empty)) exit 2; printf "%.0f %.0f\\n", s+0, c+0 }',
].join(" ");

export const MEDIASTORE_LARGEST_FILES_AWK_PROGRAM = [
  '{ sub(/\\r$/, "") }',
  `$0 == "${MEDIASTORE_CONTENT_OK_SENTINEL}" { ok=1; next }`,
  '/^No result found\\.?[ \\t]*$/ { empty=1; next }',
  '/^Row:[ \\t]*[0-9]+[ \\t]+_size=([0-9]+|NULL),[ \\t]*_data=/ { if (n < cap) { print; n++ } else { capped=1; exit 0 } next }',
  '/^[ \\t]*$/ { next }',
  "{ bad=1; exit 2 }",
  `END { if (bad || (empty && n > 0)) exit 2; if (capped) { print "${MEDIASTORE_CAPPED_SENTINEL}"; exit 0 } if (!ok || (n == 0 && !empty)) exit 2; if (empty && n == 0) print "No result found." }`,
].join(" ");

const MEDIASTORE_ANDROID_MEDIA_SUM_CMD = [
  "(",
  buildShellCommand([
    "content",
    "query",
    "--uri",
    MEDIASTORE_PRIMARY_FILE_URI,
    "--projection",
    "_size",
    "--where",
    "relative_path LIKE 'Android/media/%'",
  ]),
  "&&",
  buildShellCommand(["echo", MEDIASTORE_CONTENT_OK_SENTINEL]),
  ")",
  "|",
  buildShellCommand(["awk", "-F", "_size=", MEDIASTORE_ANDROID_MEDIA_SUM_AWK_PROGRAM]),
].join(" ");

const DUMPSYS_DISKSTATS_CMD = buildShellCommand(["dumpsys", "diskstats"]);

function bytesToMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MIB) * 100) / 100;
}

function firstLine(text: string): string {
  const trimmed = text.trim();
  const line = trimmed.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : trimmed;
}

function buildShellOptions(timeoutMs: number | undefined): ShellExecOptions | undefined {
  return timeoutMs !== undefined ? { timeoutMs } : undefined;
}

function buildConcurrentShellOptions(timeoutMs: number | undefined): ShellExecOptions {
  return timeoutMs !== undefined
    ? { timeoutMs, allowConcurrent: true }
    : { allowConcurrent: true };
}

function callShellSafely(
  transport: AdbTransport,
  serial: string,
  command: string | readonly string[],
  options?: ShellExecOptions,
): Promise<ShellExecResult> {
  try {
    return Promise.resolve(transport.shell(serial, command, options));
  } catch (error) {
    return Promise.reject(error);
  }
}

function validatePositiveLimit(limit: number | undefined, defaultValue: number): number {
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

function validateMinSizeMb(minSizeMb: number | undefined): number {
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

function validateGuardMode(mode: GuardMode | undefined, env?: NodeJS.ProcessEnv): GuardMode {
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
  const lower = normalizedPath.toLowerCase();
  for (const protectedPath of STRICT_PROTECTED_STORAGE_PATHS) {
    const protectedLower = protectedPath.toLowerCase();
    if (
      lower === protectedLower ||
      lower.startsWith(`${protectedLower}/`) ||
      protectedLower.startsWith(`${lower}/`)
    ) {
      return protectedPath;
    }
  }
  return null;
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

function sanitizeTrashBasename(normalizedPath: string): string {
  const lastSlash = normalizedPath.lastIndexOf("/");
  const base = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
  const sanitized = base
    .replaceAll(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 120);
  return sanitized.length > 0 && sanitized !== "." && sanitized !== ".." ? sanitized : "item";
}

function pathsOverlapCaseInsensitive(a: string, b: string): boolean {
  const aLower = a.toLowerCase();
  const bLower = b.toLowerCase();
  return (
    aLower === bLower ||
    aLower.startsWith(`${bLower}/`) ||
    bLower.startsWith(`${aLower}/`)
  );
}

function normalizeShellOutputPath(rawPath: string): string | null {
  if (rawPath.length === 0) {
    return null;
  }
  try {
    return normalizeStoragePath(rawPath);
  } catch {
    return null;
  }
}

function isOnlyPermissionWarningStderr(stderr: string): boolean {
  const lines = stderr
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return false;
  }
  return lines.every(
    (line) => PERMISSION_WARNING_RE.test(line) && !FATAL_SHELL_ERROR_RE.test(line),
  );
}

async function probeStoragePath(
  transport: AdbTransport,
  serial: string,
  normalizedPath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<StorageProbeKind> {
  const cmd = buildStorageProbeCommand(normalizedPath);
  const res = await transport.shell(serial, cmd, shellOpts);
  if (res.truncated) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": command output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": ${detail}`,
      retryable: false,
    });
  }
  const kind = parseStorageProbeKind(res.stdout);
  if (kind === null) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout) || "unrecognized probe response";
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `Failed to inspect "${normalizedPath}": ${detail}`,
      retryable: false,
    });
  }
  return kind;
}

function assertReadOnlyScanResult(res: ShellExecResult, label: string): void {
  if (res.truncated) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} output exceeded the safe buffer limit.`,
      retryable: false,
    });
  }

  const trimmedStderr = res.stderr.trim();
  const permissionOnlyStderr =
    trimmedStderr.length > 0 && isOnlyPermissionWarningStderr(trimmedStderr);

  if (trimmedStderr.length > 0 && !permissionOnlyStderr) {
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} failed: ${firstLine(trimmedStderr)}`,
      retryable: false,
    });
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    // On Android 11-16, du/find under /sdcard may exit 1 after emitting permission-denied
    // warnings on restricted subdirectories while still returning valid scan data on stdout.
    if (permissionOnlyStderr) {
      return;
    }
    const detail = firstLine(trimmedStderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
    throw new PalmoError({
      code: "STORAGE_OPERATION_FAILED",
      message: `${label} failed: ${detail}`,
      retryable: false,
    });
  }
}

export function parseDuDirectoriesOutput(
  stdout: string,
  targetPath: string,
  limit: number,
): readonly StorageDirectoryEntry[] {
  const canonicalTarget = normalizeStoragePath(targetPath);
  const excludeTrash = !isStorageTrashPath(canonicalTarget);
  const prefix = `${canonicalTarget}/`;
  const byPath = new Map<string, StorageDirectoryEntry>();

  for (const rawLine of stdout.replaceAll("\r\n", "\n").split("\n")) {
    const match = DU_LINE_RE.exec(rawLine);
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    const kb = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(kb) || kb < 0) {
      continue;
    }
    const entryPath = normalizeShellOutputPath(match[2]);
    if (entryPath === null || entryPath === canonicalTarget || !entryPath.startsWith(prefix)) {
      continue;
    }
    if (excludeTrash && isStorageTrashPath(entryPath)) {
      continue;
    }
    const sizeBytes = kb * 1024;
    byPath.set(entryPath, {
      path: entryPath,
      sizeBytes,
      sizeMb: bytesToMb(sizeBytes),
    });
  }

  return [...byPath.values()]
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
    .slice(0, limit);
}

export function parseDuSummaryBytes(stdout: string): number {
  for (const rawLine of stdout.replaceAll("\r\n", "\n").split("\n")) {
    const match = DU_LINE_RE.exec(rawLine);
    if (match?.[1] === undefined) {
      continue;
    }
    const kb = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(kb) && kb >= 0) {
      return kb * 1024;
    }
  }
  return 0;
}

function isPathEqualOrUnder(normalizedPath: string, rootPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  const rootLower = rootPath.toLowerCase();
  return lower === rootLower || lower.startsWith(`${rootLower}/`);
}

function computeMediaStoreRowCap(limit: number): number {
  return Math.min(
    MEDIASTORE_LARGEST_FILES_MAX_CAP,
    Math.max(MEDIASTORE_LARGEST_FILES_MIN_CAP, limit * 10),
  );
}

function buildMediaStoreLargestFilesCommand(
  targetPath: string,
  minSizeBytes: number,
  cap: number,
): string {
  if (!Number.isSafeInteger(minSizeBytes) || minSizeBytes < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "minSizeMb produces an out-of-range byte threshold.",
      retryable: false,
    });
  }
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "MediaStore row cap must be a positive integer.",
      retryable: false,
    });
  }
  const whereClause =
    targetPath === STORAGE_ANDROID_MEDIA_ROOT
      ? `_size>=${minSizeBytes} AND relative_path LIKE 'Android/media/%'`
      : `_size>=${minSizeBytes}`;
  const queryCmd = buildShellCommand([
    "content",
    "query",
    "--uri",
    MEDIASTORE_PRIMARY_FILE_URI,
    "--projection",
    "_size:_data",
    "--where",
    whereClause,
    "--sort",
    "_size DESC",
  ]);
  const sentinelCmd = buildShellCommand(["echo", MEDIASTORE_CONTENT_OK_SENTINEL]);
  const awkCmd = buildShellCommand([
    "awk",
    "-v",
    `cap=${cap}`,
    MEDIASTORE_LARGEST_FILES_AWK_PROGRAM,
  ]);
  return `( ${queryCmd} && ${sentinelCmd} ) | ${awkCmd}`;
}

function buildFindLargestFilesCommand(
  targetPath: string,
  minSizeBytes: number,
  prunePaths: readonly string[] = [],
): string {
  const findArgs: string[] = ["find", "-H", targetPath];
  for (const prunePath of prunePaths) {
    findArgs.push("-path", prunePath, "-prune", "-o");
  }
  findArgs.push("-type", "f");
  if (minSizeBytes > 0) {
    findArgs.push("-size", `+${minSizeBytes - 1}c`);
  }
  findArgs.push("-exec", "stat", "-c", "%s %n", "{}", "+");
  return buildShellCommand(findArgs);
}

export interface MediaStoreSummary {
  readonly sizeBytes: number;
  readonly fileCount: number;
}

export function parseMediaStoreSummaryOutput(stdout: string): MediaStoreSummary | null {
  const nonEmptyLines = stdout
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length !== 1) {
    return null;
  }
  const first = nonEmptyLines[0];
  if (first === undefined) {
    return null;
  }
  const match = MEDIASTORE_SUMMARY_LINE_RE.exec(first);
  if (match?.[1] === undefined || match[2] === undefined) {
    return null;
  }
  const sizeBytes = Number.parseInt(match[1], 10);
  const fileCount = Number.parseInt(match[2], 10);
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !Number.isSafeInteger(fileCount) ||
    fileCount < 0
  ) {
    return null;
  }
  return { sizeBytes, fileCount };
}

export interface ParsedMediaStoreLargestFiles {
  readonly ok: boolean;
  readonly files: readonly StorageFileEntry[];
  readonly capped: boolean;
  readonly rawRowCount: number;
}

export function parseMediaStoreLargestFilesOutput(
  stdout: string,
  targetPath: string,
  options: {
    readonly minSizeBytes: number;
    readonly limit: number;
    readonly excludeTrash?: boolean;
    readonly excludePrefixes?: readonly string[];
  },
): ParsedMediaStoreLargestFiles {
  const canonicalTarget = normalizeStoragePath(targetPath);
  const prefix = `${canonicalTarget}/`;
  const excludeTrash = options.excludeTrash ?? !isStorageTrashPath(canonicalTarget);
  const excludePrefixes = options.excludePrefixes ?? [];

  const nonEmptyLines = stdout
    .split("\n")
    .map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line))
    .filter((line) => line.length > 0);

  if (nonEmptyLines.length === 0) {
    return { ok: false, files: [], capped: false, rawRowCount: 0 };
  }

  if (nonEmptyLines.length === 1 && MEDIASTORE_NO_RESULT_RE.test(nonEmptyLines[0] ?? "")) {
    return { ok: true, files: [], capped: false, rawRowCount: 0 };
  }

  let capped = false;
  let dataLines = nonEmptyLines;
  if (nonEmptyLines[nonEmptyLines.length - 1] === MEDIASTORE_CAPPED_SENTINEL) {
    capped = true;
    dataLines = nonEmptyLines.slice(0, -1);
    if (dataLines.length === 0) {
      return { ok: false, files: [], capped: false, rawRowCount: 0 };
    }
  }

  const byPath = new Map<string, StorageFileEntry>();
  let rawRowCount = 0;
  for (const line of dataLines) {
    if (!MEDIASTORE_ROW_ANY_RE.test(line)) {
      return { ok: false, files: [], capped: false, rawRowCount: 0 };
    }
    rawRowCount += 1;
    const sizedMatch = MEDIASTORE_ROW_SIZED_RE.exec(line);
    if (sizedMatch?.[1] === undefined || sizedMatch[2] === undefined) {
      // Valid MediaStore row with _size=NULL or empty _data: skip safely.
      continue;
    }
    const sizeBytes = Number.parseInt(sizedMatch[1], 10);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < options.minSizeBytes) {
      continue;
    }
    const entryPath = normalizeShellOutputPath(sizedMatch[2]);
    if (entryPath === null || !entryPath.startsWith(prefix)) {
      continue;
    }
    if (excludeTrash && isStorageTrashPath(entryPath)) {
      continue;
    }
    if (excludePrefixes.some((excluded) => isPathEqualOrUnder(entryPath, excluded))) {
      continue;
    }
    const existing = byPath.get(entryPath);
    if (existing === undefined || sizeBytes > existing.sizeBytes) {
      byPath.set(entryPath, {
        path: entryPath,
        sizeBytes,
        sizeMb: bytesToMb(sizeBytes),
      });
    }
  }

  const files = [...byPath.values()]
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
    .slice(0, options.limit);

  return { ok: true, files, capped, rawRowCount };
}

export function parseDiskstatsSummary(stdout: string): StorageDiskstatsSummary | null {
  const values: {
    appSizeMb: number | null;
    appDataSizeMb: number | null;
    appCacheSizeMb: number | null;
    photosSizeMb: number | null;
    videosSizeMb: number | null;
    audioSizeMb: number | null;
    downloadsSizeMb: number | null;
    otherSizeMb: number | null;
  } = {
    appSizeMb: null,
    appDataSizeMb: null,
    appCacheSizeMb: null,
    photosSizeMb: null,
    videosSizeMb: null,
    audioSizeMb: null,
    downloadsSizeMb: null,
    otherSizeMb: null,
  };
  let matched = 0;

  for (const rawLine of stdout.replaceAll("\r\n", "\n").split("\n")) {
    const match = DISKSTATS_LINE_RE.exec(rawLine);
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    const field = DISKSTATS_FIELD_MAP[match[1].toLowerCase()];
    if (field === undefined) {
      continue;
    }
    const bytes = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      continue;
    }
    values[field] = bytesToMb(bytes);
    matched += 1;
  }

  return matched > 0 ? values : null;
}

function extractMediaStoreSummary(
  settled: PromiseSettledResult<ShellExecResult | null>,
): MediaStoreSummary | null {
  if (settled.status !== "fulfilled" || settled.value === null) {
    return null;
  }
  const res = settled.value;
  if (res.truncated) {
    return null;
  }
  if (res.exitCode !== 0) {
    return null;
  }
  if (res.stderr.trim().length > 0) {
    return null;
  }
  return parseMediaStoreSummaryOutput(res.stdout);
}

function extractMediaStoreLargestFiles(
  settled: PromiseSettledResult<ShellExecResult | null>,
  targetPath: string,
  options: {
    readonly minSizeBytes: number;
    readonly limit: number;
    readonly cap: number;
    readonly excludePrefixes: readonly string[];
  },
): readonly StorageFileEntry[] | null {
  if (settled.status !== "fulfilled" || settled.value === null) {
    return null;
  }
  const res = settled.value;
  if (res.truncated) {
    return null;
  }
  if (res.exitCode !== 0) {
    return null;
  }
  if (res.stderr.trim().length > 0) {
    return null;
  }
  const parsed = parseMediaStoreLargestFilesOutput(res.stdout, targetPath, {
    minSizeBytes: options.minSizeBytes,
    limit: options.limit,
    excludePrefixes: options.excludePrefixes,
  });
  if (!parsed.ok) {
    return null;
  }
  // If MediaStore hit the row cap before local filters could fill `limit` eligible entries,
  // eligible files past the cap could have been dropped -> fall back to pruned find.
  if ((parsed.capped || parsed.rawRowCount >= options.cap) && parsed.files.length < options.limit) {
    return null;
  }
  return parsed.files;
}

export function formatBoundedStorageAnalyzeResult(
  result: StorageAnalyzeResult,
  maxBytes = DEFAULT_MCP_STORAGE_ANALYZE_MAX_BYTES,
): BoundedStorageAnalyzeResult {
  if (Buffer.byteLength(JSON.stringify(result), "utf8") <= maxBytes) {
    return result;
  }

  const topDirs = [...result.topDirectories];
  const largest = [...result.largestFiles];
  const apks = [...result.cleanupCandidates.staleApks];
  const origTopCount = topDirs.length;
  const origLargestCount = largest.length;
  const origApkCount = apks.length;

  const topDirBytes = topDirs.map((entry) => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1);
  const largestBytes = largest.map((entry) => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1);
  const apkBytes = apks.map((entry) => Buffer.byteLength(JSON.stringify(entry), "utf8") + 1);

  const buildCandidate = (): BoundedStorageAnalyzeResult => ({
    ...result,
    topDirectories: topDirs,
    largestFiles: largest,
    cleanupCandidates: {
      ...result.cleanupCandidates,
      staleApks: apks,
    },
    truncated: true,
    omittedCounts: {
      topDirectories: origTopCount - topDirs.length,
      largestFiles: origLargestCount - largest.length,
      staleApks: origApkCount - apks.length,
    },
  });

  const popOne = (): number => {
    // Trim from the longest remaining list (tie-break: staleApks -> largestFiles -> topDirectories)
    // so the highest-signal entries stay balanced across sections.
    if (apks.length >= largest.length && apks.length >= topDirs.length && apks.length > 0) {
      apks.pop();
      return apkBytes.pop() ?? 0;
    }
    if (largest.length >= topDirs.length && largest.length > 0) {
      largest.pop();
      return largestBytes.pop() ?? 0;
    }
    if (topDirs.length > 0) {
      topDirs.pop();
      return topDirBytes.pop() ?? 0;
    }
    return 0;
  };

  let candidate = buildCandidate();
  let estimatedBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
  while (estimatedBytes > maxBytes && topDirs.length + largest.length + apks.length > 0) {
    estimatedBytes -= popOne();
  }

  candidate = buildCandidate();
  while (
    Buffer.byteLength(JSON.stringify(candidate), "utf8") > maxBytes &&
    topDirs.length + largest.length + apks.length > 0
  ) {
    popOne();
    candidate = buildCandidate();
  }

  return candidate;
}

function extractDiskstatsSummary(
  settled: PromiseSettledResult<ShellExecResult>,
): StorageDiskstatsSummary | null {
  if (settled.status !== "fulfilled") {
    return null;
  }
  const res = settled.value;
  if (res.truncated) {
    return null;
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    return null;
  }
  return parseDiskstatsSummary(res.stdout);
}

export function parseStatFilesOutput(
  stdout: string,
  targetPath: string,
  options: {
    readonly minSizeBytes: number;
    readonly limit: number;
    readonly excludeTrash?: boolean;
    readonly extensionLower?: string;
    readonly excludePrefixes?: readonly string[];
  },
): readonly StorageFileEntry[] {
  const canonicalTarget = normalizeStoragePath(targetPath);
  const prefix = `${canonicalTarget}/`;
  const excludeTrash = options.excludeTrash ?? !isStorageTrashPath(canonicalTarget);
  const excludePrefixes = options.excludePrefixes ?? [];
  const byPath = new Map<string, StorageFileEntry>();

  for (const rawLine of stdout.replaceAll("\r\n", "\n").split("\n")) {
    const match = STAT_SIZE_PATH_RE.exec(rawLine);
    if (match?.[1] === undefined || match[2] === undefined) {
      continue;
    }
    const sizeBytes = Number.parseInt(match[1], 10);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < options.minSizeBytes) {
      continue;
    }
    const entryPath = normalizeShellOutputPath(match[2]);
    if (entryPath === null || !entryPath.startsWith(prefix)) {
      continue;
    }
    if (excludeTrash && isStorageTrashPath(entryPath)) {
      continue;
    }
    if (excludePrefixes.some((excluded) => isPathEqualOrUnder(entryPath, excluded))) {
      continue;
    }
    if (
      options.extensionLower !== undefined &&
      !entryPath.toLowerCase().endsWith(options.extensionLower)
    ) {
      continue;
    }
    byPath.set(entryPath, {
      path: entryPath,
      sizeBytes,
      sizeMb: bytesToMb(sizeBytes),
    });
  }

  return [...byPath.values()]
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
    .slice(0, options.limit);
}

export function parseListStorageOutput(
  stdout: string,
  targetPath: string,
  limit: number,
): { readonly entries: readonly StorageListEntry[]; readonly truncated: boolean } {
  const canonicalTarget = normalizeStoragePath(targetPath);
  const prefix = `${canonicalTarget}/`;
  const byPath = new Map<string, StorageListEntry>();

  for (const rawLine of stdout.replaceAll("\r\n", "\n").split("\n")) {
    const match = STAT_LIST_LINE_RE.exec(rawLine);
    if (
      match?.[1] === undefined ||
      match[2] === undefined ||
      match[3] === undefined ||
      match[4] === undefined
    ) {
      continue;
    }

    const kindRaw = match[1].trim().toLowerCase();
    let kind: StorageEntryKind | null = null;
    if (kindRaw === "directory") {
      kind = "dir";
    } else if (kindRaw === "regular file" || kindRaw === "regular empty file") {
      kind = "file";
    }
    if (kind === null) {
      continue;
    }

    const sizeBytes = Number.parseInt(match[2], 10);
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      continue;
    }

    const mtimeRaw = match[3].trim();
    const parsedMtime = /^\d+$/.test(mtimeRaw) ? Number.parseInt(mtimeRaw, 10) : NaN;
    const modifiedEpochSec = Number.isSafeInteger(parsedMtime) ? parsedMtime : null;

    const entryPath = normalizeShellOutputPath(match[4]);
    if (entryPath === null || !entryPath.startsWith(prefix)) {
      continue;
    }
    const name = entryPath.slice(prefix.length);
    if (name.length === 0 || name.includes("/")) {
      continue;
    }

    byPath.set(entryPath, {
      name,
      path: entryPath,
      kind,
      sizeBytes,
      modifiedEpochSec,
    });
  }

  const sorted = [...byPath.values()].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === "dir" ? -1 : 1;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    entries: sorted.slice(0, limit),
    truncated: sorted.length > limit,
  };
}

function getStorageSimpleCommandFailureDetail(res: ShellExecResult): string | null {
  if (res.truncated) {
    return "command output exceeded the safe buffer limit.";
  }
  if (res.exitCode !== null && res.exitCode !== 0) {
    const detail = firstLine(res.stderr) || firstLine(res.stdout);
    return detail.length > 0 ? `exit code ${res.exitCode}: ${detail}` : `exit code ${res.exitCode}`;
  }
  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    return firstLine(trimmedStderr);
  }
  const trimmedStdout = res.stdout.trim();
  if (trimmedStdout.length > 0) {
    return firstLine(trimmedStdout);
  }
  return null;
}

async function ensureStorageDirectoryCreated(
  transport: AdbTransport,
  serial: string,
  dirPath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<void> {
  const mkdirRes = await transport.shell(
    serial,
    buildShellCommand(["mkdir", "-p", dirPath]),
    shellOpts,
  );
  const mkdirFailure = getStorageSimpleCommandFailureDetail(mkdirRes);
  if (mkdirFailure !== null) {
    throw new PalmoError({
      code: "STORAGE_STEP_FAILED",
      message: `Failed to create directory "${dirPath}": ${mkdirFailure}`,
      retryable: false,
    });
  }
  const verifiedKind = await probeStoragePath(transport, serial, dirPath, shellOpts);
  if (verifiedKind !== "dir") {
    throw new PalmoError({
      code: "STORAGE_STEP_FAILED",
      message: `Directory "${dirPath}" could not be confirmed after mkdir (observed=${verifiedKind}).`,
      retryable: false,
    });
  }
}

async function confirmNoEffectForMoveOutcome(
  transport: AdbTransport,
  serial: string,
  sourcePath: string,
  destPath: string,
  expectedSourceKind: StorageEntryKind,
  outcomeKind: "symlink" | "missing_src" | "exists_dst" | "failed",
  shellOpts: ShellExecOptions | undefined,
): Promise<boolean> {
  try {
    if (outcomeKind === "exists_dst") {
      // Pre-mv guard [ -e dst ] aborted before mv ran; verify source is still intact.
      const sourceKind = await probeStoragePath(transport, serial, sourcePath, shellOpts);
      return sourceKind === expectedSourceKind;
    }
    if (outcomeKind === "missing_src") {
      // Pre-mv guard [ ! -e src ] aborted before mv ran; verify destination is absent.
      const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
      return destKind === "missing";
    }
    if (outcomeKind === "symlink") {
      // Pre-mv guard [ -L ... ] aborted before mv ran; verify destination did not become a regular copy.
      const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
      return destKind === "missing" || destKind === "symlink";
    }
    // Actual mv failure or unconfirmed result: require BOTH intact source AND absent destination.
    const sourceKind = await probeStoragePath(transport, serial, sourcePath, shellOpts);
    const destKind = await probeStoragePath(transport, serial, destPath, shellOpts);
    return sourceKind === expectedSourceKind && destKind === "missing";
  } catch {
    return false;
  }
}

export async function analyzeStorage(
  transport: AdbTransport,
  opts: AnalyzeStorageOptions = {},
): Promise<StorageAnalyzeResult> {
  const targetPath = normalizeStoragePath(opts.path ?? STORAGE_ROOT);
  const limit = validatePositiveLimit(opts.limit, DEFAULT_ANALYZE_LIMIT);
  const minSizeMb = validateMinSizeMb(opts.minSizeMb);
  const minSizeBytes = Math.floor(minSizeMb * BYTES_PER_MIB);
  if (!Number.isSafeInteger(minSizeBytes) || minSizeBytes < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "minSizeMb produces an out-of-range byte threshold.",
      retryable: false,
    });
  }
  const includeAndroid = opts.includeAndroid ?? false;
  const analyzeTimeoutMs = opts.timeoutMs ?? DEFAULT_STORAGE_ANALYZE_TIMEOUT_MS;
  const diskstatsTimeoutMs = opts.timeoutMs ?? DEFAULT_DISKSTATS_TIMEOUT_MS;
  const concurrentShellOpts = buildConcurrentShellOptions(analyzeTimeoutMs);
  const diskstatsShellOpts = buildConcurrentShellOptions(diskstatsTimeoutMs);

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const [targetProbeSettled, downloadProbeSettled, trashProbeSettled] = await Promise.allSettled([
      probeStoragePath(transport, device.serial, targetPath, concurrentShellOpts),
      targetPath === STORAGE_DOWNLOAD_ROOT
        ? Promise.resolve<StorageProbeKind | null>(null)
        : probeStoragePath(transport, device.serial, STORAGE_DOWNLOAD_ROOT, concurrentShellOpts),
      targetPath === STORAGE_TRASH_ROOT
        ? Promise.resolve<StorageProbeKind | null>(null)
        : probeStoragePath(transport, device.serial, STORAGE_TRASH_ROOT, concurrentShellOpts),
    ]);

    if (targetProbeSettled.status === "rejected") {
      throw targetProbeSettled.reason;
    }
    const targetKind = targetProbeSettled.value;
    if (targetKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to analyze symlink path "${targetPath}".`,
        retryable: false,
      });
    }
    if (targetKind === "missing") {
      throw new PalmoError({
        code: "STORAGE_NOT_FOUND",
        message: `Storage path "${targetPath}" does not exist.`,
        retryable: false,
      });
    }
    if (targetKind !== "dir") {
      throw new PalmoError({
        code: "STORAGE_NOT_DIRECTORY",
        message: `Storage path "${targetPath}" is not a directory.`,
        retryable: false,
      });
    }

    if (downloadProbeSettled.status === "rejected") {
      throw downloadProbeSettled.reason;
    }
    const downloadKind =
      targetPath === STORAGE_DOWNLOAD_ROOT ? targetKind : downloadProbeSettled.value;

    if (trashProbeSettled.status === "rejected") {
      throw trashProbeSettled.reason;
    }
    const trashKind =
      targetPath === STORAGE_TRASH_ROOT ? targetKind : trashProbeSettled.value;

    const skipAndroidDirInDu = targetPath === STORAGE_ROOT && !includeAndroid;
    const useMediaStoreForLargestFiles =
      targetPath === STORAGE_ROOT || targetPath === STORAGE_ANDROID_MEDIA_ROOT;

    const duArgs: string[] = [
      "find",
      "-H",
      targetPath,
      "-mindepth",
      "1",
      "-maxdepth",
      "1",
      "-type",
      "d",
    ];
    if (skipAndroidDirInDu) {
      duArgs.push("!", "-name", "Android");
    }
    duArgs.push("-exec", "du", "-k", "-s", "--", "{}", "+");
    const duCmd = buildShellCommand(duArgs);

    const mediaStoreRowCap = computeMediaStoreRowCap(limit);
    const mediaStoreLargestCmd = useMediaStoreForLargestFiles
      ? buildMediaStoreLargestFilesCommand(targetPath, minSizeBytes, mediaStoreRowCap)
      : null;

    const directFindCmd = useMediaStoreForLargestFiles
      ? null
      : buildFindLargestFilesCommand(targetPath, minSizeBytes);

    const apkCmd =
      downloadKind === "dir"
        ? buildShellCommand([
            "find",
            STORAGE_DOWNLOAD_ROOT,
            "-type",
            "f",
            "-iname",
            "*.apk",
            "-exec",
            "stat",
            "-c",
            "%s %n",
            "{}",
            "+",
          ])
        : null;

    const trashDuCmd =
      trashKind === "dir"
        ? buildShellCommand(["du", "-k", "-s", STORAGE_TRASH_ROOT])
        : null;

    const [
      duSettled,
      largestPrimarySettled,
      androidMediaSumSettled,
      diskstatsSettled,
      apkSettled,
      trashDuSettled,
    ] = await Promise.allSettled([
      callShellSafely(transport, device.serial, duCmd, concurrentShellOpts),
      mediaStoreLargestCmd !== null
        ? callShellSafely(transport, device.serial, mediaStoreLargestCmd, concurrentShellOpts)
        : directFindCmd !== null
          ? callShellSafely(transport, device.serial, directFindCmd, concurrentShellOpts)
          : Promise.resolve<ShellExecResult | null>(null),
      skipAndroidDirInDu
        ? callShellSafely(
            transport,
            device.serial,
            MEDIASTORE_ANDROID_MEDIA_SUM_CMD,
            concurrentShellOpts,
          )
        : Promise.resolve<ShellExecResult | null>(null),
      callShellSafely(transport, device.serial, DUMPSYS_DISKSTATS_CMD, diskstatsShellOpts),
      apkCmd !== null
        ? callShellSafely(transport, device.serial, apkCmd, concurrentShellOpts)
        : Promise.resolve<ShellExecResult | null>(null),
      trashDuCmd !== null
        ? callShellSafely(transport, device.serial, trashDuCmd, concurrentShellOpts)
        : Promise.resolve<ShellExecResult | null>(null),
    ]);

    if (duSettled.status === "rejected") {
      throw duSettled.reason;
    }
    assertReadOnlyScanResult(duSettled.value, `du "${targetPath}"`);

    const excludedPathSet = new Set<string>();
    let androidMediaSummary: MediaStoreSummary | null = null;
    if (skipAndroidDirInDu) {
      excludedPathSet.add(STORAGE_ANDROID_DATA_ROOT);
      excludedPathSet.add(STORAGE_ANDROID_OBB_ROOT);
      androidMediaSummary = extractMediaStoreSummary(androidMediaSumSettled);
      if (androidMediaSummary === null) {
        excludedPathSet.add(STORAGE_ANDROID_MEDIA_ROOT);
      }
    }

    const excludedPaths = [...excludedPathSet].sort((a, b) => a.localeCompare(b));

    let topDirectories: readonly StorageDirectoryEntry[];
    if (
      skipAndroidDirInDu &&
      androidMediaSummary !== null &&
      androidMediaSummary.sizeBytes > 0 &&
      androidMediaSummary.fileCount > 0
    ) {
      const mergedByPath = new Map<string, StorageDirectoryEntry>();
      for (const entry of parseDuDirectoriesOutput(
        duSettled.value.stdout,
        targetPath,
        Number.MAX_SAFE_INTEGER,
      )) {
        mergedByPath.set(entry.path, entry);
      }
      mergedByPath.set(STORAGE_ANDROID_MEDIA_ROOT, {
        path: STORAGE_ANDROID_MEDIA_ROOT,
        sizeBytes: androidMediaSummary.sizeBytes,
        sizeMb: bytesToMb(androidMediaSummary.sizeBytes),
      });
      topDirectories = [...mergedByPath.values()]
        .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
        .slice(0, limit);
    } else {
      topDirectories = parseDuDirectoriesOutput(duSettled.value.stdout, targetPath, limit);
    }

    let largestFiles: readonly StorageFileEntry[];
    if (useMediaStoreForLargestFiles) {
      const mediaStoreFiles = extractMediaStoreLargestFiles(largestPrimarySettled, targetPath, {
        minSizeBytes,
        limit,
        cap: mediaStoreRowCap,
        excludePrefixes: excludedPaths,
      });
      if (mediaStoreFiles !== null) {
        largestFiles = mediaStoreFiles;
      } else {
        const prunePaths = skipAndroidDirInDu
          ? androidMediaSummary === null
            ? [STORAGE_ANDROID_ROOT]
            : [STORAGE_ANDROID_DATA_ROOT, STORAGE_ANDROID_OBB_ROOT]
          : [];
        const fallbackFindCmd = buildFindLargestFilesCommand(targetPath, minSizeBytes, prunePaths);
        const fallbackFindRes = await callShellSafely(
          transport,
          device.serial,
          fallbackFindCmd,
          concurrentShellOpts,
        );
        assertReadOnlyScanResult(fallbackFindRes, `find "${targetPath}"`);
        largestFiles = parseStatFilesOutput(fallbackFindRes.stdout, targetPath, {
          minSizeBytes,
          limit,
          excludePrefixes: excludedPaths,
        });
      }
    } else {
      if (largestPrimarySettled.status === "rejected") {
        throw largestPrimarySettled.reason;
      }
      if (largestPrimarySettled.value === null) {
        largestFiles = [];
      } else {
        assertReadOnlyScanResult(largestPrimarySettled.value, `find "${targetPath}"`);
        largestFiles = parseStatFilesOutput(largestPrimarySettled.value.stdout, targetPath, {
          minSizeBytes,
          limit,
        });
      }
    }

    let staleApks: readonly StorageFileEntry[] = [];
    if (apkCmd !== null) {
      if (apkSettled.status === "rejected") {
        throw apkSettled.reason;
      }
      if (apkSettled.value !== null) {
        assertReadOnlyScanResult(apkSettled.value, `find APKs in "${STORAGE_DOWNLOAD_ROOT}"`);
        staleApks = parseStatFilesOutput(apkSettled.value.stdout, STORAGE_DOWNLOAD_ROOT, {
          minSizeBytes: 0,
          limit,
          excludeTrash: true,
          extensionLower: ".apk",
        });
      }
    }

    let trashSizeBytes = 0;
    if (trashDuCmd !== null) {
      if (trashDuSettled.status === "rejected") {
        throw trashDuSettled.reason;
      }
      if (trashDuSettled.value !== null) {
        assertReadOnlyScanResult(trashDuSettled.value, `du "${STORAGE_TRASH_ROOT}"`);
        trashSizeBytes = parseDuSummaryBytes(trashDuSettled.value.stdout);
      }
    }

    const storageSummary = extractDiskstatsSummary(diskstatsSettled);

    return {
      serial: device.serial,
      path: targetPath,
      limit,
      minSizeMb,
      excludedPaths,
      storageSummary,
      topDirectories,
      largestFiles,
      cleanupCandidates: {
        staleApks,
        trashPath: STORAGE_TRASH_ROOT,
        trashSizeBytes,
        trashSizeMb: bytesToMb(trashSizeBytes),
      },
    };
  });
}

export async function listStorage(
  transport: AdbTransport,
  opts: ListStorageOptions = {},
): Promise<StorageListResult> {
  const targetPath = normalizeStoragePath(opts.path ?? STORAGE_ROOT);
  const limit = validatePositiveLimit(opts.limit, DEFAULT_LIST_LIMIT);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const targetKind = await probeStoragePath(transport, device.serial, targetPath, shellOpts);
    if (targetKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to list symlink path "${targetPath}".`,
        retryable: false,
      });
    }
    if (targetKind === "missing") {
      throw new PalmoError({
        code: "STORAGE_NOT_FOUND",
        message: `Storage path "${targetPath}" does not exist.`,
        retryable: false,
      });
    }
    if (targetKind !== "dir") {
      throw new PalmoError({
        code: "STORAGE_NOT_DIRECTORY",
        message: `Storage path "${targetPath}" is not a directory.`,
        retryable: false,
      });
    }

    const listCmd = buildShellCommand([
      "find",
      "-H",
      targetPath,
      "-mindepth",
      "1",
      "-maxdepth",
      "1",
      "-exec",
      "stat",
      "-c",
      "%F|%s|%Y|%n",
      "{}",
      "+",
    ]);
    const listRes = await transport.shell(device.serial, listCmd, shellOpts);
    assertReadOnlyScanResult(listRes, `list "${targetPath}"`);

    const parsed = parseListStorageOutput(listRes.stdout, targetPath, limit);
    return {
      serial: device.serial,
      path: targetPath,
      limit,
      count: parsed.entries.length,
      truncated: parsed.truncated,
      entries: parsed.entries,
    };
  });
}

export async function trashStorage(
  transport: AdbTransport,
  historyStore: HistoryStore,
  opts: TrashStorageOptions,
): Promise<TrashStorageResult> {
  const dryRun = opts.dryRun ?? true;
  const guardMode = validateGuardMode(opts.guardMode, opts.env);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  if (opts.paths.length === 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "At least one /sdcard path is required for storage trash.",
      retryable: false,
    });
  }
  if (opts.paths.length > MAX_STORAGE_TRASH_PATHS) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `At most ${MAX_STORAGE_TRASH_PATHS} paths can be quarantined in a single operation.`,
      retryable: false,
    });
  }

  const normalizedTargets: string[] = [];
  const seenLower = new Set<string>();
  const skipped: SkippedStorageItem[] = [];

  for (const rawPath of opts.paths) {
    const canonical = assertStorageMutationAllowed(rawPath, guardMode, opts.env);
    const lower = canonical.toLowerCase();
    if (seenLower.has(lower)) {
      skipped.push({
        path: canonical,
        reason: "DUPLICATE_TARGET",
        message: `Duplicate target path "${canonical}" was skipped.`,
      });
      continue;
    }
    for (const existing of normalizedTargets) {
      if (pathsOverlapCaseInsensitive(existing, canonical)) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Overlapping storage paths "${existing}" and "${canonical}" cannot be trashed together.`,
          retryable: false,
        });
      }
    }
    seenLower.add(lower);
    normalizedTargets.push(canonical);
  }

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const trashRootKind = await probeStoragePath(
      transport,
      device.serial,
      STORAGE_TRASH_ROOT,
      shellOpts,
    );
    if (trashRootKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Quarantine root "${STORAGE_TRASH_ROOT}" is a symlink; refusing to proceed.`,
        retryable: false,
      });
    }
    if (trashRootKind !== "dir" && trashRootKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_OPERATION_FAILED",
        message: `Quarantine root "${STORAGE_TRASH_ROOT}" exists and is not a directory.`,
        retryable: false,
      });
    }

    const historyId = dryRun ? null : generateHistoryId("storage_trash");
    const batchLabel = historyId ?? "preview";
    const planned: PlannedTrashItem[] = [];

    for (const target of normalizedTargets) {
      const kind = await probeStoragePath(transport, device.serial, target, shellOpts);
      if (kind === "symlink") {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Refusing to quarantine symlink path "${target}".`,
          retryable: false,
        });
      }
      if (kind === "missing") {
        skipped.push({
          path: target,
          reason: "NOT_FOUND",
          message: `Storage path "${target}" does not exist.`,
        });
        continue;
      }
      if (kind !== "file" && kind !== "dir") {
        skipped.push({
          path: target,
          reason: "UNSUPPORTED_TYPE",
          message: `Storage path "${target}" is not a regular file or directory.`,
        });
        continue;
      }

      const index = planned.length;
      const trashPath = `${STORAGE_TRASH_ROOT}/${batchLabel}/${index}_${sanitizeTrashBasename(target)}`;
      planned.push({
        originalPath: target,
        trashPath,
        kind,
      });
    }

    if (dryRun || planned.length === 0 || historyId === null) {
      return {
        serial: device.serial,
        dryRun,
        guardMode,
        trashRoot: STORAGE_TRASH_ROOT,
        historyId: null,
        planned,
        moved: [],
        skipped,
      };
    }

    const trashBatchDir = `${STORAGE_TRASH_ROOT}/${historyId}`;
    const batchDirKind = await probeStoragePath(transport, device.serial, trashBatchDir, shellOpts);
    if (batchDirKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_TARGET_EXISTS",
        message: `Quarantine batch directory "${trashBatchDir}" already exists.`,
        retryable: false,
      });
    }

    await ensureStorageDirectoryCreated(transport, device.serial, trashBatchDir, shellOpts);

    const createdAt = new Date().toISOString();
    const moved: MovedTrashItem[] = [];
    const recordedEntries: StorageTrashHistoryEntry[] = [];
    let persistedRecord: HistoryRecord | null = null;
    let inFlightEntry: StorageTrashHistoryEntry | null = null;
    let inFlightProvenNoEffect = false;

    try {
      for (const item of planned) {
        // Belt-and-suspenders guard right before every move.
        assertStorageMutationAllowed(item.originalPath, guardMode, opts.env);

        const sourceKind = await probeStoragePath(
          transport,
          device.serial,
          item.originalPath,
          shellOpts,
        );
        if (sourceKind === "symlink") {
          throw new PalmoError({
            code: "POLICY_BLOCKED",
            message: `Refusing to quarantine symlink path "${item.originalPath}".`,
            retryable: false,
          });
        }
        if (sourceKind !== "file" && sourceKind !== "dir") {
          throw new PalmoError({
            code: "STORAGE_NOT_FOUND",
            message: `Source path "${item.originalPath}" is no longer a regular file or directory.`,
            retryable: false,
          });
        }

        const destKind = await probeStoragePath(
          transport,
          device.serial,
          item.trashPath,
          shellOpts,
        );
        if (destKind !== "missing") {
          throw new PalmoError({
            code: "STORAGE_TARGET_EXISTS",
            message: `Quarantine destination "${item.trashPath}" already exists; refusing to overwrite.`,
            retryable: false,
          });
        }

        const confirmedEntry: StorageTrashHistoryEntry = {
          type: "storage_trash",
          originalPath: item.originalPath,
          trashPath: item.trashPath,
        };
        const uncertainInFlightEntry: StorageTrashHistoryEntry = {
          ...confirmedEntry,
          uncertain: true,
        };

        // Persist incrementally BEFORE moving with uncertain=true so disk always reflects
        // confirmed entries plus the step about to execute (never unstarted items).
        const nextEntries = [...recordedEntries, uncertainInFlightEntry];
        if (persistedRecord === null) {
          persistedRecord = await historyStore.save({
            id: historyId,
            createdAt,
            serial: device.serial,
            source: "storage:trash",
            entries: nextEntries,
          });
        } else {
          persistedRecord = await historyStore.update({
            ...persistedRecord,
            entries: nextEntries,
          });
        }

        inFlightEntry = uncertainInFlightEntry;
        inFlightProvenNoEffect = false;
        const moveCmd = buildAtomicStorageMoveCommand(item.originalPath, item.trashPath);
        const moveRes = await transport.shell(device.serial, moveCmd, shellOpts);
        const moveOutcome = parseAtomicStorageMoveOutcome(moveRes);
        if (!moveOutcome.ok) {
          inFlightProvenNoEffect = await confirmNoEffectForMoveOutcome(
            transport,
            device.serial,
            item.originalPath,
            item.trashPath,
            sourceKind,
            moveOutcome.kind,
            shellOpts,
          );
          if (moveOutcome.kind === "exists_dst") {
            throw new PalmoError({
              code: "STORAGE_TARGET_EXISTS",
              message: `Quarantine destination "${item.trashPath}" already exists; refusing to overwrite.`,
              retryable: false,
            });
          }
          if (moveOutcome.kind === "symlink") {
            throw new PalmoError({
              code: "POLICY_BLOCKED",
              message: `Refusing to quarantine symlink path "${item.originalPath}".`,
              retryable: false,
            });
          }
          if (moveOutcome.kind === "missing_src") {
            throw new PalmoError({
              code: "STORAGE_NOT_FOUND",
              message: `Source path "${item.originalPath}" no longer exists.`,
              retryable: false,
            });
          }
          throw new PalmoError({
            code: "STORAGE_STEP_FAILED",
            message: `Failed to quarantine "${item.originalPath}": ${moveOutcome.detail}`,
            retryable: false,
          });
        }

        // Confirm post-conditions before clearing uncertain flag (guards exitCode=null
        // and Toybox mv -n silent no-op on destination collision race).
        const postSourceKind = await probeStoragePath(
          transport,
          device.serial,
          item.originalPath,
          shellOpts,
        );
        const postDestKind = await probeStoragePath(
          transport,
          device.serial,
          item.trashPath,
          shellOpts,
        );
        if (postSourceKind !== "missing" || postDestKind !== sourceKind) {
          inFlightProvenNoEffect = postSourceKind === sourceKind && postDestKind === "missing";
          throw new PalmoError({
            code: "STORAGE_STEP_FAILED",
            message: `Quarantine post-move verification failed for "${item.originalPath}" (source=${postSourceKind}, dest=${postDestKind}, expected=${sourceKind}).`,
            retryable: false,
          });
        }

        inFlightEntry = null;
        recordedEntries.push(confirmedEntry);
        moved.push({
          ...item,
          command: moveCmd,
        });
      }

      if (persistedRecord !== null) {
        persistedRecord = await historyStore.update({
          ...persistedRecord,
          entries: recordedEntries,
        });
      }
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "STORAGE_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      if (persistedRecord === null) {
        await transport
          .shell(device.serial, buildShellCommand(["rmdir", trashBatchDir]), shellOpts)
          .catch(() => undefined);
        throw baseError;
      }

      const uncertainEntry =
        inFlightEntry !== null && !inFlightProvenNoEffect ? inFlightEntry : null;
      const entriesToKeep =
        uncertainEntry !== null ? [...recordedEntries, uncertainEntry] : recordedEntries;

      if (entriesToKeep.length === 0) {
        await transport
          .shell(device.serial, buildShellCommand(["rmdir", trashBatchDir]), shellOpts)
          .catch(() => undefined);
        try {
          await historyStore.remove(persistedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No items were confirmed quarantined, and removing pre-move history "${persistedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      const progressNote =
        uncertainEntry !== null
          ? `Confirmed ${recordedEntries.length} item(s) and preserved 1 uncertain in-flight move before failure`
          : `Quarantined ${recordedEntries.length} item(s) before failure`;

      if (entriesToKeep.length < persistedRecord.entries.length) {
        try {
          await historyStore.update({
            ...persistedRecord,
            entries: entriesToKeep,
          });
        } catch (reconcileError) {
          const reconcileDetail =
            reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} ${progressNote}; reconciling history "${persistedRecord.id}" failed (${reconcileDetail}), but pre-mutation history "${persistedRecord.id}" remains intact (run "palmo undo ${persistedRecord.id}" to revert).`,
            retryable: baseError.retryable,
          });
        }
      }

      throw new PalmoError({
        code: baseError.code,
        message: `${baseError.message} ${progressNote}; preserved history "${persistedRecord.id}" (run "palmo undo ${persistedRecord.id}" to revert).`,
        retryable: baseError.retryable,
      });
    }

    return {
      serial: device.serial,
      dryRun: false,
      guardMode,
      trashRoot: STORAGE_TRASH_ROOT,
      historyId: persistedRecord?.id ?? null,
      planned,
      moved,
      skipped,
    };
  });
}

export async function moveStorage(
  transport: AdbTransport,
  historyStore: HistoryStore,
  opts: MoveStorageOptions,
): Promise<MoveStorageResult> {
  const dryRun = opts.dryRun ?? true;
  const guardMode = validateGuardMode(opts.guardMode, opts.env);
  const shellOpts = buildShellOptions(opts.timeoutMs);

  const from = assertStorageMutationAllowed(opts.from, guardMode, opts.env);
  const to = assertStorageMutationAllowed(opts.to, guardMode, opts.env);

  const fromLower = from.toLowerCase();
  const toLower = to.toLowerCase();
  if (fromLower === toLower) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Source and destination paths cannot be the same: "${from}".`,
      retryable: false,
    });
  }
  if (toLower.startsWith(`${fromLower}/`) || fromLower.startsWith(`${toLower}/`)) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Cannot move "${from}" into an overlapping ancestor or descendant path "${to}".`,
      retryable: false,
    });
  }

  const device = await resolveDevice(transport, opts.serial, opts.env);

  return transport.enqueue(device.serial, async () => {
    const fromKind = await probeStoragePath(transport, device.serial, from, shellOpts);
    if (fromKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to move symlink path "${from}".`,
        retryable: false,
      });
    }
    if (fromKind === "missing") {
      throw new PalmoError({
        code: "STORAGE_NOT_FOUND",
        message: `Source storage path "${from}" does not exist.`,
        retryable: false,
      });
    }
    if (fromKind !== "file" && fromKind !== "dir") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Refusing to move unsupported storage entry "${from}".`,
        retryable: false,
      });
    }

    const toKind = await probeStoragePath(transport, device.serial, to, shellOpts);
    if (toKind === "symlink") {
      throw new PalmoError({
        code: "POLICY_BLOCKED",
        message: `Destination path "${to}" (or an ancestor) is a symlink; refusing to move.`,
        retryable: false,
      });
    }
    if (toKind !== "missing") {
      throw new PalmoError({
        code: "STORAGE_TARGET_EXISTS",
        message: `Destination path "${to}" already exists; refusing to overwrite.`,
        retryable: false,
      });
    }

    const toParent = getParentStoragePath(to);
    let toParentKind: StorageProbeKind = "dir";
    if (toParent !== STORAGE_ROOT) {
      toParentKind = await probeStoragePath(transport, device.serial, toParent, shellOpts);
      if (toParentKind === "symlink") {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Destination parent "${toParent}" is a symlink; refusing to move.`,
          retryable: false,
        });
      }
      if (toParentKind !== "dir" && toParentKind !== "missing") {
        throw new PalmoError({
          code: "STORAGE_NOT_DIRECTORY",
          message: `Destination parent "${toParent}" exists and is not a directory.`,
          retryable: false,
        });
      }
    }

    if (dryRun) {
      return {
        serial: device.serial,
        dryRun: true,
        guardMode,
        from,
        to,
        kind: fromKind,
        historyId: null,
        moved: false,
        command: null,
      };
    }

    if (toParent !== STORAGE_ROOT && toParentKind === "missing") {
      await ensureStorageDirectoryCreated(transport, device.serial, toParent, shellOpts);
    }

    const historyId = generateHistoryId("storage_move");
    const createdAt = new Date().toISOString();
    const confirmedEntry: StorageMoveHistoryEntry = {
      type: "storage_move",
      fromPath: from,
      toPath: to,
    };
    const uncertainInFlightEntry: StorageMoveHistoryEntry = {
      ...confirmedEntry,
      uncertain: true,
    };

    let persistedRecord = await historyStore.save({
      id: historyId,
      createdAt,
      serial: device.serial,
      source: "storage:move",
      entries: [uncertainInFlightEntry],
    });

    let provenNoEffect = false;
    const moveCmd = buildAtomicStorageMoveCommand(from, to);

    try {
      const moveRes = await transport.shell(device.serial, moveCmd, shellOpts);
      const moveOutcome = parseAtomicStorageMoveOutcome(moveRes);
      if (!moveOutcome.ok) {
        provenNoEffect = await confirmNoEffectForMoveOutcome(
          transport,
          device.serial,
          from,
          to,
          fromKind,
          moveOutcome.kind,
          shellOpts,
        );
        if (moveOutcome.kind === "exists_dst") {
          throw new PalmoError({
            code: "STORAGE_TARGET_EXISTS",
            message: `Destination path "${to}" already exists; refusing to overwrite.`,
            retryable: false,
          });
        }
        if (moveOutcome.kind === "symlink") {
          throw new PalmoError({
            code: "POLICY_BLOCKED",
            message: `Refusing to move symlink path "${from}" or "${to}".`,
            retryable: false,
          });
        }
        if (moveOutcome.kind === "missing_src") {
          throw new PalmoError({
            code: "STORAGE_NOT_FOUND",
            message: `Source storage path "${from}" does not exist.`,
            retryable: false,
          });
        }
        throw new PalmoError({
          code: "STORAGE_STEP_FAILED",
          message: `Failed to move "${from}" to "${to}": ${moveOutcome.detail}`,
          retryable: false,
        });
      }

      const postFromKind = await probeStoragePath(transport, device.serial, from, shellOpts);
      const postToKind = await probeStoragePath(transport, device.serial, to, shellOpts);
      if (postFromKind !== "missing" || postToKind !== fromKind) {
        provenNoEffect = postFromKind === fromKind && postToKind === "missing";
        throw new PalmoError({
          code: "STORAGE_STEP_FAILED",
          message: `Post-move verification failed for "${from}" -> "${to}" (source=${postFromKind}, dest=${postToKind}, expected=${fromKind}).`,
          retryable: false,
        });
      }

      persistedRecord = await historyStore.update({
        ...persistedRecord,
        entries: [confirmedEntry],
      });
    } catch (error) {
      const baseError =
        error instanceof PalmoError
          ? error
          : new PalmoError({
              code: "STORAGE_STEP_FAILED",
              message: error instanceof Error ? error.message : String(error),
              retryable: false,
            });

      if (provenNoEffect) {
        try {
          await historyStore.remove(persistedRecord.id);
        } catch (cleanupError) {
          const cleanupDetail =
            cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new PalmoError({
            code: baseError.code,
            message: `${baseError.message} No move was confirmed, and removing pre-move history "${persistedRecord.id}" failed: ${cleanupDetail}`,
            retryable: baseError.retryable,
          });
        }
        throw baseError;
      }

      throw new PalmoError({
        code: baseError.code,
        message: `${baseError.message} Move outcome is uncertain; preserved history "${persistedRecord.id}" (run "palmo undo ${persistedRecord.id}" if needed).`,
        retryable: baseError.retryable,
      });
    }

    return {
      serial: device.serial,
      dryRun: false,
      guardMode,
      from,
      to,
      kind: fromKind,
      historyId: persistedRecord.id,
      moved: true,
      command: moveCmd,
    };
  });
}
