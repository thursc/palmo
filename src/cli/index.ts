#!/usr/bin/env node

import {
  constants as fsConstants,
  existsSync,
  realpathSync,
  type BigIntStats,
} from "node:fs";
import { lstat, open, readlink, type FileHandle } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveDevice,
  TangoAdbTransport,
  type AdbTransport,
} from "../core/adb/transport.js";
import {
  installApp,
  launchApp,
  resolveAppPackageByQuery,
  listApps,
  openUrl,
  stopApp,
  type AppListFilter,
  type InstallAppResult,
  type LaunchAppResult,
  type ListAppsOptions,
  type ListAppsResult,
  type OpenUrlResult,
  type StopAppResult,
} from "../core/apps/apps.js";
import {
  runDebloat,
  type DebloatAction,
  type DebloatResult,
  type RunDebloatOptions,
} from "../core/apps/debloat.js";
import {
  loadUadCatalog,
  syncUadCatalog,
  type SyncUadCatalogOptions,
  type SyncUadCatalogResult,
} from "../core/apps/uad.js";
import {
  getDeviceDiag,
  getDeviceInfo,
  listEnrichedDevices,
  type DeviceDiag,
  type DeviceInfo,
  type EnrichedDeviceSummary,
} from "../core/diag/diagnostics.js";
import type { GuardMode } from "../core/guard/guard.js";
import { HistoryStore, undoHistory, type UndoResult } from "../core/history/history.js";
import {
  applyProfile,
  loadProfile,
  verifyProfile,
  type ApplyProfileOptions,
  type ApplyProfileResult,
  type VerifyProfileOptions,
  type VerifyProfileResult,
} from "../core/profiles/profiles.js";
import {
  analyzeStorage,
  listStorage,
  MAX_STORAGE_LIST_LIMIT,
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
import { PalmoError } from "../core/types.js";
import {
  runUiActions,
  UiActionBatchSchema,
  type RunUiActionsOptions,
  type RunUiActionsResult,
  type UiActionInput,
} from "../core/ui/actions.js";
import {
  captureScreenshot,
  type CaptureScreenshotOptions,
  type ScreenshotResult,
} from "../core/ui/screenshot.js";
import {
  ScrcpySessionManager,
  isUiDriver,
  syncScrcpyServer,
  type SyncScrcpyServerOptions,
  type SyncScrcpyServerResult,
  type UiDriver,
} from "../core/ui/scrcpy.js";
import {
  captureUiSnapshot,
  captureSettledUiSnapshot,
  formatUiSnapshotWithDelta,
  UiSnapshotCache,
  formatCompactUiSnapshot,
  type UiGuardOptions,
  type UiSnapshot,
} from "../core/ui/snapshot.js";
import { runDoctor } from "../core/diag/doctor.js";
import { installMcp, parseClient, printConfig, type McpClient } from "../core/mcp-install/installer.js";
import { boundedInt, limits, snapshotFormat, snapshotIssue } from "../core/ui/action-contract.js";
import { UiDaemonManager } from "../core/ui/ui-daemon.js";
import { getPackageVersion } from "../core/version.js";
import {
  runStdioMcpServer,
  type RunStdioMcpServerOptions,
} from "../mcp/index.js";

export interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliDependencies {
  readonly createTransport?: () => AdbTransport;
  readonly createScrcpyManager?: () => ScrcpySessionManager;
  readonly createUiDaemonManager?: () => UiDaemonManager;
  readonly snapshotCache?: UiSnapshotCache;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly scrcpyExpectedSha256?: string;
  readonly runMcpServer?: (options: RunStdioMcpServerOptions) => Promise<void>;
  readonly readStdin?: (maxBytes: number) => Promise<string>;
}

type CliCommand =
  | "devices"
  | "info"
  | "diag"
  | "undo"
  | "apps"
  | "install"
  | "launch"
  | "stop"
  | "open-url"
  | "uad"
  | "scrcpy"
  | "debloat"
  | "apply"
  | "verify"
  | "storage"
  | "snap"
  | "screenshot"
  | "act"
  | "doctor"
  | "mcp";

type StorageSubcommand = "analyze" | "list" | "trash" | "move";

interface ParsedCliArgs {
  readonly kind: "help" | "version" | "command";
  readonly command?: CliCommand;
  readonly positionalArg?: string;
  readonly storageSubcommand?: StorageSubcommand;
  readonly storagePaths?: readonly string[];
  readonly storagePath?: string;
  readonly storageLimit?: number;
  readonly storageMinSizeMb?: number;
  readonly storageIncludeAndroid?: boolean;
  readonly storageApply?: boolean;
  readonly storageMode?: GuardMode;
  readonly deviceSerial?: string;
  readonly appFilter?: AppListFilter;
  readonly appQuery?: string;
  readonly debloatApply?: boolean;
  readonly debloatIncludeAdvanced?: boolean;
  readonly debloatAction?: DebloatAction;
  readonly debloatPackages?: readonly string[];
  readonly profileDryRun?: boolean;
  readonly scrcpyForce?: boolean;
  readonly uiMode?: GuardMode;
  readonly uiDriver?: UiDriver;
  readonly uiCompact?: boolean;
  readonly mcpSetup?: { client: McpClient; install: boolean; configPath?: string };
  readonly delta?: boolean;
  readonly sinceStateHash?: string;
  readonly maxNodes?: number;
  readonly maxDimension?: number;
  readonly lockUi?: boolean;
  readonly allowUi?: boolean;
  readonly screenshotOut?: string;
  readonly actActionsJson?: string;
  readonly actActionsFile?: string;
  readonly actExpectedHash?: string;
  readonly thenSnapshot?: boolean;
  readonly settleTimeoutMs?: number;
  readonly json: boolean;
}

export const MAX_ACT_ACTIONS_BYTES = 64 * 1024;

export interface StdinLikeStream {
  readonly isTTY?: boolean;
  readonly readableEnded?: boolean;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "end", listener: () => void): unknown;
  off(event: "close", listener: () => void): unknown;
  off(event: "error", listener: (error: Error) => void): unknown;
  pause(): unknown;
  resume(): unknown;
  destroy?: () => unknown;
}

export interface ActionsFileFsOps {
  readonly lstat: (targetPath: string, opts: { readonly bigint: true }) => Promise<BigIntStats>;
  readonly readlink: (targetPath: string) => Promise<string>;
  readonly open: (targetPath: string, flags: number) => Promise<Pick<FileHandle, "stat" | "read" | "close">>;
}

const SUPPORTED_COMMANDS: ReadonlySet<string> = new Set<CliCommand>([
  "devices",
  "info",
  "diag",
  "undo",
  "apps",
  "install",
  "launch",
  "stop",
  "open-url",
  "uad",
  "scrcpy",
  "debloat",
  "apply",
  "verify",
  "storage",
  "snap",
  "screenshot",
  "act",
  "doctor",
  "mcp",
]);

const STORAGE_SUBCOMMANDS: ReadonlySet<string> = new Set<StorageSubcommand>([
  "analyze",
  "list",
  "trash",
  "move",
]);

const UI_COMMANDS: ReadonlySet<CliCommand> = new Set<CliCommand>([
  "snap",
  "screenshot",
  "act",
]);

const COMMANDS_WITH_POSITIONAL: ReadonlySet<CliCommand> = new Set<CliCommand>([
  "undo",
  "install",
  "launch",
  "stop",
  "open-url",
  "uad",
  "scrcpy",
  "apply",
  "verify",
]);

export { getPackageVersion as getCliVersion };

