import {
  buildShellCommand,
  isStoragePathEqualOrUnder,
  isStorageTrashPath,
  normalizeStoragePath,
} from "../adb/escape.js";
import type { ShellExecResult } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import { bytesToMb } from "./parsers.js";
import { normalizeShellOutputPath } from "./shell.js";
import { STORAGE_ANDROID_MEDIA_ROOT, type StorageFileEntry } from "./types.js";

const MEDIASTORE_PRIMARY_FILE_URI = "content://media/external_primary/file";
const MEDIASTORE_LARGEST_FILES_MIN_CAP = 500;
const MEDIASTORE_LARGEST_FILES_MAX_CAP = 2000;
const MEDIASTORE_CONTENT_OK_SENTINEL = "__PALMO_CONTENT_OK__";
const MEDIASTORE_CAPPED_SENTINEL = "__PALMO_MEDIASTORE_CAPPED__";
const MEDIASTORE_NO_RESULT_RE = /^[ \t]*No result found\.?[ \t]*$/i;
const MEDIASTORE_ROW_ANY_RE = /^Row:\s*\d+\s+_size=(\d+|NULL),\s*_data=(.*)$/;
const MEDIASTORE_ROW_SIZED_RE = /^Row:\s*\d+\s+_size=(\d+),\s*_data=(.+)$/;
const MEDIASTORE_SUMMARY_LINE_RE = /^\s*(\d+)\s+(\d+)\s*$/;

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

export const MEDIASTORE_ANDROID_MEDIA_SUM_CMD = [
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

export function computeMediaStoreRowCap(limit: number): number {
  return Math.min(
    MEDIASTORE_LARGEST_FILES_MAX_CAP,
    Math.max(MEDIASTORE_LARGEST_FILES_MIN_CAP, limit * 10),
  );
}

export function buildMediaStoreLargestFilesCommand(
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

export function buildFindLargestFilesCommand(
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
    if (excludePrefixes.some((excluded) => isStoragePathEqualOrUnder(entryPath, excluded))) {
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

export function extractMediaStoreSummary(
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

export function extractMediaStoreLargestFiles(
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
