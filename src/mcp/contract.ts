import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import type { AdbTransport } from "../core/adb/transport.js";
import type { HistoryStore } from "../core/history/history.js";
import type { ScrcpySessionManager } from "../core/ui/scrcpy.js";
import type { UiSnapshotCache } from "../core/ui/snapshot.js";
import type { UiDaemonManager } from "../core/ui/ui-daemon.js";

export const PALMO_MCP_SERVER_NAME = "palmo";

export const PALMO_MCP_TOOL_NAMES = [
  "device_list",
  "device_info",
  "device_diag",
  "app_manage",
  "debloat",
  "profile_apply",
  "storage_manage",
  "undo",
  "ui_snapshot",
  "ui_act",
] as const;

export type PalmoMcpToolName = (typeof PALMO_MCP_TOOL_NAMES)[number];

export interface PalmoMcpServerDeps {
  readonly transport?: AdbTransport;
  readonly createTransport?: () => AdbTransport;
  readonly scrcpyManager?: ScrcpySessionManager;
  readonly createScrcpyManager?: () => ScrcpySessionManager;
  readonly uiDaemonManager?: UiDaemonManager;
  readonly createUiDaemonManager?: () => UiDaemonManager;
  readonly historyStore?: HistoryStore;
  readonly snapshotCache?: UiSnapshotCache;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly version?: string;
}

export interface RegisteredPalmoTool<TArgs> {
  readonly name: PalmoMcpToolName;
  readonly description: string;
  readonly schema: z.ZodType<TArgs>;
  readonly annotations: ToolAnnotations;
  readonly execute: (args: TArgs) => Promise<CallToolResult>;
}

export type RegisterPalmoTool = <TArgs>(tool: RegisteredPalmoTool<TArgs>) => void;
