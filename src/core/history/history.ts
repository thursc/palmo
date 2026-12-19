import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import {
  buildShellCommand,
  validatePackageName,
  validateSettingKey,
  validateSettingNamespace,
  type SettingNamespace,
} from "../adb/escape.js";
import { resolveDevice, type AdbTransport } from "../adb/transport.js";
import { resolvePalmoDataDir } from "../paths.js";
import { PalmoError } from "../types.js";

export const HISTORY_ID_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_HISTORY_ID_LENGTH = 128;
const APPOP_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

export type AppopMode = "allow" | "ignore" | "deny" | "default" | "foreground";
export type StandbyBucket =
  | "active"
  | "working_set"
  | "frequent"
  | "rare"
  | "restricted"
  | "never"
  | "exempted";

export interface PackageDisableHistoryEntry {
  readonly type: "package_disable";
  readonly pkg: string;
  readonly previousState: "enabled" | "disabled";
}

export interface PackageUninstallSystemHistoryEntry {
  readonly type: "package_uninstall_system";
  readonly pkg: string;
  readonly systemCodePath: string;
}

export type SettingPutHistoryEntry =
  | {
      readonly type: "setting_put";
      readonly namespace: SettingNamespace;
      readonly key: string;
      readonly existed: true;
      readonly previousValue: string;
    }
  | {
      readonly type: "setting_put";
      readonly namespace: SettingNamespace;
      readonly key: string;
      readonly existed: false;
      readonly previousValue: null;
    };

export interface AppopSetHistoryEntry {
  readonly type: "appop_set";
  readonly pkg: string;
  readonly op: string;
  readonly previousMode: AppopMode;
}

export interface StandbyBucketHistoryEntry {
  readonly type: "standby_bucket";
  readonly pkg: string;
  readonly previousBucket: StandbyBucket;
}

export type HistoryEntry =
  | PackageDisableHistoryEntry
  | PackageUninstallSystemHistoryEntry
  | SettingPutHistoryEntry
  | AppopSetHistoryEntry
  | StandbyBucketHistoryEntry;

export interface HistoryRecord {
  readonly id: string;
  readonly createdAt: string;
  readonly serial: string;
  readonly source: string;
  readonly entries: readonly HistoryEntry[];
  readonly undoneAt?: string;
}

export interface HistoryStoreOptions {
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UndoStepResult {
  readonly index: number;
  readonly entry: HistoryEntry;
  readonly command: string | null;
  readonly status: "reverted" | "skipped";
}

export interface UndoResult {
  readonly id: string;
  readonly serial: string;
  readonly source: string;
  readonly undoneAt: string;
  readonly revertedCount: number;
  readonly skippedCount: number;
  readonly steps: readonly UndoStepResult[];
}

const IsoDatetimeSchema = z
  .string()
  .regex(ISO_DATETIME_RE, "Expected an ISO-8601 timestamp.")
  .refine((value) => !Number.isNaN(Date.parse(value)), "Timestamp is not a valid date.");

const PackageNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(PACKAGE_NAME_RE, "Invalid Android package name.");

const SettingNamespaceSchema = z.enum(["system", "secure", "global"]);

const SettingKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(SETTING_KEY_RE, "Invalid Android setting key.");

const SystemCodePathSchema = z
  .string()
  .min(2)
  .max(1024)
  .refine(
    (value) => value.startsWith("/") && !value.includes("\0") && !/[\r\n]/.test(value),
    "systemCodePath must be an absolute Android path without NUL or newline characters.",
  );

const PackageDisableEntrySchema = z
  .object({
    type: z.literal("package_disable"),
    pkg: PackageNameSchema,
    previousState: z.enum(["enabled", "disabled"]),
  })
  .strict();

const PackageUninstallSystemEntrySchema = z
  .object({
    type: z.literal("package_uninstall_system"),
    pkg: PackageNameSchema,
    systemCodePath: SystemCodePathSchema,
  })
  .strict();

const SettingPutEntrySchema = z
  .object({
    type: z.literal("setting_put"),
    namespace: SettingNamespaceSchema,
    key: SettingKeySchema,
    existed: z.boolean(),
    previousValue: z
      .string()
      .refine((value) => !value.includes("\0"), "Setting value cannot contain NUL bytes.")
      .nullable(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    if (entry.existed && entry.previousValue === null) {
      ctx.addIssue({
        code: "custom",
        path: ["previousValue"],
        message: "previousValue must be a string when existed is true.",
      });
    }
    if (!entry.existed && entry.previousValue !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["previousValue"],
        message: "previousValue must be null when existed is false.",
      });
    }
  });