export function formatHelpText(version = getPackageVersion()): string {
  return [
    `palmo v${version}`,
    "Local, free Android device control, diagnostics, and optimization CLI.",
    "",
    "Usage:",
    "  palmo <command> [options]",
    "",
    "Commands:",
    "  devices                  List connected Android devices",
    "  info                     Show device summary (model, OEM, battery, display, storage)",
    "  diag                     Show structured diagnostics (battery, wakelocks, RAM, storage)",
    "  apps                     List installed apps ([--user|--system|--disabled] [--query <text>])",
    "  install <apk>            Install a local .apk file onto the device",
    "  launch <pkg> | --query <text> [--then-snapshot] [--settle-timeout-ms <ms>]  Launch by package or search",
    "  stop <pkg>               Force-stop an app by package name",
    "  open-url <url>           Open an http:// or https:// URL on the device",
    "  uad sync                 Download/update UAD-ng catalog into local cache (outside Git)",
    "  scrcpy sync              Download/verify official scrcpy-server v3.3.4 into local cache ([--force])",
    "  debloat                  Plan or apply safe UAD-ng debloat (dry-run by default)",
    "  apply <file.yaml>        Apply a declarative YAML device profile idempotently (with undo)",
    "  verify <file.yaml>       Check device compliance against a YAML profile (exit 0/1)",
    "  storage <subcommand>     Analyze, list, quarantine (trash), or move files under /sdcard",
    "  undo <id>                Revert recorded changes from history/<id>.json in reverse order",
    "  snap                     UI tree + stateHash (text; --json full; --json --compact concise)",
    "  screenshot               Capture an on-demand PNG screenshot ([--out <file.png>])",
    "  act [--then-snapshot]    Execute a UI action batch (--actions '<json>|-' or --actions-file <path>)",
    "  doctor [--json]          Check Node, ADB, devices and optional helpers (blocked exits 1)",
    "  mcp --print-config <client> [--json]    Print config for antigravity, claude, codex or cursor",
    "  mcp --install <client> [--config-path <path>] [--json]    Install with backup",
    "  mcp                      Start the stdio-only MCP server (10 tools, JSON-RPC on stdio)",
    "",
    "Storage Subcommands (/sdcard sandbox, dry-run by default for mutations):",
    "  storage analyze          Show top directories, largest files, Download APK candidates, and trash size",
    "  storage list             List direct files/folders in a /sdcard directory (metadata only)",
    "  storage trash <path...>  Move files/folders into /sdcard/.palmo-trash/<id> (reversible)",
    "  storage move <from> <to> Move/rename a file or folder within /sdcard (reversible)",
    "  --path <path>            Target /sdcard directory for storage analyze|list (default: /sdcard)",
    "  --limit <n>              Max entries for storage analyze (default: 20) or list (default: 50, max: 200)",
    "  --min-size-mb <n>        Min file size in MB for storage analyze largestFiles (default: 10)",
    "  --include-android        Include /sdcard/Android/data and /sdcard/Android/obb in storage analyze (slower)",
    "  --dry-run | --apply      Preview (default) or execute storage trash|move with undo history",
    "  --mode <strict|open>     Storage guard mode for trash|move (default: strict)",
    "",
    "UI Options (snap, screenshot, act, launch):",
    "  --mode <strict|open>     Privacy guard for snap, screenshot, act and launch --then-snapshot (default: strict)",
    "  --driver <auto|adb|scrcpy> Fast-path driver for act/screenshot (default: auto)",
    "  --lock-ui                Block UI access in strict mode unless --allow-ui is also set",
    "  --allow-ui               Explicitly unlock UI access when --lock-ui is enabled",
    "  --out <file.png>         Save screenshot PNG to file (screenshot only)",
    "  --actions <json|->       JSON array of UI actions: tap|tapText|type|typeInto|swipe|key|wait|waitForText|waitSettle|scrollToText|tapAndWaitChange, or '-' for stdin (act only)",
    "  --actions-file <path>    Read UI actions JSON array from a UTF-8 file (max 64 KiB, act only)",
    "  --expected-hash <hash>   Abort act with STALE_UI_STATE if current hash differs (act only)",
    "  --then-snapshot          Return a settled snapshot after launch or act",
    "  --settle-timeout-ms <ms> Set auto-settle budget for launch/act (0..10000, 0 disables)",
    "  --max-dimension <px>     Screenshot only: longest PNG edge (1..16384, default 1280)",
    "  --max-nodes <n>          Tree node limit (snap, act, launch --then-snapshot; 1..4096, default 200)",
    "  --format <compact|full|delta>  JSON tree (snap, act --then-snapshot, launch --then-snapshot without delta)",
    "  --since-state-hash <hash>  Request JSON delta from in-memory history (snap, act --then-snapshot)",
    "  --delta                  Alias for --format delta; snap requires --since-state-hash",
    "                           A fresh process returns compact with deltaFallback=cache_miss",
    "  --compact                Compact tree with --json (snap, act or launch --then-snapshot)",
    "",
    "Profile Options (apply):",
    "  --dry-run                Preview profile diff without modifying the device",
    "",
    "Scrcpy Options (scrcpy sync):",
    "  --force                  Re-download scrcpy-server even if already cached and verified",
    "",
    "Debloat Options:",
    "  --dry-run                Preview planned changes without modifying the device (default)",
    "  --apply                  Execute safe debloat changes and save a history record for undo",
    "  --include-advanced       Include UAD-ng Advanced tier in addition to Recommended",
    "  --action <mode>          Action: disable (default), suspend, or uninstall (system APKs only)",
    "  --pkg <pkg>              Limit debloat evaluation to specific package(s) (repeatable)",
    "",
    "Global Options:",
    "  -d, --device <serial>    Target a specific device serial (overrides PALMO_DEVICE)",
    "  --json                   Output structured JSON (errors emitted as { error } on stderr)",
    "  -h, --help               Show this help message",
    "  -v, --version            Show the CLI version",
    "",
    "Environment:",
    "  PALMO_DATA_DIR           Directory for history, catalogs and cached tools",
    "  PALMO_ADB_PATH           ADB executable for server startup",
    "  PALMO_SCRCPY_SERVER_PATH Local scrcpy server file",
    "  PALMO_FFMPEG_PATH        FFmpeg executable for scrcpy screenshots",
    "  PALMO_DEVICE             Default device serial when --device is omitted",
    "  PALMO_FORCE_STRICT       Set 1 to enforce strict privacy mode",
    "  PALMO_UI_DAEMON          Resident UI daemon (auto, on, off)",
    "  PALMO_UI_DAEMON_PATH     Path to the UI daemon DEX",
    "  PALMO_UI_DAEMON_SHA256   Expected SHA-256 of the daemon DEX",
    "  PALMO_PERSISTENT_SHELL   Set off, 0 or false to disable persistent ADB shell reuse",
    "",
  ].join("\n");
}

function parseDebloatAction(raw: string): DebloatAction {
  if (raw === "disable" || raw === "suspend" || raw === "uninstall") {
    return raw;
  }
  throw new PalmoError({
    code: "INVALID_ARGUMENTS",
    message: `Invalid value "${raw}" for "--action". Expected "disable", "suspend", or "uninstall".`,
    retryable: false,
  });
}

function parseGuardMode(raw: string): GuardMode {
  if (raw === "strict" || raw === "open") {
    return raw;
  }
  throw new PalmoError({
    code: "INVALID_ARGUMENTS",
    message: `Invalid value "${raw}" for "--mode". Expected "strict" or "open".`,
    retryable: false,
  });
}

function parseUiDriver(raw: string): UiDriver {
  if (isUiDriver(raw)) {
    return raw;
  }
  throw new PalmoError({
    code: "INVALID_ARGUMENTS",
    message: `Invalid value "${raw}" for "--driver". Expected "auto", "adb", or "scrcpy".`,
    retryable: false,
  });
}

function parseStorageLimit(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid value "${raw}" for "--limit". Expected an integer between 1 and ${MAX_STORAGE_LIST_LIMIT}.`,
      retryable: false,
    });
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_STORAGE_LIST_LIMIT) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid value "${raw}" for "--limit". Expected an integer between 1 and ${MAX_STORAGE_LIST_LIMIT}.`,
      retryable: false,
    });
  }
  return value;
}

function parseStorageMinSizeMb(raw: string): number {
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid value "${raw}" for "--min-size-mb". Expected a non-negative number.`,
      retryable: false,
    });
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid value "${raw}" for "--min-size-mb". Expected a non-negative number.`,
      retryable: false,
    });
  }
  return value;
}

