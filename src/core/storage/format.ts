import {
  type BoundedStorageAnalyzeResult,
  DEFAULT_MCP_STORAGE_ANALYZE_MAX_BYTES,
  type StorageAnalyzeResult,
} from "./types.js";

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