const AppopSetEntrySchema = z
  .object({
    type: z.literal("appop_set"),
    pkg: PackageNameSchema,
    op: z.string().regex(APPOP_NAME_RE, "Invalid Android appop name."),
    previousMode: z.enum(["allow", "ignore", "deny", "default", "foreground"]),
  })
  .strict();

const StandbyBucketEntrySchema = z
  .object({
    type: z.literal("standby_bucket"),
    pkg: PackageNameSchema,
    previousBucket: z.enum([
      "active",
      "working_set",
      "frequent",
      "rare",
      "restricted",
      "never",
      "exempted",
    ]),
  })
  .strict();

export const HistoryEntrySchema = z.discriminatedUnion("type", [
  PackageDisableEntrySchema,
  PackageUninstallSystemEntrySchema,
  SettingPutEntrySchema,
  AppopSetEntrySchema,
  StandbyBucketEntrySchema,
]);

export const HistoryRecordSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(MAX_HISTORY_ID_LENGTH)
      .regex(HISTORY_ID_RE, "History id must match ^[a-zA-Z0-9_-]+$."),
    createdAt: IsoDatetimeSchema,
    serial: z
      .string()
      .min(1)
      .max(256)
      .refine(
        (value) => value.trim().length > 0 && value === value.trim() && !value.includes("\0"),
        "Device serial must be non-empty, trimmed, and cannot contain NUL bytes.",
      ),
    source: z.string().min(1).max(256),
    entries: z.array(HistoryEntrySchema),
    undoneAt: IsoDatetimeSchema.optional(),
  })
  .strict();

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "root";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export function validateHistoryId(id: string): string {
  if (id.length === 0 || id.length > MAX_HISTORY_ID_LENGTH || !HISTORY_ID_RE.test(id)) {
    throw new PalmoError({
      code: "INVALID_HISTORY_ID",
      message: `Invalid history id "${id}". Only ASCII letters, digits, "_" and "-" are allowed.`,
      retryable: false,
    });
  }
  return id;
}

export function generateHistoryId(prefix = "op"): string {
  const safePrefix = prefix.replaceAll(/[^a-zA-Z0-9_-]/g, "").slice(0, 24) || "op";
  const stamp = new Date().toISOString().replaceAll(/[-:.]/g, "").replace("T", "_").replace("Z", "");
  const suffix = randomBytes(4).toString("hex");
  return `${safePrefix}_${stamp}_${suffix}`;
}

function toTypedEntry(parsed: z.infer<typeof HistoryEntrySchema>): HistoryEntry {
  if (parsed.type === "setting_put") {
    if (parsed.existed) {
      return {
        type: "setting_put",
        namespace: parsed.namespace,
        key: parsed.key,
        existed: true,
        previousValue: parsed.previousValue as string,
      };
    }
    return {
      type: "setting_put",
      namespace: parsed.namespace,
      key: parsed.key,
      existed: false,
      previousValue: null,
    };
  }

  return parsed;
}

function parseHistoryRecord(raw: unknown, label: string): HistoryRecord {
  const result = HistoryRecordSchema.safeParse(raw);
  if (!result.success) {
    throw new PalmoError({
      code: "INVALID_HISTORY_RECORD",
      message: `Invalid history record (${label}): ${formatZodIssues(result.error)}`,
      retryable: false,
    });
  }

  const base: {
    id: string;
    createdAt: string;
    serial: string;
    source: string;
    entries: readonly HistoryEntry[];
    undoneAt?: string;
  } = {
    id: result.data.id,
    createdAt: result.data.createdAt,
    serial: result.data.serial,
    source: result.data.source,
    entries: result.data.entries.map((entry) => toTypedEntry(entry)),
  };

  if (result.data.undoneAt !== undefined) {
    base.undoneAt = result.data.undoneAt;
  }

  return base;
}

export class HistoryStore {
  readonly dataDir: string;
  readonly historyDir: string;

  constructor(options: HistoryStoreOptions = {}) {
    const resolvedDataDir =
      options.dataDir !== undefined
        ? path.resolve(options.dataDir)
        : resolvePalmoDataDir(options.env);
    this.dataDir = resolvedDataDir;
    this.historyDir = path.join(resolvedDataDir, "history");
  }