function invalidOption(message: string): never {
  throw new PalmoError({ code: "INVALID_ARGUMENTS", message, retryable: false });
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  if (argv.length === 0) {
    return { kind: "help", json: false };
  }

  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { kind: "help", json: false };
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return { kind: "version", json: false };
  }

  let command: CliCommand | undefined;
  let positionalArg: string | undefined;
  let storageSubcommand: StorageSubcommand | undefined;
  const storagePositionals: string[] = [];
  let storagePath: string | undefined;
  let storageLimit: number | undefined;
  let storageMinSizeMb: number | undefined;
  let storageIncludeAndroid = false;
  let deviceSerial: string | undefined;
  let appFilter: AppListFilter | undefined;
  let appQuery: string | undefined;
  let applyFlag = false;
  let dryRunFlag = false;
  let scrcpyForceFlag = false;
  let includeAdvanced = false;
  let debloatAction: DebloatAction | undefined;
  const debloatPackages: string[] = [];
  let uiMode: GuardMode | undefined;
  let uiDriver: UiDriver | undefined;
  let uiCompact = false;
  let uiFormat: "compact" | "full" | "delta" | undefined;
  let mcpSetup: ParsedCliArgs["mcpSetup"];
  let configPath: string | undefined;
  let delta = false;
  let sinceStateHash: string | undefined;
  let maxNodes: number | undefined;
  let maxDimension: number | undefined;
  let lockUi = false;
  let allowUi = false;
  let screenshotOut: string | undefined;
  let actActionsJson: string | undefined;
  let actActionsFile: string | undefined;
  let actExpectedHash: string | undefined;
  let thenSnapshot = false;
  let settleTimeoutMs: number | undefined;
  let json = false;
  let helpRequested = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    const flag = arg.split("=", 1)[0];
    if (flag === "--install" || flag === "--print-config" || flag === "--config-path") {
      const value = arg === flag ? argv[++i] : arg.slice(flag.length + 1);
      if (!value?.trim() || value.startsWith("-")) invalidOption(flag + " requires a value.");
      if (flag === "--config-path") {
        if (configPath !== undefined) invalidOption("Duplicate --config-path.");
        configPath = value;
      } else {
        if (mcpSetup) invalidOption("Choose exactly one of --install or --print-config.");
        mcpSetup = { client: parseClient(value), install: flag === "--install" };
      }
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }

    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      continue;
    }

    if (arg === "--version" || arg === "-v") {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`,
        retryable: false,
      });
    }

    if (arg === "-d" || arg === "--device") {
      if (deviceSerial !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--device" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Option "${arg}" requires a device serial value.`,
          retryable: false,
        });
      }
      deviceSerial = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--device=")) {
      if (deviceSerial !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--device" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--device=".length);
      if (value.length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--device" requires a non-empty device serial value.',
          retryable: false,
        });
      }
      deviceSerial = value;
      continue;
    }

    if (arg === "--user" || arg === "--system" || arg === "--disabled") {
      const nextFilter: AppListFilter =
        arg === "--user" ? "user" : arg === "--system" ? "system" : "disabled";
      if (appFilter !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Options "--user", "--system", and "--disabled" are mutually exclusive.',
          retryable: false,
        });
      }
      appFilter = nextFilter;
      continue;
    }

    if (arg === "--query") {
      if (appQuery !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--query" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--query" requires a non-empty filter text value.',
          retryable: false,
        });
      }
      appQuery = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--query=")) {
      if (appQuery !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--query" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--query=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--query" requires a non-empty filter text value.',
          retryable: false,
        });
      }
      appQuery = value;
      continue;
    }

    if (arg === "--apply") {
      applyFlag = true;
      continue;
    }

    if (arg === "--dry-run") {
      dryRunFlag = true;
      continue;
    }

    if (arg === "--include-advanced") {
      includeAdvanced = true;
      continue;
    }

    if (arg === "--action") {
      if (debloatAction !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--action" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--action" requires a value ("disable", "suspend", or "uninstall").',
          retryable: false,
        });
      }
      debloatAction = parseDebloatAction(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--action=")) {
      if (debloatAction !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--action" cannot be specified more than once.',
          retryable: false,
        });
      }
      debloatAction = parseDebloatAction(arg.slice("--action=".length));
      continue;
    }

    if (arg === "--pkg") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--pkg" requires a package name value.',
          retryable: false,
        });
      }
      debloatPackages.push(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--pkg=")) {
      const value = arg.slice("--pkg=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--pkg" requires a non-empty package name value.',
          retryable: false,
        });
      }
      debloatPackages.push(value);
      continue;
    }

    if (arg === "--mode") {
      if (uiMode !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--mode" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--mode" requires a value ("strict" or "open").',
          retryable: false,
        });
      }
      uiMode = parseGuardMode(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--mode=")) {
      if (uiMode !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--mode" cannot be specified more than once.',
          retryable: false,
        });
      }
      uiMode = parseGuardMode(arg.slice("--mode=".length));
      continue;
    }

    if (arg === "--driver") {
      if (uiDriver !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--driver" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--driver" requires a value ("auto", "adb", or "scrcpy").',
          retryable: false,
        });
      }
      uiDriver = parseUiDriver(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--driver=")) {
      if (uiDriver !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--driver" cannot be specified more than once.',
          retryable: false,
        });
      }
      uiDriver = parseUiDriver(arg.slice("--driver=".length));
      continue;
    }

    if (arg === "--lock-ui") {
      lockUi = true;
      continue;
    }

    if (arg === "--allow-ui") {
      allowUi = true;
      continue;
    }

    if (arg === "--out") {
      if (screenshotOut !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--out" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--out" requires an output file path.',
          retryable: false,
        });
      }
      screenshotOut = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--out=")) {
      if (screenshotOut !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--out" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--out=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--out" requires a non-empty output file path.',
          retryable: false,
        });
      }
      screenshotOut = value;
      continue;
    }

    if (arg === "--actions") {
      if (actActionsJson !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (
        next === undefined ||
        (next !== "-" && next.startsWith("-")) ||
        next.trim().length === 0
      ) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions" requires a JSON array value or "-" to read from stdin.',
          retryable: false,
        });
      }
      actActionsJson = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--actions=")) {
      if (actActionsJson !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--actions=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions" requires a non-empty JSON array value or "-" for stdin.',
          retryable: false,
        });
      }
      actActionsJson = value;
      continue;
    }

    if (arg === "--actions-file") {
      if (actActionsFile !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions-file" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions-file" requires a file path.',
          retryable: false,
        });
      }
      actActionsFile = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--actions-file=")) {
      if (actActionsFile !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions-file" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--actions-file=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--actions-file" requires a non-empty file path.',
          retryable: false,
        });
      }
      actActionsFile = value;
      continue;
    }

    if (arg === "--expected-hash") {
      if (actExpectedHash !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--expected-hash" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--expected-hash" requires a state hash value.',
          retryable: false,
        });
      }
      actExpectedHash = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--expected-hash=")) {
      if (actExpectedHash !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--expected-hash" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--expected-hash=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--expected-hash" requires a non-empty state hash value.',
          retryable: false,
        });
      }
      actExpectedHash = value;
      continue;
    }

    if (arg === "--delta") {
      delta = true;
      continue;
    }
    const option = arg.split("=", 1)[0];
    if (option === "--format" || option === "--since-state-hash" ||
        option === "--max-nodes" || option === "--max-dimension") {
      const raw = arg === option ? argv[++i] : arg.slice(option.length + 1);
      if (!raw?.trim() || raw.startsWith("-")) invalidOption(option + " requires a value.");
      if (option === "--format") {
        if (uiFormat !== undefined) invalidOption("Duplicate --format.");
        if (raw === "delta") uiFormat = raw;
        else {
          const format = snapshotFormat.safeParse(raw);
          if (!format.success) invalidOption("--format requires compact, full or delta.");
          uiFormat = format.data;
        }
      } else if (option === "--since-state-hash") {
        if (sinceStateHash !== undefined) invalidOption("Duplicate --since-state-hash.");
        sinceStateHash = raw.trim();
      } else {
        const value = Number(raw);
        const range = option === "--max-nodes" ? limits.maxNodes : limits.maxDimension;
        if (!/^\d+$/.test(raw) || !boundedInt(range).safeParse(value).success) {
          invalidOption(option + " requires an integer from " + range.min + " to " + range.max + ".");
        }
        if (option === "--max-nodes") {
          if (maxNodes !== undefined) invalidOption("Duplicate --max-nodes.");
          maxNodes = value;
        } else {
          if (maxDimension !== undefined) invalidOption("Duplicate --max-dimension.");
          maxDimension = value;
        }
      }
      continue;
    }

    if (arg === "--settle-timeout-ms" || arg.startsWith("--settle-timeout-ms=")) {
      if (settleTimeoutMs !== undefined) invalidOption("Duplicate --settle-timeout-ms.");
      const raw = arg === "--settle-timeout-ms" ? argv[++i] : arg.slice("--settle-timeout-ms=".length);
      if (raw === undefined || !/^\d+$/.test(raw) || !boundedInt(limits.settleTimeoutMs).safeParse(Number(raw)).success) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--settle-timeout-ms" requires an integer between 0 and 10000.',
          retryable: false,
        });
      }
      settleTimeoutMs = Number(raw);
      continue;
    }

    if (arg === "--then-snapshot") {
      thenSnapshot = true;
      continue;
    }

    if (arg === "--compact") {
      uiCompact = true;
      continue;
    }

    if (arg === "--force") {
      scrcpyForceFlag = true;
      continue;
    }

    if (arg === "--path") {
      if (storagePath !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--path" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-") || next.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--path" requires a /sdcard path value.',
          retryable: false,
        });
      }
      storagePath = next;
      i += 1;
      continue;
    }

    if (arg.startsWith("--path=")) {
      if (storagePath !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--path" cannot be specified more than once.',
          retryable: false,
        });
      }
      const value = arg.slice("--path=".length);
      if (value.trim().length === 0) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--path" requires a non-empty /sdcard path value.',
          retryable: false,
        });
      }
      storagePath = value;
      continue;
    }

    if (arg === "--limit") {
      if (storageLimit !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--limit" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Option "--limit" requires an integer value (1-${MAX_STORAGE_LIST_LIMIT}).`,
          retryable: false,
        });
      }
      storageLimit = parseStorageLimit(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--limit=")) {
      if (storageLimit !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--limit" cannot be specified more than once.',
          retryable: false,
        });
      }
      storageLimit = parseStorageLimit(arg.slice("--limit=".length));
      continue;
    }

    if (arg === "--min-size-mb") {
      if (storageMinSizeMb !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--min-size-mb" cannot be specified more than once.',
          retryable: false,
        });
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--min-size-mb" requires a non-negative number.',
          retryable: false,
        });
      }
      storageMinSizeMb = parseStorageMinSizeMb(next);
      i += 1;
      continue;
    }

    if (arg.startsWith("--min-size-mb=")) {
      if (storageMinSizeMb !== undefined) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: 'Option "--min-size-mb" cannot be specified more than once.',
          retryable: false,
        });
      }
      storageMinSizeMb = parseStorageMinSizeMb(arg.slice("--min-size-mb=".length));
      continue;
    }

    if (arg === "--include-android") {
      storageIncludeAndroid = true;
      continue;
    }

    if (arg.startsWith("-")) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`,
        retryable: false,
      });
    }

    if (command === undefined && SUPPORTED_COMMANDS.has(arg)) {
      command = arg as CliCommand;
      continue;
    }

    if (command === "storage") {
      if (storageSubcommand === undefined) {
        if (!STORAGE_SUBCOMMANDS.has(arg)) {
          throw new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Unknown storage subcommand "${arg}". Expected "analyze", "list", "trash", or "move".`,
            retryable: false,
          });
        }
        storageSubcommand = arg as StorageSubcommand;
        continue;
      }
      storagePositionals.push(arg);
      continue;
    }

    if (
      command !== undefined &&
      COMMANDS_WITH_POSITIONAL.has(command) &&
      positionalArg === undefined
    ) {
      positionalArg = arg;
      continue;
    }

    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`,
      retryable: false,
    });
  }

  if (helpRequested) {
    return { kind: "help", json };
  }

  if (command === undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Missing command in arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`,
      retryable: false,
    });
  }

  if (appFilter !== undefined && command !== "apps") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Options "--user", "--system", and "--disabled" are only valid for "palmo apps".',
      retryable: false,
    });
  }

  if (appQuery !== undefined && command !== "apps" && command !== "launch") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--query" is only valid for "palmo apps" and "palmo launch".',
      retryable: false,
    });
  }

  if (command === "storage" && storageSubcommand === undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Command "storage" requires a subcommand ("analyze", "list", "trash", or "move"). Run "palmo --help" for usage.',
      retryable: false,
    });
  }

  const isStorageMutation =
    command === "storage" &&
    (storageSubcommand === "trash" || storageSubcommand === "move");
  const isStorageReadOnly =
    command === "storage" &&
    (storageSubcommand === "analyze" || storageSubcommand === "list");
  const hasDebloatOnlyFlags =
    includeAdvanced || debloatAction !== undefined || debloatPackages.length > 0;

  if (hasDebloatOnlyFlags && command !== "debloat") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Debloat options (--include-advanced, --action, --pkg) are only valid for "palmo debloat".',
      retryable: false,
    });
  }

  if (applyFlag && command !== "debloat" && !isStorageMutation) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Option "--apply" is only valid for "palmo debloat", "palmo storage trash", and "palmo storage move".',
      retryable: false,
    });
  }

  if (dryRunFlag && command !== "debloat" && command !== "apply" && !isStorageMutation) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Option "--dry-run" is only valid for "palmo debloat", "palmo apply", "palmo storage trash", and "palmo storage move".',
      retryable: false,
    });
  }

  if (storagePath !== undefined && !isStorageReadOnly) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--path" is only valid for "palmo storage analyze" and "palmo storage list".',
      retryable: false,
    });
  }

  if (storageLimit !== undefined && !isStorageReadOnly) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--limit" is only valid for "palmo storage analyze" and "palmo storage list".',
      retryable: false,
    });
  }

  if (storageMinSizeMb !== undefined && !(command === "storage" && storageSubcommand === "analyze")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--min-size-mb" is only valid for "palmo storage analyze".',
      retryable: false,
    });
  }

  if (storageIncludeAndroid && !(command === "storage" && storageSubcommand === "analyze")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--include-android" is only valid for "palmo storage analyze".',
      retryable: false,
    });
  }

  if (scrcpyForceFlag && command !== "scrcpy") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--force" is only valid for "palmo scrcpy sync".',
      retryable: false,
    });
  }

  if (applyFlag && dryRunFlag) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Options "--apply" and "--dry-run" cannot be combined.',
      retryable: false,
    });
  }

  const launchSnapshot = command === "launch" && thenSnapshot;
  if (uiMode !== undefined && !UI_COMMANDS.has(command) && !isStorageMutation && !launchSnapshot) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Option "--mode" requires snap, screenshot, act, launch --then-snapshot, storage trash or storage move.',
      retryable: false,
    });
  }

  if ((lockUi || allowUi) && !UI_COMMANDS.has(command) && !launchSnapshot) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'UI guard options require snap, screenshot, act or launch --then-snapshot.',
      retryable: false,
    });
  }

  if (command === "storage") {
    if (isStorageReadOnly && storagePositionals.length > 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Command "storage ${storageSubcommand}" does not accept positional arguments; use --path <path>.`,
        retryable: false,
      });
    }
    if (storageSubcommand === "trash" && storagePositionals.length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message:
          'Command "storage trash" requires at least one <path> argument. Usage: palmo storage trash <path...> [--dry-run | --apply].',
        retryable: false,
      });
    }
    if (storageSubcommand === "move" && storagePositionals.length !== 2) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message:
          'Command "storage move" requires exactly two arguments: <from> <to>. Usage: palmo storage move <from> <to> [--dry-run | --apply].',
        retryable: false,
      });
    }
  }

  if (screenshotOut !== undefined && command !== "screenshot") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--out" is only valid for "palmo screenshot".',
      retryable: false,
    });
  }

  if (uiDriver !== undefined && command !== "act" && command !== "screenshot") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--driver" is only valid for "palmo act" and "palmo screenshot".',
      retryable: false,
    });
  }

  const wantsDelta = delta || uiFormat === "delta";
  const explicitFormat = wantsDelta || uiFormat !== undefined || sinceStateHash !== undefined;
  const hasSnapshotFormatFlag = explicitFormat || uiCompact;
  if ((hasSnapshotFormatFlag || maxNodes !== undefined) && command !== "snap" && command !== "act" && !launchSnapshot) {
    invalidOption("Snapshot options require snap, act or launch --then-snapshot.");
  }
  if (maxDimension !== undefined && command !== "screenshot") invalidOption("--max-dimension requires screenshot.");
  if (uiCompact && uiFormat === "full") invalidOption("Conflicting snapshot formats.");
  if (command === "snap" || command === "act" || command === "launch") {
    const issue = snapshotIssue(command, {
      format: uiCompact || uiFormat === "delta" ? "compact" : uiFormat,
      delta: wantsDelta || undefined, sinceStateHash, thenSnapshot, settleTimeoutMs,
    });
    if (issue) invalidOption(issue);
  }
  if ((thenSnapshot || settleTimeoutMs !== undefined) && command !== "act" && command !== "launch") {
    invalidOption("--then-snapshot and --settle-timeout-ms require launch or act.");
  }
  if (settleTimeoutMs !== undefined && !thenSnapshot) {
    invalidOption("--settle-timeout-ms requires --then-snapshot.");
  }
  const hasActOnlyFlags =
    actActionsJson !== undefined ||
    actActionsFile !== undefined ||
    actExpectedHash !== undefined;
  if (hasActOnlyFlags && command !== "act") {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Action options (--actions, --actions-file, --expected-hash) are only valid for "palmo act".',
      retryable: false,
    });
  }

  if (actActionsJson !== undefined && actActionsFile !== undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Options "--actions" and "--actions-file" are mutually exclusive.',
      retryable: false,
    });
  }

  if (command === "act" && actActionsJson === undefined && actActionsFile === undefined) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Command "act" requires "--actions <json|->" or "--actions-file <path>". Usage: palmo act --actions \'[{"type":"tap","ref":"e1"}]\'.',
      retryable: false,
    });
  }

  if (mcpSetup && command !== "mcp") invalidOption("MCP setup flags require palmo mcp.");
  if (configPath !== undefined && !mcpSetup?.install) invalidOption("--config-path requires --install.");
  if (command === "doctor" && deviceSerial !== undefined) invalidOption("doctor checks all devices.");
  if (command === "mcp") {
    if (deviceSerial !== undefined) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Option "--device" is not applicable to "palmo mcp" (pass "device" per MCP tool call).',
        retryable: false,
      });
    }
    if (json && !mcpSetup) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Option "--json" is not applicable to "palmo mcp" (MCP communicates over JSON-RPC stdio).',
        retryable: false,
      });
    }
  }

  if (command === "uad") {
    if (deviceSerial !== undefined) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Option "--device" is not applicable to "palmo uad sync".',
        retryable: false,
      });
    }
    if (positionalArg !== "sync") {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Command "uad" requires subcommand "sync". Usage: palmo uad sync.',
        retryable: false,
      });
    }
  }

  if (command === "scrcpy") {
    if (deviceSerial !== undefined) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: 'Option "--device" is not applicable to "palmo scrcpy sync".',
        retryable: false,
      });
    }
    if (positionalArg !== "sync") {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message:
          'Command "scrcpy" requires subcommand "sync". Usage: palmo scrcpy sync [--force].',
        retryable: false,
      });
    }
  }

  if (command === "undo" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Command "undo" requires a history <id> argument. Usage: palmo undo <id>.',
      retryable: false,
    });
  }

  if (command === "install" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Command "install" requires an <apk> path argument. Usage: palmo install <apk>.',
      retryable: false,
    });
  }

  if (command === "launch" && (appQuery === undefined ? !positionalArg : positionalArg !== undefined)) {
    invalidOption("launch requires exactly one of <pkg> or --query <text>.");
  }

  if (command === "stop" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Command "stop" requires a <pkg> argument. Usage: palmo stop <pkg>.',
      retryable: false,
    });
  }

  if (command === "open-url" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Command "open-url" requires a <url> argument. Usage: palmo open-url <url>.',
      retryable: false,
    });
  }

  if (command === "apply" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Command "apply" requires a profile <file.yaml> argument. Usage: palmo apply <file.yaml> [--dry-run].',
      retryable: false,
    });
  }

  if (command === "verify" && (positionalArg === undefined || positionalArg.length === 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Command "verify" requires a profile <file.yaml> argument. Usage: palmo verify <file.yaml>.',
      retryable: false,
    });
  }

  const parsedResult: {
    kind: "command";
    command: CliCommand;
    positionalArg?: string;
    storageSubcommand?: StorageSubcommand;
    storagePaths?: readonly string[];
    storagePath?: string;
    storageLimit?: number;
    storageMinSizeMb?: number;
    storageIncludeAndroid?: boolean;
    storageApply?: boolean;
    storageMode?: GuardMode;
    deviceSerial?: string;
    appFilter?: AppListFilter;
    appQuery?: string;
    debloatApply?: boolean;
    debloatIncludeAdvanced?: boolean;
    debloatAction?: DebloatAction;
    debloatPackages?: readonly string[];
    profileDryRun?: boolean;
    scrcpyForce?: boolean;
    uiMode?: GuardMode;
    uiDriver?: UiDriver;
    uiCompact?: boolean;
    mcpSetup?: NonNullable<ParsedCliArgs["mcpSetup"]>;
    delta?: boolean;
    sinceStateHash?: string;
    maxNodes?: number;
    maxDimension?: number;
    lockUi?: boolean;
    allowUi?: boolean;
    screenshotOut?: string;
    actActionsJson?: string;
    actActionsFile?: string;
    actExpectedHash?: string;
    thenSnapshot?: boolean;
    settleTimeoutMs?: number;
    json: boolean;
  } = { kind: "command", command, json: json || explicitFormat };

  if (positionalArg !== undefined) {
    parsedResult.positionalArg = positionalArg;
  }
  if (command === "storage" && storageSubcommand !== undefined) {
    parsedResult.storageSubcommand = storageSubcommand;
    if (storagePositionals.length > 0) {
      parsedResult.storagePaths = storagePositionals;
    }
    if (storagePath !== undefined) {
      parsedResult.storagePath = storagePath;
    }
    if (storageLimit !== undefined) {
      parsedResult.storageLimit = storageLimit;
    }
    if (storageMinSizeMb !== undefined) {
      parsedResult.storageMinSizeMb = storageMinSizeMb;
    }
    if (storageIncludeAndroid) {
      parsedResult.storageIncludeAndroid = true;
    }
    if (isStorageMutation) {
      parsedResult.storageApply = applyFlag;
      parsedResult.storageMode = uiMode ?? "strict";
    }
  }
  if (deviceSerial !== undefined) {
    parsedResult.deviceSerial = deviceSerial;
  }
  if (appFilter !== undefined) {
    parsedResult.appFilter = appFilter;
  }
  if (appQuery !== undefined) {
    parsedResult.appQuery = appQuery;
  }
  if (command === "debloat") {
    parsedResult.debloatApply = applyFlag;
    parsedResult.debloatIncludeAdvanced = includeAdvanced;
    if (debloatAction !== undefined) {
      parsedResult.debloatAction = debloatAction;
    }
    if (debloatPackages.length > 0) {
      parsedResult.debloatPackages = debloatPackages;
    }
  }
  if (command === "apply") {
    parsedResult.profileDryRun = dryRunFlag;
  }
  if (command === "scrcpy") {
    parsedResult.scrcpyForce = scrcpyForceFlag;
  }
  if (UI_COMMANDS.has(command) || launchSnapshot) {
    parsedResult.uiMode = uiMode ?? "strict";
    parsedResult.lockUi = lockUi;
    parsedResult.allowUi = allowUi;
  }
  if ((command === "act" || command === "screenshot") && uiDriver !== undefined) {
    parsedResult.uiDriver = uiDriver;
  }
  if (uiCompact || uiFormat === "compact" || (launchSnapshot && !explicitFormat)) parsedResult.uiCompact = true;
  if (mcpSetup) parsedResult.mcpSetup = { ...mcpSetup, ...(configPath ? { configPath } : {}) };
  if (wantsDelta) parsedResult.delta = true;
  if (sinceStateHash !== undefined) parsedResult.sinceStateHash = sinceStateHash;
  if (maxNodes !== undefined) parsedResult.maxNodes = maxNodes;
  if (maxDimension !== undefined) parsedResult.maxDimension = maxDimension;
  if (command === "screenshot" && screenshotOut !== undefined) {
    parsedResult.screenshotOut = screenshotOut;
  }
  if (command === "act") {
    if (actActionsJson !== undefined) {
      parsedResult.actActionsJson = actActionsJson;
    }
    if (actActionsFile !== undefined) {
      parsedResult.actActionsFile = actActionsFile;
    }
    if (actExpectedHash !== undefined) {
      parsedResult.actExpectedHash = actExpectedHash;
    }
  }
  if (command === "act" || command === "launch") {
    parsedResult.thenSnapshot = thenSnapshot;
    if (settleTimeoutMs !== undefined) {
      parsedResult.settleTimeoutMs = settleTimeoutMs;
    }
  }
  return parsedResult;
}

function decodeStrictUtf8(bytes: Uint8Array, sourceLabel: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UTF-8 encoding in ${sourceLabel}: ${detail}`,
      retryable: false,
    });
  }
}

