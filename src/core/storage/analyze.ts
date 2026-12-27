import {
  buildShellCommand,
  normalizeStoragePath,
  STORAGE_ROOT,
  STORAGE_TRASH_ROOT,
  type StorageProbeKind,
} from "../adb/escape.js";
import { type AdbTransport, resolveDevice, type ShellExecResult } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import {
  resolveAndroidExclusions,
  resolveFindLargestFiles,
  resolveMediaStoreLargestFiles,
  resolveStaleApks,
  resolveTopDirectories,
  resolveTrashSizeBytes,
} from "./analyze-results.js";
import {
  buildFindLargestFilesCommand,
  buildMediaStoreLargestFilesCommand,
  computeMediaStoreRowCap,
  MEDIASTORE_ANDROID_MEDIA_SUM_CMD,
} from "./mediastore.js";
import { BYTES_PER_MIB, bytesToMb, extractDiskstatsSummary } from "./parsers.js";
import { validateMinSizeMb, validatePositiveLimit } from "./policy.js";
import {
  assertReadOnlyScanResult,
  buildConcurrentShellOptions,
  callShellSafely,
  probeStoragePath,
} from "./shell.js";
import {
  type AnalyzeStorageOptions,
  DEFAULT_ANALYZE_LIMIT,
  DEFAULT_STORAGE_ANALYZE_TIMEOUT_MS,
  STORAGE_ANDROID_MEDIA_ROOT,
  STORAGE_DOWNLOAD_ROOT,
  type StorageAnalyzeResult,
} from "./types.js";

const DEFAULT_DISKSTATS_TIMEOUT_MS = 10_000;
const DUMPSYS_DISKSTATS_CMD = buildShellCommand(["dumpsys", "diskstats"]);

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

    const { excludedPaths, androidMediaSummary } = resolveAndroidExclusions(
      skipAndroidDirInDu,
      androidMediaSumSettled,
    );

    const topDirectories = resolveTopDirectories(duSettled.value.stdout, targetPath, {
      limit,
      androidMediaSummary,
    });

    const largestFiles = useMediaStoreForLargestFiles
      ? await resolveMediaStoreLargestFiles(transport, device.serial, largestPrimarySettled, {
          targetPath,
          minSizeBytes,
          limit,
          cap: mediaStoreRowCap,
          excludedPaths,
          skipAndroidDirInDu,
          androidMediaSummary,
          shellOpts: concurrentShellOpts,
        })
      : resolveFindLargestFiles(largestPrimarySettled, targetPath, { minSizeBytes, limit });

    const staleApks = apkCmd !== null ? resolveStaleApks(apkSettled, limit) : [];
    const trashSizeBytes = trashDuCmd !== null ? resolveTrashSizeBytes(trashDuSettled) : 0;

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