  #resolveRecordPath(id: string): string {
    const safeId = validateHistoryId(id);
    const resolvedHistoryDir = path.resolve(this.historyDir);
    const targetPath = path.resolve(resolvedHistoryDir, `${safeId}.json`);
    const relative = path.relative(resolvedHistoryDir, targetPath);

    if (
      relative.length === 0 ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      throw new PalmoError({
        code: "INVALID_HISTORY_ID",
        message: `History id "${id}" resolves outside the history directory.`,
        retryable: false,
      });
    }

    return targetPath;
  }

  async save(record: HistoryRecord): Promise<HistoryRecord> {
    validateHistoryId(record.id);
    const validated = parseHistoryRecord(record, record.id);
    const targetPath = this.#resolveRecordPath(validated.id);

    await mkdir(this.historyDir, { recursive: true });
    const serialized = `${JSON.stringify(validated, null, 2)}\n`;

    try {
      await writeFile(targetPath, serialized, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if (getErrnoCode(error) === "EEXIST") {
        throw new PalmoError({
          code: "HISTORY_ALREADY_EXISTS",
          message: `History record "${validated.id}" already exists.`,
          retryable: false,
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to write history record "${validated.id}": ${detail}`,
        retryable: false,
      });
    }

    return validated;
  }

  async load(id: string): Promise<HistoryRecord> {
    const safeId = validateHistoryId(id);
    const targetPath = this.#resolveRecordPath(safeId);

    let content: string;
    try {
      content = await readFile(targetPath, "utf8");
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        throw new PalmoError({
          code: "HISTORY_NOT_FOUND",
          message: `History record "${safeId}" was not found.`,
          retryable: false,
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to read history record "${safeId}": ${detail}`,
        retryable: false,
      });
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(content);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "INVALID_HISTORY_RECORD",
        message: `History record "${safeId}" contains malformed JSON: ${detail}`,
        retryable: false,
      });
    }

    const record = parseHistoryRecord(parsedJson, safeId);
    if (record.id !== safeId) {
      throw new PalmoError({
        code: "INVALID_HISTORY_RECORD",
        message: `History file "${safeId}.json" declares mismatched id "${record.id}".`,
        retryable: false,
      });
    }

    return record;
  }

  async list(): Promise<readonly HistoryRecord[]> {
    let filenames: string[];
    try {
      filenames = await readdir(this.historyDir);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        return [];
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to list history records: ${detail}`,
        retryable: false,
      });
    }

    const records: HistoryRecord[] = [];
    for (const filename of filenames) {
      if (!filename.endsWith(".json")) {
        continue;
      }
      const stem = filename.slice(0, -".json".length);
      if (!HISTORY_ID_RE.test(stem)) {
        continue;
      }
      records.push(await this.load(stem));
    }

    records.sort((a, b) => {
      const timeDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (timeDiff !== 0) {
        return timeDiff;
      }
      return b.id.localeCompare(a.id);
    });

    return records;
  }

  async markUndone(id: string, undoneAt = new Date().toISOString()): Promise<HistoryRecord> {
    const existing = await this.load(id);
    const updated = parseHistoryRecord(
      {
        ...existing,
        undoneAt,
      },
      existing.id,
    );

    const targetPath = this.#resolveRecordPath(existing.id);
    const tmpPath = path.join(
      this.historyDir,
      `.${existing.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;

    try {
      await writeFile(tmpPath, serialized, { encoding: "utf8", flag: "wx" });
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to mark history record "${existing.id}" as undone: ${detail}`,
        retryable: false,
      });
    }

    return updated;
  }

  async update(record: HistoryRecord): Promise<HistoryRecord> {
    validateHistoryId(record.id);
    const existing = await this.load(record.id);
    const updated = parseHistoryRecord(record, existing.id);

    const targetPath = this.#resolveRecordPath(existing.id);
    const tmpPath = path.join(
      this.historyDir,
      `.${existing.id}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const serialized = `${JSON.stringify(updated, null, 2)}\n`;

    try {
      await writeFile(tmpPath, serialized, { encoding: "utf8", flag: "wx" });
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to update history record "${existing.id}": ${detail}`,
        retryable: false,
      });
    }

    return updated;
  }

  async remove(id: string): Promise<void> {
    const safeId = validateHistoryId(id);
    const targetPath = this.#resolveRecordPath(safeId);

    try {
      await unlink(targetPath);
    } catch (error) {
      if (getErrnoCode(error) === "ENOENT") {
        throw new PalmoError({
          code: "HISTORY_NOT_FOUND",
          message: `History record "${safeId}" was not found.`,
          retryable: false,
        });
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "HISTORY_IO_ERROR",
        message: `Failed to remove history record "${safeId}": ${detail}`,
        retryable: false,
      });
    }
  }
}

interface PlannedUndoStep {
  readonly index: number;
  readonly entry: HistoryEntry;
  readonly command: string | null;
}

function buildUndoCommandForEntry(entry: HistoryEntry): string | null {
  switch (entry.type) {
    case "package_disable": {
      const pkg = validatePackageName(entry.pkg);
      if (entry.previousState === "disabled") {
        return null;
      }
      return buildShellCommand(["pm", "enable", "--user", "0", pkg]);
    }
    case "package_uninstall_system": {
      const pkg = validatePackageName(entry.pkg);
      return buildShellCommand(["cmd", "package", "install-existing", "--user", "0", pkg]);
    }
    case "setting_put": {
      const namespace = validateSettingNamespace(entry.namespace);
      const key = validateSettingKey(entry.key);
      if (!entry.existed) {
        return buildShellCommand(["settings", "delete", namespace, key]);
      }
      return buildShellCommand(["settings", "put", namespace, key, entry.previousValue]);
    }
    case "appop_set": {
      const pkg = validatePackageName(entry.pkg);
      if (!APPOP_NAME_RE.test(entry.op)) {
        throw new PalmoError({
          code: "INVALID_HISTORY_RECORD",
          message: `Invalid Android appop name: "${entry.op}".`,
          retryable: false,
        });
      }
      return buildShellCommand(["cmd", "appops", "set", pkg, entry.op, entry.previousMode]);
    }
    case "standby_bucket": {
      const pkg = validatePackageName(entry.pkg);
      return buildShellCommand(["am", "set-standby-bucket", pkg, entry.previousBucket]);
    }
  }
}

const ANDROID_FAILURE_LINE_RE =
  /^(?:Error:|Failure\b|Exception\b|SecurityException\b|Unknown package:|Unknown operation|Unknown bucket|No UID for|Invalid\b|Usage:|Can't find service:|Permission denied|Operation not permitted|Access denied|Killed|Aborted|Segmentation fault|sh:)/im;
const ANDROID_EXCEPTION_TOKEN_RE =
  /\b(?:NameNotFoundException|SecurityException|IllegalArgumentException|IllegalStateException|RemoteException|Permission denied|Operation not permitted|inaccessible or not found|No such file or directory|could not be installed|not installed for user)\b/i;

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getAndroidCommandFailureDetail(
  entry: HistoryEntry,
  exitCode: number | null,
  stdout: string,
  stderr: string,
): string | null {
  const trimmedStderr = stderr.trim();
  if (trimmedStderr.length > 0) {
    return trimmedStderr.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStderr;
  }

  const trimmedStdout = stdout.trim();
  if (trimmedStdout.length > 0) {
    if (ANDROID_FAILURE_LINE_RE.test(trimmedStdout) || ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout)) {
      return trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout;
    }
  }

  if (exitCode === null) {
    switch (entry.type) {
      case "package_disable": {
        const expected = new RegExp(`^Package ${escapeRegExp(entry.pkg)} new state: enabled$`);
        if (!expected.test(trimmedStdout)) {
          return trimmedStdout.length > 0
            ? trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout
            : "Unconfirmed pm enable result (exitCode=null without expected confirmation).";
        }
        break;
      }
      case "package_uninstall_system": {
        const expected = new RegExp(
          `^Package ${escapeRegExp(entry.pkg)} installed for user:? 0$`,
        );
        if (!expected.test(trimmedStdout)) {
          return trimmedStdout.length > 0
            ? trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout
            : "Unconfirmed package reinstall result (exitCode=null without expected confirmation).";
        }
        break;
      }
      case "setting_put":
        if (!entry.existed) {
          if (trimmedStdout.length > 0 && !/^Deleted \d+ rows?$/i.test(trimmedStdout)) {
            return trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout;
          }
        } else if (trimmedStdout.length > 0) {
          return trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout;
        }
        break;
      case "appop_set":
      case "standby_bucket":
        if (trimmedStdout.length > 0) {
          return trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout;
        }
        break;
    }
  }

  return null;
}

export async function undoHistory(
  transport: AdbTransport,
  store: HistoryStore,
  id: string,
  requestedSerial?: string,
): Promise<UndoResult> {
  const initialRecord = await store.load(id);

  if (initialRecord.undoneAt !== undefined) {
    throw new PalmoError({
      code: "HISTORY_ALREADY_UNDONE",
      message: `History record "${initialRecord.id}" was already undone at ${initialRecord.undoneAt}.`,
      retryable: false,
    });
  }

  const targetSerial = initialRecord.serial;

  if (requestedSerial !== undefined) {
    const normalizedRequested = requestedSerial.trim();
    if (normalizedRequested.length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "Device serial cannot be empty.",
        retryable: false,
      });
    }
    if (normalizedRequested !== targetSerial) {
      throw new PalmoError({
        code: "DEVICE_MISMATCH",
        message: `History record "${initialRecord.id}" belongs to device "${targetSerial}", not "${normalizedRequested}".`,
        retryable: false,
      });
    }
    await resolveDevice(transport, targetSerial);
  } else {
    const targetDevice = await resolveDevice(transport);
    if (targetDevice.serial !== targetSerial) {
      throw new PalmoError({
        code: "DEVICE_MISMATCH",
        message: `Connected device "${targetDevice.serial}" does not match history record "${initialRecord.id}" device "${targetSerial}".`,
        retryable: false,
      });
    }
  }

  return transport.enqueue(targetSerial, async () => {
    const record = await store.load(initialRecord.id);
    if (record.serial !== targetSerial) {
      throw new PalmoError({
        code: "DEVICE_MISMATCH",
        message: `History record "${record.id}" serial changed from "${targetSerial}" to "${record.serial}" before undo execution.`,
        retryable: false,
      });
    }
    if (record.undoneAt !== undefined) {
      throw new PalmoError({
        code: "HISTORY_ALREADY_UNDONE",
        message: `History record "${record.id}" was already undone at ${record.undoneAt}.`,
        retryable: false,
      });
    }

    const plannedSteps: PlannedUndoStep[] = [];
    for (let index = record.entries.length - 1; index >= 0; index -= 1) {
      const entry = record.entries[index];
      if (entry === undefined) {
        continue;
      }
      plannedSteps.push({
        index,
        entry,
        command: buildUndoCommandForEntry(entry),
      });
    }

    const completedSteps: UndoStepResult[] = [];
    let revertedCount = 0;
    let skippedCount = 0;

    for (const step of plannedSteps) {
      if (step.command === null) {
        skippedCount += 1;
        completedSteps.push({
          index: step.index,
          entry: step.entry,
          command: null,
          status: "skipped",
        });
        continue;
      }

      const res = await transport.shell(targetSerial, step.command);
      if (res.truncated) {
        throw new PalmoError({
          code: "UNDO_STEP_FAILED",
          message: `Undo step #${step.index} (${step.entry.type}) output exceeded the safe buffer limit.`,
          retryable: false,
        });
      }
      if (res.exitCode !== null && res.exitCode !== 0) {
        const detail = (res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`);
        throw new PalmoError({
          code: "UNDO_STEP_FAILED",
          message: `Undo step #${step.index} (${step.entry.type}) failed: ${detail}`,
          retryable: false,
        });
      }

      const outputFailure = getAndroidCommandFailureDetail(
        step.entry,
        res.exitCode,
        res.stdout,
        res.stderr,
      );
      if (outputFailure !== null) {
        throw new PalmoError({
          code: "UNDO_STEP_FAILED",
          message: `Undo step #${step.index} (${step.entry.type}) failed: ${outputFailure}`,
          retryable: false,
        });
      }

      revertedCount += 1;
      completedSteps.push({
        index: step.index,
        entry: step.entry,
        command: step.command,
        status: "reverted",
      });
    }

    const updated = await store.markUndone(record.id);
    const undoneAt = updated.undoneAt ?? new Date().toISOString();

    return {
      id: updated.id,
      serial: updated.serial,
      source: updated.source,
      undoneAt,
      revertedCount,
      skippedCount,
      steps: completedSteps,
    };
  });
}