export async function readStdinUtf8(
  maxBytes: number,
  stream: StdinLikeStream = process.stdin,
): Promise<string> {
  if (stream.isTTY === true) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--actions -" requires piped or redirected stdin (stdin is a TTY).',
      retryable: false,
    });
  }
  if (stream.readableEnded === true) {
    return "";
  }

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("close", onClose);
      stream.off("error", onError);
    };

    const fail = (error: PalmoError, destroyStream: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      chunks.length = 0;
      stream.pause();
      if (destroyStream && typeof stream.destroy === "function") {
        stream.destroy();
      }
      rejectPromise(error);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const chunkBytes =
        typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
      if (totalBytes + chunkBytes > maxBytes) {
        fail(
          new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Actions payload from stdin exceeds the ${maxBytes}-byte limit.`,
            retryable: false,
          }),
          true,
        );
        return;
      }
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.byteLength;
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        resolvePromise(
          decodeStrictUtf8(Buffer.concat(chunks, totalBytes), '"--actions -" (stdin)'),
        );
      } catch (error) {
        rejectPromise(error);
      }
    };

    const onClose = (): void => {
      if (settled) {
        return;
      }
      fail(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: "Actions stdin stream closed before reaching end of input.",
          retryable: false,
        }),
        false,
      );
    };

    const onError = (error: Error): void => {
      fail(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Failed to read actions JSON from stdin: ${error.message}`,
          retryable: false,
        }),
        true,
      );
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("close", onClose);
    stream.on("error", onError);
    stream.resume();
  });
}

