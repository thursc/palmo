import type { GuardMode } from "../core/guard/guard.js";
import { HistoryStore } from "../core/history/history.js";
import {
  analyzeStorage,
  listStorage,
  moveStorage,
  trashStorage,
  type AnalyzeStorageOptions,
  type ListStorageOptions,
  type MoveStorageOptions,
  type MoveStorageResult,
  type StorageAnalyzeResult,
  type StorageListResult,
  type TrashStorageOptions,
  type TrashStorageResult,
} from "../core/storage/storage.js";
import type { CliResult, CommandContext } from "./types.js";

function formatStorageAnalyzeText(result: StorageAnalyzeResult): string {
  const lines: string[] = [
    `Storage:   ${result.path} on ${result.serial} (limit=${result.limit}, minSizeMb=${result.minSizeMb})`,
  ];

  if (result.excludedPaths.length > 0) {
    lines.push(`Excluded:  ${result.excludedPaths.join(", ")}`);
  }

  if (result.storageSummary !== null) {
    const summaryParts: string[] = [];
    const s = result.storageSummary;
    if (s.appSizeMb !== null) summaryParts.push(`apps=${s.appSizeMb} MB`);
    if (s.appDataSizeMb !== null) summaryParts.push(`appData=${s.appDataSizeMb} MB`);
    if (s.appCacheSizeMb !== null) summaryParts.push(`appCache=${s.appCacheSizeMb} MB`);
    if (s.photosSizeMb !== null) summaryParts.push(`photos=${s.photosSizeMb} MB`);
    if (s.videosSizeMb !== null) summaryParts.push(`videos=${s.videosSizeMb} MB`);
    if (s.audioSizeMb !== null) summaryParts.push(`audio=${s.audioSizeMb} MB`);
    if (s.downloadsSizeMb !== null) summaryParts.push(`downloads=${s.downloadsSizeMb} MB`);
    if (s.otherSizeMb !== null) summaryParts.push(`other=${s.otherSizeMb} MB`);
    if (summaryParts.length > 0) {
      lines.push(`Diskstats: ${summaryParts.join(", ")}`);
    }
  }

  lines.push(`Top dirs:  ${result.topDirectories.length}`);

  for (const dir of result.topDirectories) {
    lines.push(`  - ${dir.sizeMb} MB  ${dir.path}`);
  }

  lines.push(`Large files (>= ${result.minSizeMb} MB): ${result.largestFiles.length}`);
  for (const file of result.largestFiles) {
    lines.push(`  - ${file.sizeMb} MB  ${file.path}`);
  }

  lines.push(
    `Cleanup:   downloadApks=${result.cleanupCandidates.staleApks.length}, trash=${result.cleanupCandidates.trashSizeMb} MB (${result.cleanupCandidates.trashPath})`,
  );
  for (const apk of result.cleanupCandidates.staleApks) {
    lines.push(`  - [apk] ${apk.sizeMb} MB  ${apk.path}`);
  }

  lines.push("");
  return lines.join("\n");
}

function formatStorageListText(result: StorageListResult): string {
  const truncatedNote = result.truncated ? ", truncated" : "";
  const lines: string[] = [
    `Listing:   ${result.path} on ${result.serial} (count=${result.count}, limit=${result.limit}${truncatedNote})`,
  ];

  for (const entry of result.entries) {
    const mtime = entry.modifiedEpochSec !== null ? `  mtime=${entry.modifiedEpochSec}` : "";
    lines.push(`  [${entry.kind}] ${entry.name}  (${entry.sizeBytes} bytes${mtime})`);
  }

  lines.push("");
  return lines.join("\n");
}

