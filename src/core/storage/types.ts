import type { GuardMode } from "../guard/guard.js";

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
