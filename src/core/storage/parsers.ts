import {
  isStoragePathEqualOrUnder,
  isStorageTrashPath,
  normalizeStoragePath,
} from "../adb/escape.js";
import type { ShellExecResult } from "../adb/transport.js";
import { normalizeShellOutputPath } from "./shell.js";
import type {
  StorageDirectoryEntry,
  StorageDiskstatsSummary,
  StorageEntryKind,
  StorageFileEntry,
  StorageListEntry,
} from "./types.js";

export const BYTES_PER_MIB = 1024 * 1024;
const DU_LINE_RE = /^\s*(\d+)\s+(\/.+)$/;
const STAT_SIZE_PATH_RE = /^\s*(\d+)\s+(\/.+)$/;
const STAT_LIST_LINE_RE = /^([^|]+)\|(\d+)\|([^|]*)\|(\/.+)$/;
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

export function bytesToMb(bytes: number): number {
  return Math.round((bytes / BYTES_PER_MIB) * 100) / 100;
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

export function extractDiskstatsSummary(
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
    if (excludePrefixes.some((excluded) => isStoragePathEqualOrUnder(entryPath, excluded))) {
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
