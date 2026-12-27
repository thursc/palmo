import { boundedInt, limits, snapshotFormat } from "../core/ui/action-contract.js";
import type { DebloatAction } from "../core/apps/debloat.js";
import type { GuardMode } from "../core/guard/guard.js";
import { MAX_STORAGE_LIST_LIMIT } from "../core/storage/storage.js";
import { PalmoError } from "../core/types.js";
import { isUiDriver, type UiDriver } from "../core/ui/scrcpy.js";

function parseDebloatAction(raw: string): DebloatAction {
  if (raw === "disable" || raw === "suspend" || raw === "uninstall") {
    return raw;
  }
  invalidOption(`Invalid value "${raw}" for "--action". Expected "disable", "suspend", or "uninstall".`);
}

function parseGuardMode(raw: string): GuardMode {
  if (raw === "strict" || raw === "open") {
    return raw;
  }
  invalidOption(`Invalid value "${raw}" for "--mode". Expected "strict" or "open".`);
}

function parseUiDriver(raw: string): UiDriver {
  if (isUiDriver(raw)) {
    return raw;
  }
  invalidOption(`Invalid value "${raw}" for "--driver". Expected "auto", "adb", or "scrcpy".`);
}

function parseStorageLimit(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    invalidOption(`Invalid value "${raw}" for "--limit". Expected an integer between 1 and ${MAX_STORAGE_LIST_LIMIT}.`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_STORAGE_LIST_LIMIT) {
    invalidOption(`Invalid value "${raw}" for "--limit". Expected an integer between 1 and ${MAX_STORAGE_LIST_LIMIT}.`);
  }
  return value;
}

function parseStorageMinSizeMb(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    invalidOption(`Invalid value "${raw}" for "--min-size-mb". Expected a non-negative number.`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    invalidOption(`Invalid value "${raw}" for "--min-size-mb". Expected a non-negative number.`);
  }
  return value;
}

export function invalidOption(message: string): never {
  throw new PalmoError({ code: "INVALID_ARGUMENTS", message, retryable: false });
}

function checkDuplicate(flag: string, previous: unknown): void {
  if (previous !== undefined) {
    invalidOption(`Option "${flag}" cannot be specified more than once.`);
  }
}

function readSnapshotOption(option: string, raw: string | undefined, values: ValueOptions): void {
  if (!raw?.trim() || raw.startsWith("-")) invalidOption(option + " requires a value.");
  if (option === "--format") {
    if (values.uiFormat !== undefined) invalidOption("Duplicate --format.");
    if (raw === "delta") values.uiFormat = raw;
    else {
      const format = snapshotFormat.safeParse(raw);
      if (!format.success) invalidOption("--format requires compact, full or delta.");
      values.uiFormat = format.data;
    }
  } else if (option === "--since-state-hash") {
    if (values.sinceStateHash !== undefined) invalidOption("Duplicate --since-state-hash.");
    values.sinceStateHash = raw.trim();
  } else {
    const value = Number(raw);
    const range = option === "--max-nodes" ? limits.maxNodes : limits.maxDimension;
    if (!/^\d+$/.test(raw) || !boundedInt(range).safeParse(value).success) {
      invalidOption(option + " requires an integer from " + range.min + " to " + range.max + ".");
    }
    if (option === "--max-nodes") {
      if (values.maxNodes !== undefined) invalidOption("Duplicate --max-nodes.");
      values.maxNodes = value;
    } else {
      if (values.maxDimension !== undefined) invalidOption("Duplicate --max-dimension.");
      values.maxDimension = value;
    }
  }
}