const DEFAULT_ACTIONS_FILE_FS_OPS: ActionsFileFsOps = {
  lstat: (targetPath, opts) => lstat(targetPath, opts),
  readlink: (targetPath) => readlink(targetPath),
  open: (targetPath, flags) => open(targetPath, flags),
};

const DARWIN_SYSTEM_ROOT_SYMLINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

interface AncestorIdentity {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly allowDarwinSystemLink: boolean;
}

async function isAllowedDarwinSystemSymlink(
  ancestorPath: string,
  fsOps: ActionsFileFsOps,
): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = DARWIN_SYSTEM_ROOT_SYMLINKS[ancestorPath];
  if (expectedTarget === undefined) {
    return false;
  }
  try {
    const actualTarget = await fsOps.readlink(ancestorPath);
    return actualTarget === expectedTarget || actualTarget === `/${expectedTarget}`;
  } catch {
    return false;
  }
}

async function assertNoSymlinkAncestors(
  resolvedPath: string,
  fsOps: ActionsFileFsOps,
): Promise<readonly AncestorIdentity[]> {
  const ancestors: string[] = [];
  let current = dirname(resolvedPath);
  while (true) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    ancestors.push(current);
    current = parent;
  }
  ancestors.reverse();

  const identities: AncestorIdentity[] = [];
  for (const ancestorPath of ancestors) {
    let stats: BigIntStats;
    try {
      stats = await fsOps.lstat(ancestorPath, { bigint: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Cannot inspect actions file ancestor "${ancestorPath}": ${detail}`,
        retryable: false,
      });
    }

    if (stats.isSymbolicLink()) {
      const allowedDarwin = await isAllowedDarwinSystemSymlink(ancestorPath, fsOps);
      if (!allowedDarwin) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Refusing to read "--actions-file" through symlink ancestor "${ancestorPath}".`,
          retryable: false,
        });
      }
      if (stats.ino === 0n) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Cannot verify identity of actions file ancestor "${ancestorPath}".`,
          retryable: false,
        });
      }
      identities.push({
        path: ancestorPath,
        dev: stats.dev,
        ino: stats.ino,
        allowDarwinSystemLink: true,
      });
      continue;
    }

    if (!stats.isDirectory()) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file ancestor is not a directory: "${ancestorPath}".`,
        retryable: false,
      });
    }

    if (stats.ino === 0n) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Cannot verify identity of actions file ancestor "${ancestorPath}".`,
        retryable: false,
      });
    }

    identities.push({
      path: ancestorPath,
      dev: stats.dev,
      ino: stats.ino,
      allowDarwinSystemLink: false,
    });
  }

  return identities;
}

export async function readActionsFileUtf8(
  filePath: string,
  maxBytes: number,
  fsOps: ActionsFileFsOps = DEFAULT_ACTIONS_FILE_FS_OPS,
): Promise<string> {
  if (filePath.trim().length === 0 || filePath.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: 'Option "--actions-file" requires a valid file path without NUL bytes.',
      retryable: false,
    });
  }

  const resolvedPath = resolve(filePath);
  const ancestorIdentities = await assertNoSymlinkAncestors(resolvedPath, fsOps);

  let linkStats: BigIntStats;
  try {
    linkStats = await fsOps.lstat(resolvedPath, { bigint: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Cannot read actions file "${resolvedPath}": ${detail}`,
      retryable: false,
    });
  }

  if (linkStats.isSymbolicLink()) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Refusing to read symlink for "--actions-file": "${resolvedPath}".`,
      retryable: false,
    });
  }

  if (!linkStats.isFile()) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Actions file path is not a regular file: "${resolvedPath}".`,
      retryable: false,
    });
  }

  if (linkStats.ino === 0n) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Cannot verify file identity for actions file "${resolvedPath}".`,
      retryable: false,
    });
  }

  const maxBytesBigInt = BigInt(maxBytes);
  if (linkStats.size > maxBytesBigInt) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
      retryable: false,
    });
  }

  const noFollowFlag =
    typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlockFlag =
    typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  let handle: Pick<FileHandle, "stat" | "read" | "close"> | undefined;
  let primaryError: unknown;
  let contentResult: string | undefined;

  try {
    handle = await fsOps.open(resolvedPath, fsConstants.O_RDONLY | noFollowFlag | nonBlockFlag);
    const fileStats = await handle.stat({ bigint: true });
    if (!fileStats.isFile()) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file path is not a regular file: "${resolvedPath}".`,
        retryable: false,
      });
    }
    if (
      fileStats.ino === 0n ||
      fileStats.ino !== linkStats.ino ||
      fileStats.dev !== linkStats.dev
    ) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" changed or has unverifiable identity while opening.`,
        retryable: false,
      });
    }
    if (fileStats.size > maxBytesBigInt) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
        retryable: false,
      });
    }

    // Re-verify ancestors after open to catch intermediate directory swap races.
    for (const expected of ancestorIdentities) {
      const currentAncestorStats = await fsOps.lstat(expected.path, { bigint: true });
      if (
        (!expected.allowDarwinSystemLink &&
          (currentAncestorStats.isSymbolicLink() || !currentAncestorStats.isDirectory())) ||
        currentAncestorStats.ino === 0n ||
        currentAncestorStats.ino !== expected.ino ||
        currentAncestorStats.dev !== expected.dev
      ) {
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Actions file ancestor "${expected.path}" changed while opening.`,
          retryable: false,
        });
      }
    }

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalBytes = 0;
    while (totalBytes < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        totalBytes,
        buffer.length - totalBytes,
        null,
      );
      if (bytesRead === 0) {
        break;
      }
      totalBytes += bytesRead;
    }

    if (totalBytes > maxBytes) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" exceeds the ${maxBytes}-byte limit.`,
        retryable: false,
      });
    }

    const content = decodeStrictUtf8(
      buffer.subarray(0, totalBytes),
      `actions file "${resolvedPath}"`,
    );
    if (content.trim().length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Actions file "${resolvedPath}" is empty.`,
        retryable: false,
      });
    }

    contentResult = content;
  } catch (error) {
    primaryError =
      error instanceof PalmoError
        ? error
        : new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Cannot read actions file "${resolvedPath}": ${
              error instanceof Error ? error.message : String(error)
            }`,
            retryable: false,
          });
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (closeError) {
        if (primaryError === undefined) {
          const detail = closeError instanceof Error ? closeError.message : String(closeError);
          primaryError = new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Failed to close actions file "${resolvedPath}": ${detail}`,
            retryable: false,
          });
        }
      }
    }
  }

  if (primaryError !== undefined) {
    throw primaryError;
  }
  return contentResult ?? "";
}

function formatErrorResult(error: unknown, json: boolean): CliResult {
  const palmoError =
    error instanceof PalmoError
      ? error
      : new PalmoError({
          code: "INTERNAL_ERROR",
          message: error instanceof Error ? error.message : String(error),
          retryable: false,
        });

  if (json) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${JSON.stringify({ error: palmoError.toJSON() }, null, 2)}\n`,
    };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Error [${palmoError.code}]: ${palmoError.message}\n`,
  };
}

function formatDevicesText(devices: readonly EnrichedDeviceSummary[]): string {
  if (devices.length === 0) {
    return "No Android devices connected.\n";
  }

  const lines = devices.map((device) => {
    const model = device.model ?? "unknown";
    const android =
      device.androidVersion !== null
        ? device.sdkInt !== null
          ? `Android ${device.androidVersion} (SDK ${device.sdkInt})`
          : `Android ${device.androidVersion}`
        : "Android unknown";
    return `${device.serial}  [${device.state}]  ${model}  oem=${device.oem}  ${android}`;
  });

  return `${lines.join("\n")}\n`;
}

function formatDisplayText(display: DeviceInfo["display"]): string {
  if (display.active === null) {
    return "unknown";
  }
  const active = `${display.active.width}x${display.active.height}`;
  if (display.override !== null && display.physical !== null) {
    return `${active} (override; physical ${display.physical.width}x${display.physical.height})`;
  }
  return active;
}

function formatBatteryText(battery: DeviceInfo["battery"]): string {
  const level = battery.level !== null ? `${battery.level}%` : "unknown%";
  const temp = battery.temperatureC !== null ? `${battery.temperatureC.toFixed(1)}C` : "n/a";
  return `${level} (${battery.status}, plugged=${battery.plugged}, temp=${temp})`;
}

function formatStorageText(storage: DeviceInfo["storage"]): string {
  if (storage === null) {
    return "unavailable";
  }
  return `${storage.mountPoint}: ${storage.usedMb}/${storage.totalMb} MB (${storage.usedPercent}%), ${storage.availableMb} MB free`;
}

function formatDeviceInfoText(info: DeviceInfo): string {
  const android =
    info.sdkInt !== null
      ? `${info.androidVersion} (SDK ${info.sdkInt})`
      : info.androidVersion;

  return [
    `Device:   ${info.serial} (${info.state})`,
    `Model:    ${info.manufacturer} ${info.model}`,
    `OEM:      ${info.oem}`,
    `Android:  ${android}`,
    `Battery:  ${formatBatteryText(info.battery)}`,
    `Display:  ${formatDisplayText(info.display)}`,
    `Storage:  ${formatStorageText(info.storage)}`,
    "",
  ].join("\n");
}

function formatDurationMs(durationMs: number | null): string {
  if (durationMs === null) {
    return "n/a";
  }
  if (durationMs < 1_000) {
    return `${durationMs}ms`;
  }
  const totalSec = Math.floor(durationMs / 1_000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins === 0) {
    return `${secs}s`;
  }
  return `${mins}m${secs}s`;
}

function formatDeviceDiagText(diag: DeviceDiag): string {
  const memoryText =
    diag.memory !== null
      ? `${diag.memory.usedMb}/${diag.memory.totalMb} MB (${diag.memory.usedPercent}%), available=${diag.memory.availableMb} MB, free=${diag.memory.freeMb} MB`
      : "unavailable";

  const lines: string[] = [
    `Device:    ${diag.serial} (${diag.model}, oem=${diag.oem})`,
    `Battery:   ${formatBatteryText(diag.battery)}`,
    `Power:     wakefulness=${diag.power.wakefulness ?? "unknown"}, activeWakelocks=${diag.power.activeWakelockCount}`,
  ];

  if (diag.power.topWakelocks.length > 0) {
    for (const wl of diag.power.topWakelocks) {
      lines.push(
        `  - ${wl.type} '${wl.tag}' (uid=${wl.uid ?? "?"}, pid=${wl.pid ?? "?"}, held=${formatDurationMs(wl.acquiredMs)})`,
      );
    }
  }

  lines.push(`Memory:    ${memoryText}`);
  lines.push(`Storage:   ${formatStorageText(diag.storage)}`);
  lines.push("");

  return lines.join("\n");
}

function formatAppsText(result: ListAppsResult): string {
  const queryPart = result.query !== undefined ? `, query=${JSON.stringify(result.query)}` : "";
  if (result.count === 0) {
    return `No packages found on ${result.serial} (filter=${result.filter}${queryPart}).\n`;
  }

  const lines: string[] = [
    `Apps on ${result.serial} (filter=${result.filter}${queryPart}, count=${result.count}):`,
  ];

  for (const app of result.apps) {
    const scope = app.isSystemPath ? "system" : "user";
    const location = app.codePath !== null ? `  ${app.codePath}` : "";
    lines.push(`  ${app.packageName}  [${scope}]${location}`);
  }

  lines.push("");
  return lines.join("\n");
}

function formatInstallText(result: InstallAppResult): string {
  return [
    `Installed: ${result.apkPath} (${result.sizeBytes} bytes)`,
    `Device:    ${result.serial}`,
    `Result:    ${result.output}`,
    "",
  ].join("\n");
}

function formatLaunchText(result: LaunchAppResult): string {
  return `Launched: ${result.packageName} (${result.component}) on ${result.serial}\n`;
}

function formatStopText(result: StopAppResult): string {
  return `Stopped: ${result.packageName} on ${result.serial}\n`;
}

function formatOpenUrlText(result: OpenUrlResult): string {
  return `Opened: ${result.url} on ${result.serial}\n`;
}

function formatUadSyncText(result: SyncUadCatalogResult): string {
  return [
    `Synced UAD-ng catalog: ${result.packageCount} packages`,
    `Path:      ${result.path}`,
    `Tiers:     Recommended=${result.tierCounts.Recommended}, Advanced=${result.tierCounts.Advanced}, Expert=${result.tierCounts.Expert}, Unsafe=${result.tierCounts.Unsafe}`,
    `SyncedAt:  ${result.syncedAt}`,
    "",
  ].join("\n");
}

function formatScrcpySyncText(result: SyncScrcpyServerResult): string {
  const statusLine = result.alreadyUpToDate
    ? `scrcpy-server v${result.version} is already up to date (SHA-256 verified)`
    : `Synced scrcpy-server v${result.version} (SHA-256 verified)`;
  return [
    statusLine,
    `Path:      ${result.path}`,
    `Size:      ${result.sizeBytes} bytes`,
    `SHA-256:   ${result.sha256}`,
    `SyncedAt:  ${result.syncedAt}`,
    "",
  ].join("\n");
}

function formatDebloatText(result: DebloatResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no changes applied; pass --apply to execute)"
    : result.historyId !== null
      ? `APPLIED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to revert)`
      : "APPLIED (no changes needed)";

  const lines: string[] = [
    `Debloat:   ${modeLabel}`,
    `Device:    ${result.serial} (oem=${result.oem})`,
    `Action:    ${result.action} (includeAdvanced=${String(result.includeAdvanced)})`,
    `Summary:   planned=${result.planned.length}, applied=${result.applied.length}, blocked=${result.blocked.length}, skipped=${result.skipped.length}`,
  ];

  if (result.dryRun && result.planned.length > 0) {
    lines.push("Planned:");
    for (const item of result.planned) {
      lines.push(`  - [${item.tier}] ${item.packageName} (${item.action})`);
    }
  }

  if (!result.dryRun && result.applied.length > 0) {
    lines.push("Applied:");
    for (const item of result.applied) {
      lines.push(`  - [${item.tier}] ${item.packageName} -> ${item.command}`);
    }
  }

  if (result.blocked.length > 0) {
    lines.push("Blocked:");
    for (const item of result.blocked) {
      lines.push(`  - [${item.reason}] ${item.packageName} (tier=${item.tier})`);
    }
  }

  if (result.skipped.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skipped) {
      lines.push(`  - [${item.reason}] ${item.packageName} (tier=${item.tier})`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatUndoText(result: UndoResult): string {
  const lines: string[] = [
    `Undone:   ${result.id} (serial=${result.serial}, source=${result.source})`,
    `UndoneAt: ${result.undoneAt}`,
    `Steps:    ${result.revertedCount} reverted, ${result.skippedCount} skipped`,
  ];

  for (const step of result.steps) {
    if (step.status === "skipped") {
      lines.push(`  - [skipped] ${step.entry.type}`);
    } else {
      lines.push(`  - [reverted] ${step.command ?? step.entry.type}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatApplyProfileText(result: ApplyProfileResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no changes applied)"
    : result.historyId !== null
      ? `APPLIED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to revert)`
      : "APPLIED (already compliant; no changes needed)";

  const lines: string[] = [
    `Profile:   ${result.profileName} (guardMode=${result.guardMode})`,
    `Mode:      ${modeLabel}`,
    `Device:    ${result.serial}`,
    `Summary:   planned=${result.planned.length}, applied=${result.applied.length}, skippedNoop=${result.skippedNoop.length}`,
  ];

  if (result.dryRun && result.planned.length > 0) {
    lines.push("Planned:");
    for (const item of result.planned) {
      const currentLabel = item.current === null ? "unset" : JSON.stringify(item.current);
      lines.push(
        `  - [${item.kind}] ${item.target}: ${currentLabel} -> ${JSON.stringify(item.desired)}`,
      );
    }
  }

  if (!result.dryRun && result.applied.length > 0) {
    lines.push("Applied:");
    for (const item of result.applied) {
      lines.push(`  - [${item.kind}] ${item.target} -> ${item.command}`);
    }
  }

  if (result.skippedNoop.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skippedNoop) {
      lines.push(`  - [${item.reason}] ${item.target}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatVerifyProfileText(result: VerifyProfileResult): string {
  const statusLabel = result.compliant
    ? "COMPLIANT (0 drifts)"
    : `DRIFT (${result.driftCount} drift${result.driftCount === 1 ? "" : "s"})`;

  const lines: string[] = [
    `Profile:   ${result.profileName} (guardMode=${result.guardMode})`,
    `Device:    ${result.serial}`,
    `Status:    ${statusLabel}`,
  ];

  if (result.drifts.length > 0) {
    lines.push("Drifts:");
    for (const drift of result.drifts) {
      lines.push(`  - [${drift.kind}] ${drift.target}: ${drift.message}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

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

function buildCliUiGuardOptions(
  parsed: ParsedCliArgs,
  env?: NodeJS.ProcessEnv,
): UiGuardOptions {
  const guardOptions: {
    mode: GuardMode;
    lockUiByDefault?: boolean;
    allowUi?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {
    mode: parsed.uiMode ?? "strict",
  };
  if (parsed.lockUi === true) {
    guardOptions.lockUiByDefault = true;
  }
  if (parsed.allowUi === true) {
    guardOptions.allowUi = true;
  }
  if (env !== undefined) {
    guardOptions.env = env;
  }
  return guardOptions;
}

function formatCliSnapshot(snapshot: UiSnapshot, parsed: ParsedCliArgs, cache: UiSnapshotCache, base = parsed.sinceStateHash) {
  if (parsed.delta) {
    if (base === undefined) return { ...formatCompactUiSnapshot(snapshot), deltaFallback: "cache_miss" };
    return formatUiSnapshotWithDelta(snapshot, {
      cache,
      sinceStateHash: base,
      guardMode: parsed.uiMode ?? "strict",
      ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
    });
  }
  return parsed.uiCompact ? formatCompactUiSnapshot(snapshot) : snapshot;
}

function formatUiSnapshotText(snapshot: UiSnapshot): string {
  const truncatedNote = snapshot.truncated ? ", truncated" : "";
  const lines: string[] = [
    `Snapshot: ${snapshot.serial}  hash=${snapshot.stateHash}  elements=${snapshot.elementCount} (total=${snapshot.totalNodes}${truncatedNote})`,
  ];

  for (const el of snapshot.elements) {
    const parts: string[] = [`  ${el.ref}`, `[${el.class || "Node"}]`];
    if (el.text.length > 0) {
      parts.push(JSON.stringify(el.text));
    }
    if (el.contentDesc.length > 0) {
      parts.push(`desc=${JSON.stringify(el.contentDesc)}`);
    }
    if (el.resourceId.length > 0) {
      parts.push(`id=${el.resourceId}`);
    }
    parts.push(`center=(${el.center.x},${el.center.y})`);

    const flags: string[] = [];
    if (el.clickable) flags.push("clickable");
    if (el.editable) flags.push("editable");
    if (el.scrollable) flags.push("scrollable");
    if (el.checkable) flags.push(el.checked ? "checked" : "checkable");
    if (el.focused) flags.push("focused");
    if (!el.enabled) flags.push("disabled");
    if (flags.length > 0) {
      parts.push(`flags=${flags.join(",")}`);
    }

    lines.push(parts.join("  "));
  }

  lines.push("");
  return lines.join("\n");
}

function formatScreenshotText(result: ScreenshotResult): string {
  const dims = result.resized
    ? `${result.width}x${result.height} (resized from ${result.originalWidth}x${result.originalHeight})`
    : `${result.width}x${result.height}`;
  const outputDesc =
    result.outputPath ??
    "(in-memory; pass --out <file.png> to save or --json for base64)";

  return [
    `Screenshot: ${result.serial}  driver=${result.driver}  ${result.byteLength} bytes  ${dims}  sha256=${result.sha256.slice(0, 16)}`,
    `Output:     ${outputDesc}`,
    "",
  ].join("\n");
}

function formatUiActionsText(result: RunUiActionsResult): string {
  const hashSuffix =
    result.initialStateHash !== null ? ` (initialHash=${result.initialStateHash})` : "";
  const lines: string[] = [
    `Actions:  ${result.executedCount} executed on ${result.serial} [driver=${result.driver}]${hashSuffix}`,
  ];

  for (const step of result.steps) {
    if (step.type === "wait" || step.type === "waitSettle") {
      lines.push(`  ${step.index + 1}. [${step.type}] ${String(step.waitMs ?? 0)}ms`);
    } else {
      const refPart = step.ref !== undefined ? ` ref=${step.ref}` : "";
      lines.push(`  ${step.index + 1}. [${step.type}]${refPart} -> ${step.command ?? ""}`);
    }
  }

  if (result.snapshot !== undefined) {
    lines.push("");
    lines.push(formatUiSnapshotText(result.snapshot).trimEnd());
  }

  lines.push("");
  return lines.join("\n");
}

export async function runCli(
  argv: readonly string[],
  deps: CliDependencies = {},
): Promise<CliResult> {
  const jsonRequested = argv.includes("--json");

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    return formatErrorResult(error, jsonRequested);
  }

  if (parsed.kind === "help") {
    return {
      exitCode: 0,
      stdout: formatHelpText(),
      stderr: "",
    };
  }

  if (parsed.kind === "version") {
    return {
      exitCode: 0,
      stdout: `${getPackageVersion()}\n`,
      stderr: "",
    };
  }

  if (parsed.mcpSetup) {
    const { client, install, configPath } = parsed.mcpSetup;
    try {
      const result = install ? await installMcp(client, configPath) : { client, config: printConfig(client) };
      const output = parsed.json ? JSON.stringify(result) : "config" in result ? result.config
        : (result.changed ? "Installed " : "Already configured ") + result.path + (result.backup ? "\nBackup: " + result.backup : "");
      return { exitCode: 0, stdout: output + "\n", stderr: "" };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  if (parsed.command === "mcp") {
    try {
      const runner = deps.runMcpServer ?? runStdioMcpServer;
      const mcpOpts: {
        createTransport?: () => AdbTransport;
        createScrcpyManager?: () => ScrcpySessionManager;
        createUiDaemonManager?: () => UiDaemonManager;
        snapshotCache?: UiSnapshotCache;
        dataDir?: string;
        env?: NodeJS.ProcessEnv;
        fetchImpl?: typeof fetch;
      } = {};
      if (deps.createTransport !== undefined) {
        mcpOpts.createTransport = deps.createTransport;
      }
      if (deps.createScrcpyManager !== undefined) {
        mcpOpts.createScrcpyManager = deps.createScrcpyManager;
      }
      if (deps.createUiDaemonManager !== undefined) mcpOpts.createUiDaemonManager = deps.createUiDaemonManager;
      if (deps.snapshotCache !== undefined) mcpOpts.snapshotCache = deps.snapshotCache;
      if (deps.dataDir !== undefined) {
        mcpOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        mcpOpts.env = deps.env;
      }
      if (deps.fetchImpl !== undefined) {
        mcpOpts.fetchImpl = deps.fetchImpl;
      }
      await runner(mcpOpts as RunStdioMcpServerOptions);
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, false);
    }
  }

  if (parsed.command === "uad") {
    try {
      const syncOpts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {};
      if (deps.fetchImpl !== undefined) {
        syncOpts.fetchImpl = deps.fetchImpl;
      }
      if (deps.env !== undefined) {
        syncOpts.env = deps.env;
      }
      const result = await syncUadCatalog(deps.dataDir, syncOpts as SyncUadCatalogOptions);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatUadSyncText(result),
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  if (parsed.command === "scrcpy") {
    try {
      const syncOpts: {
        dataDir?: string;
        env?: NodeJS.ProcessEnv;
        force?: boolean;
        fetchImpl?: typeof fetch;
        expectedSha256?: string;
      } = {};
      if (deps.dataDir !== undefined) {
        syncOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        syncOpts.env = deps.env;
      }
      if (parsed.scrcpyForce === true) {
        syncOpts.force = true;
      }
      if (deps.fetchImpl !== undefined) {
        syncOpts.fetchImpl = deps.fetchImpl;
      }
      if (deps.scrcpyExpectedSha256 !== undefined) {
        syncOpts.expectedSha256 = deps.scrcpyExpectedSha256;
      }
      const result = await syncScrcpyServer(syncOpts as SyncScrcpyServerOptions);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatScrcpySyncText(result),
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  const createTransport = deps.createTransport ?? (() => new TangoAdbTransport());
  const createScrcpyManager =
    deps.createScrcpyManager ??
    (() => {
      const managerOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        managerOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        managerOpts.env = deps.env;
      }
      return new ScrcpySessionManager(managerOpts);
    });
  const createUiDaemonManager =
    deps.createUiDaemonManager ??
    (() => {
      const daemonOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        daemonOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        daemonOpts.env = deps.env;
      }
      return new UiDaemonManager(daemonOpts);
    });
  let transport: AdbTransport | undefined;
  let scrcpyManager: ScrcpySessionManager | undefined;
  let uiDaemonManager: UiDaemonManager | undefined;
  const snapshotCache = deps.snapshotCache ?? new UiSnapshotCache();

  try {
    if (parsed.command === "debloat") {
      const catalog = await loadUadCatalog(deps.dataDir, deps.env);
      const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        storeOptions.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        storeOptions.env = deps.env;
      }
      const store = new HistoryStore(storeOptions);

      const debloatOptions: {
        serial?: string;
        dryRun: boolean;
        includeAdvanced: boolean;
        action?: DebloatAction;
        packages?: readonly string[];
        env?: NodeJS.ProcessEnv;
      } = {
        dryRun: parsed.debloatApply !== true,
        includeAdvanced: parsed.debloatIncludeAdvanced === true,
      };
      if (parsed.deviceSerial !== undefined) {
        debloatOptions.serial = parsed.deviceSerial;
      }
      if (parsed.debloatAction !== undefined) {
        debloatOptions.action = parsed.debloatAction;
      }
      if (parsed.debloatPackages !== undefined) {
        debloatOptions.packages = parsed.debloatPackages;
      }
      if (deps.env !== undefined) {
        debloatOptions.env = deps.env;
      }

      transport = createTransport();
      const result = await runDebloat(
        transport,
        catalog,
        store,
        debloatOptions as RunDebloatOptions,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatDebloatText(result),
        stderr: "",
      };
    }

    if (parsed.command === "apply") {
      const profile = await loadProfile(parsed.positionalArg ?? "");
      const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        storeOptions.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        storeOptions.env = deps.env;
      }
      const store = new HistoryStore(storeOptions);

      const applyOptions: { serial?: string; dryRun: boolean; env?: NodeJS.ProcessEnv } = {
        dryRun: parsed.profileDryRun === true,
      };
      if (parsed.deviceSerial !== undefined) {
        applyOptions.serial = parsed.deviceSerial;
      }
      if (deps.env !== undefined) {
        applyOptions.env = deps.env;
      }

      transport = createTransport();
      const result = await applyProfile(
        transport,
        profile,
        store,
        applyOptions as ApplyProfileOptions,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatApplyProfileText(result),
        stderr: "",
      };
    }

    if (parsed.command === "verify") {
      const profile = await loadProfile(parsed.positionalArg ?? "");
      const verifyOptions: { serial?: string; env?: NodeJS.ProcessEnv } = {};
      if (parsed.deviceSerial !== undefined) {
        verifyOptions.serial = parsed.deviceSerial;
      }
      if (deps.env !== undefined) {
        verifyOptions.env = deps.env;
      }

      transport = createTransport();
      const result = await verifyProfile(
        transport,
        profile,
        verifyOptions as VerifyProfileOptions,
      );
      return {
        exitCode: result.compliant ? 0 : 1,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatVerifyProfileText(result),
        stderr: "",
      };
    }

    if (parsed.command === "act") {
      let rawActionsJson: string;
      let actionsSourceLabel: string;

      if (parsed.actActionsFile !== undefined) {
        actionsSourceLabel = '"--actions-file"';
        rawActionsJson = await readActionsFileUtf8(
          parsed.actActionsFile,
          MAX_ACT_ACTIONS_BYTES,
        );
      } else if (parsed.actActionsJson === "-") {
        actionsSourceLabel = '"--actions -" (stdin)';
        const stdinReader = deps.readStdin ?? readStdinUtf8;
        try {
          rawActionsJson = await stdinReader(MAX_ACT_ACTIONS_BYTES);
        } catch (error) {
          if (error instanceof PalmoError) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          throw new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Failed to read actions JSON from stdin: ${detail}`,
            retryable: false,
          });
        }
        if (Buffer.byteLength(rawActionsJson, "utf8") > MAX_ACT_ACTIONS_BYTES) {
          throw new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: `Actions payload from stdin exceeds the ${MAX_ACT_ACTIONS_BYTES}-byte limit.`,
            retryable: false,
          });
        }
        if (rawActionsJson.trim().length === 0) {
          throw new PalmoError({
            code: "INVALID_ARGUMENTS",
            message: 'Option "--actions -" received an empty stdin payload.',
            retryable: false,
          });
        }
      } else {
        actionsSourceLabel = '"--actions"';
        rawActionsJson = parsed.actActionsJson ?? "";
      }

      let parsedActions: unknown;
      try {
        parsedActions = JSON.parse(rawActionsJson);
      } catch {
        // V8 parse errors quote the payload, which may contain text meant for a "type" action.
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid JSON in ${actionsSourceLabel}: expected a JSON array of UI actions (payload redacted).`,
          retryable: false,
        });
      }

      const validatedActions = UiActionBatchSchema.safeParse(parsedActions);
      if (!validatedActions.success) {
        const detail = validatedActions.error.issues
          .map((issue) => {
            const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "actions";
            return `${pathLabel}: ${issue.message}`;
          })
          .join("; ");
        throw new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid UI actions: ${detail}`,
          retryable: false,
        });
      }

      scrcpyManager = createScrcpyManager();
      uiDaemonManager = createUiDaemonManager();
      const actOpts: {
        actions: readonly UiActionInput[];
        expectedStateHash?: string;
        thenSnapshot?: boolean;
        settleTimeoutMs?: number;
        guardOptions: UiGuardOptions;
        driver?: UiDriver;
        scrcpyManager: ScrcpySessionManager;
        uiDaemonManager: UiDaemonManager;
        maxNodes?: number;
        snapshotCache: UiSnapshotCache;
        env?: NodeJS.ProcessEnv;
      } = {
        actions: parsedActions as readonly UiActionInput[],
        guardOptions: buildCliUiGuardOptions(parsed, deps.env),
        scrcpyManager,
        uiDaemonManager,
        snapshotCache,
        ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
      };
      if (deps.env !== undefined) {
        actOpts.env = deps.env;
      }
      if (parsed.actExpectedHash !== undefined) {
        actOpts.expectedStateHash = parsed.actExpectedHash;
      }
      if (parsed.thenSnapshot === true) {
        actOpts.thenSnapshot = true;
      }
      if (parsed.settleTimeoutMs !== undefined) {
        actOpts.settleTimeoutMs = parsed.settleTimeoutMs;
      }
      if (parsed.uiDriver !== undefined) {
        actOpts.driver = parsed.uiDriver;
      }

      transport = createTransport();
      let serial = parsed.deviceSerial;
      let base = parsed.sinceStateHash ?? parsed.actExpectedHash;
      if (parsed.delta && base === undefined) {
        serial = (await resolveDevice(transport, serial, deps.env)).serial;
        base = snapshotCache.getHistory(serial, parsed.maxNodes ?? limits.maxNodes.default, parsed.uiMode ?? "strict")[0]?.snapshot.stateHash;
      }
      const result = await runUiActions(
        transport,
        serial,
        actOpts as RunUiActionsOptions,
      );
      const jsonOutput =
        result.snapshot !== undefined
          ? { ...result, snapshot: formatCliSnapshot(result.snapshot, parsed, snapshotCache, base) }
          : result;
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(jsonOutput, null, 2)}\n`
          : formatUiActionsText(result),
        stderr: "",
      };
    }

    transport = createTransport();

    if (parsed.command === "doctor") {
      const report = await runDoctor({ transport, ...(deps.env && { env: deps.env }), ...(deps.dataDir && { dataDir: deps.dataDir }) });
      const output = parsed.json ? JSON.stringify(report) : [
        "Palmo: " + report.verdict,
        ...Object.entries(report.checks).map(([name, check]) => name + " [" + check.status + "] " + check.message),
        ...report.nextSteps.map(step => "- " + step),
      ].join("\n");
      return { exitCode: report.verdict === "blocked" ? 1 : 0, stdout: output + "\n", stderr: "" };
    }
    if (parsed.command === "devices") {
      const devices = await listEnrichedDevices(transport, parsed.deviceSerial);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify({ devices }, null, 2)}\n`
          : formatDevicesText(devices),
        stderr: "",
      };
    }

    if (parsed.command === "info") {
      const info = await getDeviceInfo(transport, parsed.deviceSerial, deps.env);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(info, null, 2)}\n`
          : formatDeviceInfoText(info),
        stderr: "",
      };
    }

    if (parsed.command === "diag") {
      const diag = await getDeviceDiag(transport, parsed.deviceSerial, deps.env);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(diag, null, 2)}\n`
          : formatDeviceDiagText(diag),
        stderr: "",
      };
    }

    if (parsed.command === "apps") {
      const listOpts: { filter?: AppListFilter; query?: string; env?: NodeJS.ProcessEnv } = {};
      if (parsed.appFilter !== undefined) {
        listOpts.filter = parsed.appFilter;
      }
      if (parsed.appQuery !== undefined) {
        listOpts.query = parsed.appQuery;
      }
      if (deps.env !== undefined) {
        listOpts.env = deps.env;
      }
      const result = await listApps(
        transport,
        parsed.deviceSerial,
        listOpts as ListAppsOptions,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatAppsText(result),
        stderr: "",
      };
    }

    if (parsed.command === "install") {
      const result = await installApp(
        transport,
        parsed.deviceSerial,
        parsed.positionalArg ?? "",
        deps.env !== undefined ? { env: deps.env } : undefined,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatInstallText(result),
        stderr: "",
      };
    }

    if (parsed.command === "launch") {
      const options = deps.env !== undefined ? { env: deps.env } : {};
      const resolved = parsed.appQuery !== undefined
        ? await resolveAppPackageByQuery(transport, parsed.deviceSerial, parsed.appQuery, options)
        : undefined;
      const result = await launchApp(
        transport,
        resolved?.serial ?? parsed.deviceSerial,
        resolved?.packageName ?? parsed.positionalArg!,
        options,
      );
      snapshotCache.invalidate(result.serial);
      let snapshot: UiSnapshot | undefined;
      if (parsed.thenSnapshot) {
        uiDaemonManager = createUiDaemonManager();
        snapshot = await captureSettledUiSnapshot(transport, result.serial, {
          ...options,
          expectedPackage: result.packageName,
          ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
          settleTimeoutMs: parsed.settleTimeoutMs ?? limits.launchSettleTimeoutMs,
          guardOptions: buildCliUiGuardOptions(parsed, deps.env),
          snapshotCache,
          uiDaemonManager,
        });
      }
      const output = {
        ...result,
        ...(resolved ? { matchedQuery: resolved.query } : {}),
        ...(snapshot ? { snapshot: formatCliSnapshot(snapshot, parsed, snapshotCache) } : {}),
      };
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(output, null, 2)}\n`
          : formatLaunchText(result) + (snapshot ? formatUiSnapshotText(snapshot) : ""),
        stderr: "",
      };
    }

    if (parsed.command === "stop") {
      const result = await stopApp(
        transport,
        parsed.deviceSerial,
        parsed.positionalArg ?? "",
        deps.env !== undefined ? { env: deps.env } : undefined,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatStopText(result),
        stderr: "",
      };
    }

    if (parsed.command === "open-url") {
      const result = await openUrl(
        transport,
        parsed.deviceSerial,
        parsed.positionalArg ?? "",
        deps.env !== undefined ? { env: deps.env } : undefined,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatOpenUrlText(result),
        stderr: "",
      };
    }

    if (parsed.command === "storage") {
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

    if (parsed.command === "snap") {
      uiDaemonManager = createUiDaemonManager();
      const snapOpts: {
        guardOptions: UiGuardOptions;
        uiDaemonManager: UiDaemonManager;
        maxNodes?: number;
        snapshotCache: UiSnapshotCache;
        env?: NodeJS.ProcessEnv;
      } = {
        guardOptions: buildCliUiGuardOptions(parsed, deps.env),
        uiDaemonManager,
        snapshotCache,
        ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
      };
      if (deps.env !== undefined) {
        snapOpts.env = deps.env;
      }
      const result = await captureUiSnapshot(transport, parsed.deviceSerial, snapOpts);
      const jsonOutput = formatCliSnapshot(result, parsed, snapshotCache);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(jsonOutput, null, 2)}\n`
          : formatUiSnapshotText(result),
        stderr: "",
      };
    }

    if (parsed.command === "screenshot") {
      scrcpyManager = createScrcpyManager();
      const screenshotOpts: {
        guardOptions: UiGuardOptions;
        outputPath?: string;
        maxDimension?: number;
        includeBase64: boolean;
        driver?: UiDriver;
        scrcpyManager: ScrcpySessionManager;
        env?: NodeJS.ProcessEnv;
      } = {
        guardOptions: buildCliUiGuardOptions(parsed, deps.env),
        includeBase64: parsed.screenshotOut === undefined && parsed.json,
        scrcpyManager,
      };
      if (parsed.maxDimension !== undefined) screenshotOpts.maxDimension = parsed.maxDimension;
      if (deps.env !== undefined) {
        screenshotOpts.env = deps.env;
      }
      if (parsed.screenshotOut !== undefined) {
        screenshotOpts.outputPath = parsed.screenshotOut;
      }
      if (parsed.uiDriver !== undefined) {
        screenshotOpts.driver = parsed.uiDriver;
      }
      const result = await captureScreenshot(
        transport,
        parsed.deviceSerial,
        screenshotOpts as CaptureScreenshotOptions,
      );
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatScreenshotText(result),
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
    const result = await undoHistory(
      transport,
      store,
      parsed.positionalArg ?? "",
      parsed.deviceSerial,
      deps.env,
    );
    return {
      exitCode: 0,
      stdout: parsed.json
        ? `${JSON.stringify(result, null, 2)}\n`
        : formatUndoText(result),
      stderr: "",
    };
  } catch (error) {
    return formatErrorResult(error, parsed.json);
  } finally {
    await uiDaemonManager?.closeAll().catch(() => undefined);
    await scrcpyManager?.closeAll().catch(() => undefined);
    await transport?.close?.().catch(() => undefined);
  }
}

function normalizePath(filePath: string): string {
  const real = realpathSync.native(filePath);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }

  const resolvedEntry = resolve(entry);
  if (!existsSync(resolvedEntry)) {
    return false;
  }

  return normalizePath(fileURLToPath(import.meta.url)) === normalizePath(resolvedEntry);
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

if (isExecutedDirectly()) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error [INTERNAL_ERROR]: ${message}\n`);
    process.exitCode = 1;
  });
}
