import type { AdbTransport } from "../core/adb/transport.js";
import type { AppListFilter } from "../core/apps/apps.js";
import type { DebloatAction } from "../core/apps/debloat.js";
import type { GuardMode } from "../core/guard/guard.js";
import type { ScrcpySessionManager, UiDriver } from "../core/ui/scrcpy.js";
import type { UiSnapshotCache } from "../core/ui/snapshot.js";
import type { McpClient } from "../core/mcp-install/installer.js";
import type { UiDaemonManager } from "../core/ui/ui-daemon.js";
import type { RunStdioMcpServerOptions } from "../mcp/index.js";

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

export type CliCommand =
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

export type StorageSubcommand = "analyze" | "list" | "trash" | "move";

export interface ParsedCliArgs {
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

export interface CommandContext {
  readonly parsed: ParsedCliArgs;
  readonly deps: CliDependencies;
  readonly snapshotCache: UiSnapshotCache;
  createTransport(): AdbTransport;
  createScrcpyManager(): ScrcpySessionManager;
  createUiDaemonManager(): UiDaemonManager;
}