export function readValueOption(
  argv: readonly string[],
  index: number,
  arg: string,
  flag: string | undefined,
  values: ValueOptions,
): number | undefined {
  const inline = arg !== flag;
  const nextIndex = inline ? index : index + 1;

  function rawValue(): string | undefined {
    return inline ? arg.slice(arg.indexOf("=") + 1) : argv[nextIndex];
  }

  function requiredValue(message: string): string {
    const value = rawValue();
    const stdin = flag === "--actions" && value === "-";
    if (value === undefined || (!inline && !stdin && value.startsWith("-"))) {
      invalidOption(message);
    }
    return value;
  }

  function nonBlankValue(message: string, inlineMessage = message): string {
    const value = requiredValue(message);
    if (!value.trim()) invalidOption(inline ? inlineMessage : message);
    return value;
  }

  switch (flag) {
    case "--format":
    case "--since-state-hash":
    case "--max-nodes":
    case "--max-dimension":
      readSnapshotOption(flag, rawValue(), values);
      return nextIndex;
    case "--settle-timeout-ms": {
      if (values.settleTimeoutMs !== undefined) invalidOption("Duplicate --settle-timeout-ms.");
      const raw = rawValue();
      if (
        raw === undefined ||
        !/^\d+$/.test(raw) ||
        !boundedInt(limits.settleTimeoutMs).safeParse(Number(raw)).success
      ) {
        invalidOption('Option "--settle-timeout-ms" requires an integer between 0 and 10000.');
      }
      values.settleTimeoutMs = Number(raw);
      return nextIndex;
    }
    case "-d":
    case "--device": {
      if (flag === "-d" && inline) return undefined;
      checkDuplicate("--device", values.deviceSerial);
      const value = requiredValue(`Option "${arg}" requires a device serial value.`);
      if (inline && !value) invalidOption('Option "--device" requires a non-empty device serial value.');
      values.deviceSerial = value;
      return nextIndex;
    }
    case "--query": {
      checkDuplicate("--query", values.appQuery);
      const value = nonBlankValue(
        'Option "--query" requires a non-empty filter text value.',
      );
      values.appQuery = value;
      return nextIndex;
    }
    case "--action": {
      checkDuplicate("--action", values.debloatAction);
      const value = requiredValue('Option "--action" requires a value ("disable", "suspend", or "uninstall").');
      values.debloatAction = parseDebloatAction(value);
      return nextIndex;
    }
    case "--pkg": {
      const value = nonBlankValue(
        'Option "--pkg" requires a package name value.',
        'Option "--pkg" requires a non-empty package name value.',
      );
      values.debloatPackages.push(value);
      return nextIndex;
    }
    case "--mode": {
      checkDuplicate("--mode", values.uiMode);
      const value = requiredValue('Option "--mode" requires a value ("strict" or "open").');
      values.uiMode = parseGuardMode(value);
      return nextIndex;
    }
    case "--driver": {
      checkDuplicate("--driver", values.uiDriver);
      const value = requiredValue('Option "--driver" requires a value ("auto", "adb", or "scrcpy").');
      values.uiDriver = parseUiDriver(value);
      return nextIndex;
    }
    case "--out": {
      checkDuplicate("--out", values.screenshotOut);
      const value = nonBlankValue(
        'Option "--out" requires an output file path.',
        'Option "--out" requires a non-empty output file path.',
      );
      values.screenshotOut = value;
      return nextIndex;
    }
    case "--actions": {
      checkDuplicate("--actions", values.actActionsJson);
      const value = nonBlankValue(
        'Option "--actions" requires a JSON array value or "-" to read from stdin.',
        'Option "--actions" requires a non-empty JSON array value or "-" for stdin.',
      );
      values.actActionsJson = value;
      return nextIndex;
    }
    case "--actions-file": {
      checkDuplicate("--actions-file", values.actActionsFile);
      const value = nonBlankValue(
        'Option "--actions-file" requires a file path.',
        'Option "--actions-file" requires a non-empty file path.',
      );
      values.actActionsFile = value;
      return nextIndex;
    }
    case "--expected-hash": {
      checkDuplicate("--expected-hash", values.actExpectedHash);
      const value = nonBlankValue(
        'Option "--expected-hash" requires a state hash value.',
        'Option "--expected-hash" requires a non-empty state hash value.',
      );
      values.actExpectedHash = value;
      return nextIndex;
    }
    case "--path": {
      checkDuplicate("--path", values.storagePath);
      const value = nonBlankValue(
        'Option "--path" requires a /sdcard path value.',
        'Option "--path" requires a non-empty /sdcard path value.',
      );
      values.storagePath = value;
      return nextIndex;
    }
    case "--limit": {
      checkDuplicate("--limit", values.storageLimit);
      const value = requiredValue(`Option "--limit" requires an integer value (1-${MAX_STORAGE_LIST_LIMIT}).`);
      values.storageLimit = parseStorageLimit(value);
      return nextIndex;
    }
    case "--min-size-mb": {
      checkDuplicate("--min-size-mb", values.storageMinSizeMb);
      const value = requiredValue('Option "--min-size-mb" requires a non-negative number.');
      values.storageMinSizeMb = parseStorageMinSizeMb(value);
      return nextIndex;
    }
  }
}

export interface ValueOptions {
  uiFormat?: "compact" | "full" | "delta";
  sinceStateHash?: string;
  maxNodes?: number;
  maxDimension?: number;
  settleTimeoutMs?: number;
  deviceSerial?: string;
  appQuery?: string;
  debloatAction?: DebloatAction;
  debloatPackages: string[];
  uiMode?: GuardMode;
  uiDriver?: UiDriver;
  screenshotOut?: string;
  actActionsJson?: string;
  actActionsFile?: string;
  actExpectedHash?: string;
  storagePath?: string;
  storageLimit?: number;
  storageMinSizeMb?: number;
}