function formatStorageTrashText(result: TrashStorageResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no files moved; pass --apply to quarantine)"
    : result.historyId !== null
      ? `QUARANTINED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to restore)`
      : "QUARANTINED (no files moved)";

  const lines: string[] = [
    `Trash:     ${modeLabel}`,
    `Device:    ${result.serial} (guardMode=${result.guardMode})`,
    `Summary:   planned=${result.planned.length}, moved=${result.moved.length}, skipped=${result.skipped.length}`,
  ];

  if (result.dryRun && result.planned.length > 0) {
    lines.push("Planned:");
    for (const item of result.planned) {
      lines.push(`  - [${item.kind}] ${item.originalPath} -> ${item.trashPath}`);
    }
  }

  if (!result.dryRun && result.moved.length > 0) {
    lines.push("Moved:");
    for (const item of result.moved) {
      lines.push(`  - [${item.kind}] ${item.originalPath} -> ${item.trashPath}`);
    }
  }

  if (result.skipped.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skipped) {
      lines.push(`  - [${item.reason}] ${item.path}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatStorageMoveText(result: MoveStorageResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no files moved; pass --apply to move)"
    : result.historyId !== null
      ? `MOVED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to revert)`
      : "MOVED";

  return [
    `Move:      ${modeLabel}`,
    `Device:    ${result.serial} (guardMode=${result.guardMode})`,
    `Entry:     [${result.kind}] ${result.from} -> ${result.to}`,
    "",
  ].join("\n");
}

export async function handleStorage({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const subcommand = parsed.storageSubcommand;
  if (subcommand === "analyze") {
    const analyzeOpts: {
      serial?: string;
      path?: string;
      limit?: number;
      minSizeMb?: number;
      includeAndroid?: boolean;
      env?: NodeJS.ProcessEnv;
    } = {};
    if (parsed.deviceSerial !== undefined) {
      analyzeOpts.serial = parsed.deviceSerial;
    }
    if (parsed.storagePath !== undefined) {
      analyzeOpts.path = parsed.storagePath;
    }
    if (parsed.storageLimit !== undefined) {
      analyzeOpts.limit = parsed.storageLimit;
    }
    if (parsed.storageMinSizeMb !== undefined) {
      analyzeOpts.minSizeMb = parsed.storageMinSizeMb;
    }
    if (parsed.storageIncludeAndroid === true) {
      analyzeOpts.includeAndroid = true;
    }
    if (deps.env !== undefined) {
      analyzeOpts.env = deps.env;
    }
    const result = await analyzeStorage(transport, analyzeOpts as AnalyzeStorageOptions);
    return {
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatStorageAnalyzeText(result),
      stderr: "",
    };
  }

  if (subcommand === "list") {
    const listOpts: {
      serial?: string;
      path?: string;
      limit?: number;
      env?: NodeJS.ProcessEnv;
    } = {};
    if (parsed.deviceSerial !== undefined) {
      listOpts.serial = parsed.deviceSerial;
    }
    if (parsed.storagePath !== undefined) {
      listOpts.path = parsed.storagePath;
    }
    if (parsed.storageLimit !== undefined) {
      listOpts.limit = parsed.storageLimit;
    }
    if (deps.env !== undefined) {
      listOpts.env = deps.env;
    }
    const result = await listStorage(transport, listOpts as ListStorageOptions);
    return {
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatStorageListText(result),
      stderr: "",
    };
  }

  const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
  if (deps.dataDir !== undefined) {
    storeOptions.dataDir = deps.dataDir;
  }
  if (deps.env !== undefined) {
    storeOptions.env = deps.env;
  }
  const store = new HistoryStore(storeOptions);

  if (subcommand === "trash") {
    const trashOpts: {
      paths: readonly string[];
      serial?: string;
      dryRun: boolean;
      guardMode: GuardMode;
      env?: NodeJS.ProcessEnv;
    } = {
      paths: parsed.storagePaths ?? [],
      dryRun: parsed.storageApply !== true,
      guardMode: parsed.storageMode ?? "strict",
    };
    if (parsed.deviceSerial !== undefined) {
      trashOpts.serial = parsed.deviceSerial;
    }
    if (deps.env !== undefined) {
      trashOpts.env = deps.env;
    }
    const result = await trashStorage(
      transport,
      store,
      trashOpts as TrashStorageOptions,
    );
    return {
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatStorageTrashText(result),
      stderr: "",
    };
  }

  const [fromPath, toPath] = parsed.storagePaths ?? [];
  const moveOpts: {
    from: string;
    to: string;
    serial?: string;
    dryRun: boolean;
    guardMode: GuardMode;
    env?: NodeJS.ProcessEnv;
  } = {
    from: fromPath ?? "",
    to: toPath ?? "",
    dryRun: parsed.storageApply !== true,
    guardMode: parsed.storageMode ?? "strict",
  };
  if (parsed.deviceSerial !== undefined) {
    moveOpts.serial = parsed.deviceSerial;
  }
  if (deps.env !== undefined) {
    moveOpts.env = deps.env;
  }
  const result = await moveStorage(
    transport,
    store,
    moveOpts as MoveStorageOptions,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatStorageMoveText(result),
    stderr: "",
  };
}
