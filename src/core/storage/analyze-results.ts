import { STORAGE_TRASH_ROOT } from "../adb/escape.js";
import type { AdbTransport, ShellExecOptions, ShellExecResult } from "../adb/transport.js";
import {
  buildFindLargestFilesCommand,
  extractMediaStoreLargestFiles,
  extractMediaStoreSummary,
  type MediaStoreSummary,
} from "./mediastore.js";
import {
  bytesToMb,
  parseDuDirectoriesOutput,
  parseDuSummaryBytes,
  parseStatFilesOutput,
} from "./parsers.js";
import { assertReadOnlyScanResult, callShellSafely } from "./shell.js";
import {
  STORAGE_ANDROID_DATA_ROOT,
  STORAGE_ANDROID_MEDIA_ROOT,
  STORAGE_ANDROID_OBB_ROOT,
  STORAGE_ANDROID_ROOT,
  STORAGE_DOWNLOAD_ROOT,
  type StorageDirectoryEntry,
  type StorageFileEntry,
} from "./types.js";

export function resolveAndroidExclusions(
  skipAndroidDirInDu: boolean,
  androidMediaSumSettled: PromiseSettledResult<ShellExecResult | null>,
): {
  readonly excludedPaths: readonly string[];
  readonly androidMediaSummary: MediaStoreSummary | null;
} {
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
  return { excludedPaths, androidMediaSummary };
}

/** `androidMediaSummary` is non-null only when the Android dir was skipped in `du`. */
export function resolveTopDirectories(
  duStdout: string,
  targetPath: string,
  options: {
    readonly limit: number;
    readonly androidMediaSummary: MediaStoreSummary | null;
  },
): readonly StorageDirectoryEntry[] {
  const { limit, androidMediaSummary } = options;
  if (
    androidMediaSummary === null ||
    androidMediaSummary.sizeBytes <= 0 ||
    androidMediaSummary.fileCount <= 0
  ) {
    return parseDuDirectoriesOutput(duStdout, targetPath, limit);
  }

  const mergedByPath = new Map<string, StorageDirectoryEntry>();
  for (const entry of parseDuDirectoriesOutput(duStdout, targetPath, Number.MAX_SAFE_INTEGER)) {
    mergedByPath.set(entry.path, entry);
  }
  mergedByPath.set(STORAGE_ANDROID_MEDIA_ROOT, {
    path: STORAGE_ANDROID_MEDIA_ROOT,
    sizeBytes: androidMediaSummary.sizeBytes,
    sizeMb: bytesToMb(androidMediaSummary.sizeBytes),
  });
  return [...mergedByPath.values()]
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path))
    .slice(0, limit);
}

function fallbackPrunePaths(
  skipAndroidDirInDu: boolean,
  androidMediaSummary: MediaStoreSummary | null,
): readonly string[] {
  if (!skipAndroidDirInDu) {
    return [];
  }
  if (androidMediaSummary === null) {
    return [STORAGE_ANDROID_ROOT];
  }
  return [STORAGE_ANDROID_DATA_ROOT, STORAGE_ANDROID_OBB_ROOT];
}

export async function resolveMediaStoreLargestFiles(
  transport: AdbTransport,
  serial: string,
  primarySettled: PromiseSettledResult<ShellExecResult | null>,
  options: {
    readonly targetPath: string;
    readonly minSizeBytes: number;
    readonly limit: number;
    readonly cap: number;
    readonly excludedPaths: readonly string[];
    readonly skipAndroidDirInDu: boolean;
    readonly androidMediaSummary: MediaStoreSummary | null;
    readonly shellOpts: ShellExecOptions;
  },
): Promise<readonly StorageFileEntry[]> {
  const { targetPath, minSizeBytes, limit, excludedPaths } = options;
  const mediaStoreFiles = extractMediaStoreLargestFiles(primarySettled, targetPath, {
    minSizeBytes,
    limit,
    cap: options.cap,
    excludePrefixes: excludedPaths,
  });
  if (mediaStoreFiles !== null) {
    return mediaStoreFiles;
  }

  const prunePaths = fallbackPrunePaths(options.skipAndroidDirInDu, options.androidMediaSummary);
  const fallbackFindCmd = buildFindLargestFilesCommand(targetPath, minSizeBytes, prunePaths);
  const fallbackFindRes = await callShellSafely(
    transport,
    serial,
    fallbackFindCmd,
    options.shellOpts,
  );
  assertReadOnlyScanResult(fallbackFindRes, `find "${targetPath}"`);
  return parseStatFilesOutput(fallbackFindRes.stdout, targetPath, {
    minSizeBytes,
    limit,
    excludePrefixes: excludedPaths,
  });
}

export function resolveFindLargestFiles(
  primarySettled: PromiseSettledResult<ShellExecResult | null>,
  targetPath: string,
  options: { readonly minSizeBytes: number; readonly limit: number },
): readonly StorageFileEntry[] {
  if (primarySettled.status === "rejected") {
    throw primarySettled.reason;
  }
  if (primarySettled.value === null) {
    return [];
  }
  assertReadOnlyScanResult(primarySettled.value, `find "${targetPath}"`);
  return parseStatFilesOutput(primarySettled.value.stdout, targetPath, options);
}

export function resolveStaleApks(
  apkSettled: PromiseSettledResult<ShellExecResult | null>,
  limit: number,
): readonly StorageFileEntry[] {
  if (apkSettled.status === "rejected") {
    throw apkSettled.reason;
  }
  if (apkSettled.value === null) {
    return [];
  }
  assertReadOnlyScanResult(apkSettled.value, `find APKs in "${STORAGE_DOWNLOAD_ROOT}"`);
  return parseStatFilesOutput(apkSettled.value.stdout, STORAGE_DOWNLOAD_ROOT, {
    minSizeBytes: 0,
    limit,
    excludeTrash: true,
    extensionLower: ".apk",
  });
}

export function resolveTrashSizeBytes(
  trashDuSettled: PromiseSettledResult<ShellExecResult | null>,
): number {
  if (trashDuSettled.status === "rejected") {
    throw trashDuSettled.reason;
  }
  if (trashDuSettled.value === null) {
    return 0;
  }
  assertReadOnlyScanResult(trashDuSettled.value, `du "${STORAGE_TRASH_ROOT}"`);
  return parseDuSummaryBytes(trashDuSettled.value.stdout);
}
