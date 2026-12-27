import { boundedInt, limits, snapshotFormat, snapshotIssue } from "../core/ui/action-contract.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  resolveDefaultDeviceSerial,
  resolveDevice,
  TangoAdbTransport,
  type AdbTransport,
} from "../core/adb/transport.js";
import {
  APP_LIST_FILTERS,
  formatCompactAppsList,
  installApp,
  launchApp,
  listApps,
  openUrl,
  resolveAppPackageByQuery,
  stopApp,
  type AppListFilter,
  type ListAppsOptions,
  type ResolveAppPackageOptions,
} from "../core/apps/apps.js";
import {
  DEBLOAT_ACTIONS,
  runDebloat,
  type DebloatAction,
  type RunDebloatOptions,
} from "../core/apps/debloat.js";
import {
  loadUadCatalog,
  syncUadCatalog,
  type SyncUadCatalogOptions,
} from "../core/apps/uad.js";
import {
  getDeviceDiag,
  getDeviceInfo,
  listEnrichedDevices,
} from "../core/diag/diagnostics.js";
import type { GuardMode } from "../core/guard/guard.js";
import {
  HistoryStore,
  undoHistory,
  type HistoryStoreOptions,
} from "../core/history/history.js";
import {
  applyProfile,
  loadProfile,
  verifyProfile,
  type ApplyProfileOptions,
  type VerifyProfileOptions,
} from "../core/profiles/profiles.js";
import {
  analyzeStorage,
  formatBoundedStorageAnalyzeResult,
  listStorage,
  MAX_STORAGE_LIST_LIMIT,
  MAX_STORAGE_TRASH_PATHS,
  moveStorage,
  trashStorage,
  type AnalyzeStorageOptions,
  type ListStorageOptions,
  type MoveStorageOptions,
  type TrashStorageOptions,
} from "../core/storage/storage.js";
import { PalmoError, type PalmoErrorEnvelope } from "../core/types.js";
import {
  runUiActions,
  UiActionBatchSchema,
  type RunUiActionsOptions,
  type UiActionInput,
} from "../core/ui/actions.js";
import {
  captureScreenshot,
  type CaptureScreenshotOptions,
} from "../core/ui/screenshot.js";
import {
  ScrcpySessionManager,
  UI_DRIVERS,
  type UiDriver,
} from "../core/ui/scrcpy.js";
import {
  UiSnapshotCache,
  formatUiSnapshotWithDelta,
  captureSettledUiSnapshot,
  captureUiSnapshot,
  formatCompactUiSnapshot,
  type CaptureSettledUiSnapshotOptions,
  type CaptureUiSnapshotOptions,
  type UiGuardOptions,
  type UiSnapshotFormat,
} from "../core/ui/snapshot.js";
import {
  UiDaemonManager,
} from "../core/ui/ui-daemon.js";
import { getPackageVersion } from "../core/version.js";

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

const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_DEBLOAT_PACKAGES = 500;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
const UNEXPECTED_INTERNAL_ERROR_MESSAGE = "Unexpected internal error.";
const STACK_LINE_RE = /^\s*at\s+/;

const NonEmptyStringSchema = z
  .string()
  .min(1, "Value must be a non-empty string.")
  .refine((value) => value.trim().length > 0, "Value cannot be blank whitespace.");

const OptionalNonEmptyStringSchema = NonEmptyStringSchema.optional();

const GuardModeSchema = z.enum(["strict", "open"]);
const UiDriverSchema = z.enum(UI_DRIVERS);

const TARGET_DEVICE_DESCRIPTION =
  "Serial; skip device_list for one device or PALMO_DEVICE.";

const DeviceListInputSchema = z
  .object({
    device: OptionalNonEmptyStringSchema.describe(
      "Filter by serial; omit for all.",
    ),
  })
  .strict();

const DeviceInfoInputSchema = z
  .object({
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
  })
  .strict();

const DeviceDiagInputSchema = z
  .object({
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
  })
  .strict();

const AppManageInputSchema = z
  .object({
    action: z
      .enum(["list", "install", "launch", "stop", "open-url"])
      .describe("App operation."),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    filter: z
      .enum(APP_LIST_FILTERS)
      .optional()
      .describe("List filter."),
    query: OptionalNonEmptyStringSchema.describe(
      "List: package substring (case-insensitive). Launch: fuzzy name/package; ambiguity fails.",
    ),
    apkPath: OptionalNonEmptyStringSchema.describe(
      "Install: local APK.",
    ),
    packageName: OptionalNonEmptyStringSchema.describe(
      "Required for stop or launch without query.",
    ),
    url: OptionalNonEmptyStringSchema.describe(
      "Open-url: HTTP(S) only.",
    ),
    thenSnapshot: z
      .boolean()
      .optional()
      .describe(
        "Launch: wait for focus and return UI.",
      ),
    format: snapshotFormat.optional().describe(
      "Launch snapshot (default compact).",
    ),
    settleTimeoutMs: boundedInt(limits.settleTimeoutMs).optional()
      .describe(
        `Launch settle budget: ${limits.launchSettleTimeoutMs} ms; 0 skips.`,
      ),
    guardMode: GuardModeSchema.optional().describe(
      "Launch UI: strict by default; PALMO_FORCE_STRICT blocks open.",
    ),
  })
  .strict();

const DebloatInputSchema = z
  .object({
    action: z
      .enum(["sync", "dry-run", "apply"])
      .default("dry-run")
      .describe(
        "Sync updates local catalog; apply records undo.",
      ),
    device: OptionalNonEmptyStringSchema.describe(
      `${TARGET_DEVICE_DESCRIPTION} Omit for sync.`,
    ),
    includeAdvanced: z
      .boolean()
      .optional()
      .describe("Also include Advanced."),
    mode: z
      .enum(DEBLOAT_ACTIONS)
      .optional()
      .describe(
        "Suspend if disable is blocked; uninstall only system APKs for user 0 (-k).",
      ),
    packages: z
      .array(NonEmptyStringSchema)
      .min(1, "packages must contain at least one package name when provided.")
      .max(MAX_DEBLOAT_PACKAGES, `packages can contain at most ${MAX_DEBLOAT_PACKAGES} items.`)
      .optional()
      .describe("Restrict to these packages."),
  })
  .strict();

const ProfileApplyInputSchema = z
  .object({
    action: z
      .enum(["dry-run", "apply", "verify"])
      .default("dry-run")
      .describe(
        "Preview diff, apply with undo or verify compliance.",
      ),
    profilePath: NonEmptyStringSchema.describe(
      "YAML profile path.",
    ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
  })
  .strict();

const StorageManageInputSchema = z
  .object({
    action: z
      .enum(["analyze", "list", "trash", "move"])
      .describe(
        "Analyze usage, list metadata, quarantine or rename.",
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    path: OptionalNonEmptyStringSchema.describe(
      "Analyze/list root (default /sdcard).",
    ),
    paths: z
      .array(NonEmptyStringSchema)
      .min(1, "paths must contain at least one /sdcard path when provided.")
      .max(
        MAX_STORAGE_TRASH_PATHS,
        `paths can contain at most ${MAX_STORAGE_TRASH_PATHS} items.`,
      )
      .optional()
      .describe("Trash targets."),
    from: OptionalNonEmptyStringSchema.describe(
      "Move source.",
    ),
    to: OptionalNonEmptyStringSchema.describe(
      "Move destination.",
    ),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "Preview trash/move (default true).",
      ),
    guardMode: GuardModeSchema.optional().describe(
      "Strict protects DCIM, Android data/obb and WhatsApp backups; PALMO_FORCE_STRICT blocks open.",
    ),
    limit: z
      .number()
      .int()
      .min(1, "limit must be an integer >= 1.")
      .max(
        MAX_STORAGE_LIST_LIMIT,
        `limit must be at most ${MAX_STORAGE_LIST_LIMIT}.`,
      )
      .optional()
      .describe(
        "Entry cap: analyze 20, list 50 by default.",
      ),
    minSizeMb: z
      .number()
      .finite("minSizeMb must be a finite number.")
      .min(0, "minSizeMb must be >= 0.")
      .optional()
      .describe(
        "Analyze largestFiles threshold (default 10 MB).",
      ),
    includeAndroid: z
      .boolean()
      .optional()
      .describe(
        "Analyze Android/data and obb too (slower).",
      ),
  })
  .strict();

const UndoInputSchema = z
  .object({
    historyId: NonEmptyStringSchema.describe(
      "ID from debloat, profile_apply or storage_manage.",
    ),
    device: OptionalNonEmptyStringSchema.describe(
      `${TARGET_DEVICE_DESCRIPTION} Must match history.`,
    ),
  })
  .strict();

const UiSnapshotInputSchema = z
  .object({
    delta: z.boolean().optional(),
    sinceStateHash: OptionalNonEmptyStringSchema.describe(
      "Diff cached hash or return compact with deltaFallback; requires delta=true.",
    ),
    mode: z
      .enum(["snapshot", "screenshot"])
      .default("snapshot")
      .describe(
        "Element refs e1..eN + stateHash or PNG.",
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    guardMode: GuardModeSchema.default("strict").describe(
      "Strict blocks sensitive apps, FLAG_SECURE and keyguard.",
    ),
    lockUiByDefault: z
      .boolean()
      .optional()
      .describe("Require allowUi in strict mode."),
    allowUi: z
      .boolean()
      .optional()
      .describe("Override lockUiByDefault."),
    maxNodes: boundedInt(limits.maxNodes).optional()
      .describe("Tree node cap (default 200)."),
    format: snapshotFormat.optional().describe(
      "Tree: compact lines (default) or full objects.",
    ),
    maxDimension: boundedInt(limits.maxDimension).optional()
      .describe(
        "PNG edge cap (default 1280 px; no upscale).",
      ),
    driver: UiDriverSchema.optional().describe(
      "PNG driver (auto prefers configured scrcpy+ffmpeg).",
    ),
  })
  .strict()
  .superRefine((args, ctx) => {
    const message = snapshotIssue("snap", args);
    if (message) ctx.addIssue({ code: "custom", message });
  });

const UiActInputSchema = z
  .object({
    sinceStateHash: OptionalNonEmptyStringSchema.describe("Base hash; requires delta=true."),
    delta: z.boolean().optional().describe(
      "Compact thenSnapshot diff vs expectedStateHash or last cached tree.",
    ),
    actions: UiActionBatchSchema.describe(
      "1-50 steps: tap, type (opt submit), swipe, key (HOME/BACK/ENTER), wait, tapText, typeInto, scrollToText, tapAndWaitChange, waitForText, waitSettle.",
    ),
    expectedStateHash: OptionalNonEmptyStringSchema.describe(
      "Abort on STALE_UI_STATE for sensitive actions.",
    ),
    thenSnapshot: z
      .boolean()
      .optional()
      .describe("Return tree after success."),
    settleTimeoutMs: boundedInt(limits.settleTimeoutMs).optional()
      .describe(
        `Snapshot auto-settle: ${limits.settleTimeoutMs.default} ms; 0 to skip.`,
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    guardMode: GuardModeSchema.default("strict").describe(
      "UI privacy guard.",
    ),
    lockUiByDefault: z
      .boolean()
      .optional()
      .describe("Require allowUi in strict mode."),
    allowUi: z
      .boolean()
      .optional()
      .describe("Override lockUiByDefault."),
    maxNodes: boundedInt(limits.maxNodes).optional()
      .describe(
        "Match ui_snapshot node cap for refs/hash (default 200).",
      ),
    format: snapshotFormat.optional().describe(
      "Returned tree (default compact).",
    ),
    driver: UiDriverSchema.optional().describe(
      "Input driver (auto prefers configured scrcpy).",
    ),
  })
  .strict()
  .superRefine((args, ctx) => {
    const message = snapshotIssue("act", args);
    if (message) ctx.addIssue({ code: "custom", message });
  });

function sanitizeErrorMessage(raw: string): string {
  const firstSafeLine = raw
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !STACK_LINE_RE.test(line));

  if (firstSafeLine === undefined || firstSafeLine.length === 0) {
    return UNEXPECTED_INTERNAL_ERROR_MESSAGE;
  }

  if (firstSafeLine.length > MAX_ERROR_MESSAGE_LENGTH) {
    return `${firstSafeLine.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
  }

  return firstSafeLine;
}

function sanitizeDetail(value: unknown): unknown {
  if (typeof value === "string") return value === "" ? "" : sanitizeErrorMessage(value);
  if (Array.isArray(value)) return value.map(sanitizeDetail);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeDetail(item)]));
  }
  return value;
}

export function toPalmoErrorEnvelope(error: unknown): PalmoErrorEnvelope {
  if (error instanceof PalmoError) {
    const envelope = error.toJSON();
    const details = "details" in envelope ? envelope.details : undefined;
    return {
      ...envelope,
      message: sanitizeErrorMessage(envelope.message),
      ...(details && typeof details === "object" ? {
        details: Object.fromEntries(Object.entries(details).map(([key, value]) => [key, sanitizeDetail(value)])),
      } : {}),
    };
  }

  return {
    code: "INTERNAL_ERROR",
    message: UNEXPECTED_INTERNAL_ERROR_MESSAGE,
    retryable: false,
  };
}

export function formatMcpErrorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: toPalmoErrorEnvelope(error) }),
      },
    ],
  };
}

function formatJsonResult(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function formatZodIssues(error: z.ZodError): string {
  const formatted = error.issues
    .slice(0, 5)
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "arguments";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");

  return formatted.length > 0 ? formatted : "Invalid tool arguments.";
}

function buildHistoryStore(deps: PalmoMcpServerDeps): HistoryStore {
  if (deps.historyStore !== undefined) {
    return deps.historyStore;
  }
  const options: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
  if (deps.dataDir !== undefined) {
    options.dataDir = deps.dataDir;
  }
  if (deps.env !== undefined) {
    options.env = deps.env;
  }
  return new HistoryStore(options as HistoryStoreOptions);
}

function buildUiGuardOptions(
  args: {
    readonly guardMode: GuardMode;
    readonly lockUiByDefault?: boolean | undefined;
    readonly allowUi?: boolean | undefined;
  },
  env?: NodeJS.ProcessEnv,
): UiGuardOptions {
  const guardOptions: {
    mode: GuardMode;
    lockUiByDefault?: boolean;
    allowUi?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {
    mode: args.guardMode,
  };
  if (args.lockUiByDefault !== undefined) {
    guardOptions.lockUiByDefault = args.lockUiByDefault;
  }
  if (args.allowUi !== undefined) {
    guardOptions.allowUi = args.allowUi;
  }
  if (env !== undefined) {
    guardOptions.env = env;
  }
  return guardOptions;
}

function assertDisallowedFields(
  context: string,
  fields: Readonly<Record<string, unknown>>,
): void {
  const provided = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name);

  if (provided.length > 0) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Parameter(s) ${provided.map((name) => `"${name}"`).join(", ")} are not valid for ${context}.`,
      retryable: false,
    });
  }
}

interface RegisteredPalmoTool<TArgs> {
  readonly name: PalmoMcpToolName;
  readonly description: string;
  readonly schema: z.ZodType<TArgs>;
  readonly annotations: ToolAnnotations;
  readonly execute: (args: TArgs) => Promise<CallToolResult>;
}

export function createPalmoMcpServer(deps: PalmoMcpServerDeps = {}): McpServer {
  const version = deps.version ?? getPackageVersion();
  const mcpServer = new McpServer(
    {
      name: PALMO_MCP_SERVER_NAME,
      version,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  let activeTransport: AdbTransport | undefined = deps.transport;
  let activeScrcpyManager: ScrcpySessionManager | undefined = deps.scrcpyManager;
  let activeUiDaemonManager: UiDaemonManager | undefined = deps.uiDaemonManager;
  const snapshotCache = deps.snapshotCache ?? new UiSnapshotCache();
  let closed = false;
  const inFlightCalls = new Set<Promise<unknown>>();
  let drainPromise: Promise<boolean> | undefined;
  let transportClosePromise: Promise<void> | undefined;

  const invalidateSnapshotCache = (serial?: string): void => {
    const trimmed = serial?.trim();
    const target =
      trimmed !== undefined && trimmed.length > 0
        ? trimmed
        : resolveDefaultDeviceSerial(deps.env);
    if (target !== undefined) {
      snapshotCache.invalidate(target);
    } else {
      snapshotCache.clear();
    }
  };

  const getTransport = (): AdbTransport => {
    if (closed) {
      throw new PalmoError({
        code: "SERVER_CLOSED",
        message: "Palmo MCP server has been closed.",
        retryable: false,
      });
    }
    if (activeTransport === undefined) {
      activeTransport =
        deps.createTransport !== undefined
          ? deps.createTransport()
          : new TangoAdbTransport();
    }
    return activeTransport;
  };

  const getScrcpyManager = (): ScrcpySessionManager => {
    if (closed) {
      throw new PalmoError({
        code: "SERVER_CLOSED",
        message: "Palmo MCP server has been closed.",
        retryable: false,
      });
    }
    if (activeScrcpyManager === undefined) {
      const managerOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        managerOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        managerOpts.env = deps.env;
      }
      activeScrcpyManager =
        deps.createScrcpyManager !== undefined
          ? deps.createScrcpyManager()
          : new ScrcpySessionManager(managerOpts);
    }
    return activeScrcpyManager;
  };

  const getUiDaemonManager = (): UiDaemonManager => {
    if (closed) {
      throw new PalmoError({
        code: "SERVER_CLOSED",
        message: "Palmo MCP server has been closed.",
        retryable: false,
      });
    }
    if (activeUiDaemonManager === undefined) {
      const daemonOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        daemonOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        daemonOpts.env = deps.env;
      }
      activeUiDaemonManager =
        deps.createUiDaemonManager !== undefined
          ? deps.createUiDaemonManager()
          : new UiDaemonManager(daemonOpts);
    }
    return activeUiDaemonManager;
  };

  const reportTransportCloseFailure = (error: unknown): void => {
    const envelope = toPalmoErrorEnvelope(error);
    process.stderr.write(
      `Warning [TRANSPORT_CLOSE_FAILED]: ${envelope.message}\n`,
    );
  };

  // Returns true if shutdown drain timed out while calls were still pending.
  const waitForInFlightCalls = (): Promise<boolean> => {
    if (drainPromise !== undefined) {
      return drainPromise;
    }
    if (inFlightCalls.size === 0) {
      drainPromise = Promise.resolve(false);
      return drainPromise;
    }
    const pending = [...inFlightCalls];
    drainPromise = new Promise<boolean>((resolveDrain) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolveDrain(true);
        }
      }, SHUTDOWN_DRAIN_TIMEOUT_MS);
      timer.unref();

      void Promise.allSettled(pending).then(() => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolveDrain(false);
        }
      });
    });
    return drainPromise;
  };

  const closeTransport = (): Promise<void> => {
    if (transportClosePromise !== undefined) {
      return transportClosePromise;
    }
    transportClosePromise = (async () => {
      const pendingBeforeDrain = [...inFlightCalls];
      const timedOut = await waitForInFlightCalls();
      snapshotCache.close();

      const uiDaemonToClose = activeUiDaemonManager;
      activeUiDaemonManager = undefined;
      if (uiDaemonToClose !== undefined) {
        await Promise.resolve()
          .then(() => uiDaemonToClose.closeAll())
          .catch(reportTransportCloseFailure);
      }

      const scrcpyToClose = activeScrcpyManager;
      activeScrcpyManager = undefined;
      if (scrcpyToClose !== undefined) {
        await Promise.resolve()
          .then(() => scrcpyToClose.closeAll())
          .catch(reportTransportCloseFailure);
      }

      const toClose = activeTransport;
      activeTransport = undefined;
      const closeHandle = toClose?.close?.bind(toClose);
      if (closeHandle !== undefined) {
        await Promise.resolve()
          .then(() => closeHandle())
          .catch(reportTransportCloseFailure);
      }

      // If any call timed out during drain and finishes later, close once more
      // so any late scrcpy, UI daemon, or ADB session opened during shutdown cannot leak.
      if (timedOut && pendingBeforeDrain.length > 0) {
        void Promise.allSettled(pendingBeforeDrain).then(async () => {
          snapshotCache.close();
          if (uiDaemonToClose !== undefined) {
            await Promise.resolve()
              .then(() => uiDaemonToClose.closeAll())
              .catch(reportTransportCloseFailure);
          }
          if (scrcpyToClose !== undefined) {
            await Promise.resolve()
              .then(() => scrcpyToClose.closeAll())
              .catch(reportTransportCloseFailure);
          }
          if (closeHandle !== undefined) {
            await Promise.resolve()
              .then(() => closeHandle())
              .catch(reportTransportCloseFailure);
          }
        });
      }
    })();
    return transportClosePromise;
  };

  const trackToolExecution = async (
    run: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    if (closed) {
      return formatMcpErrorResult(
        new PalmoError({
          code: "SERVER_CLOSED",
          message: "Palmo MCP server has been closed.",
          retryable: false,
        }),
      );
    }

    const execution = run();
    const tracked = execution
      .catch(() => undefined)
      .finally(() => {
        inFlightCalls.delete(tracked);
      });
    inFlightCalls.add(tracked);
    return execution;
  };

  const toolRegistry = new Map<
    string,
    {
      readonly schema: z.ZodType<unknown>;
      readonly execute: (args: unknown) => Promise<CallToolResult>;
    }
  >();

  function registerPalmoTool<TArgs>(tool: RegisteredPalmoTool<TArgs>): void {
    const safeExecute = async (args: TArgs): Promise<CallToolResult> => {
      try {
        return await tool.execute(args);
      } catch (error) {
        return formatMcpErrorResult(error);
      }
    };

    mcpServer.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        annotations: tool.annotations,
      },
      async (args) => trackToolExecution(() => safeExecute(args)),
    );

    toolRegistry.set(tool.name, {
      schema: tool.schema,
      execute: (args) => safeExecute(args as TArgs),
    });
  }

  registerPalmoTool({
    name: "device_list",
    description:
      "List Android serials, states, models, OEMs and OS versions.",
    schema: DeviceListInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => {
      const devices = await listEnrichedDevices(getTransport(), args.device);
      return formatJsonResult({ devices, count: devices.length });
    },
  });

  registerPalmoTool({
    name: "device_info",
    description:
      "Device summary: model, OEM, Android, battery, display and /data.",
    schema: DeviceInfoInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => {
      const info = await getDeviceInfo(getTransport(), args.device, deps.env);
      return formatJsonResult({
        ...info,
        guardMode: "strict" as const,
      });
    },
  });

  registerPalmoTool({
    name: "device_diag",
    description:
      "Diagnose battery, wakelocks, RAM and /data.",
    schema: DeviceDiagInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => {
      const diag = await getDeviceDiag(getTransport(), args.device, deps.env);
      return formatJsonResult(diag);
    },
  });

  registerPalmoTool({
    name: "app_manage",
    description:
      "Open with action=\"launch\", query=\"<app>\", thenSnapshot=true. Supply query or packageName exclusively. Also list, install, force-stop or open URLs.",
    schema: AppManageInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args) => {
      switch (args.action) {
        case "list": {
          assertDisallowedFields('app_manage action="list"', {
            apkPath: args.apkPath,
            packageName: args.packageName,
            url: args.url,
            thenSnapshot: args.thenSnapshot,
            format: args.format,
            settleTimeoutMs: args.settleTimeoutMs,
            guardMode: args.guardMode,
          });
          const listOpts: { filter?: AppListFilter; query?: string; env?: NodeJS.ProcessEnv } = {};
          if (args.filter !== undefined) {
            listOpts.filter = args.filter;
          }
          if (args.query !== undefined) {
            listOpts.query = args.query;
          }
          if (deps.env !== undefined) {
            listOpts.env = deps.env;
          }
          const result = await listApps(
            getTransport(),
            args.device,
            listOpts as ListAppsOptions,
          );
          return formatJsonResult({ ...formatCompactAppsList(result), device: result.serial });
        }
        case "install": {
          assertDisallowedFields('app_manage action="install"', {
            filter: args.filter,
            query: args.query,
            packageName: args.packageName,
            url: args.url,
            thenSnapshot: args.thenSnapshot,
            format: args.format,
            settleTimeoutMs: args.settleTimeoutMs,
            guardMode: args.guardMode,
          });
          if (args.apkPath === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message: 'Parameter "apkPath" is required when app_manage action="install".',
              retryable: false,
            });
          }
          const result = await installApp(
            getTransport(),
            args.device,
            args.apkPath,
            deps.env !== undefined ? { env: deps.env } : undefined,
          );
          return formatJsonResult({ ...result, device: result.serial });
        }
        case "launch": {
          if (!args.thenSnapshot) {
            assertDisallowedFields('app_manage launch without thenSnapshot', {
              guardMode: args.guardMode, format: args.format, settleTimeoutMs: args.settleTimeoutMs,
            });
          }
          assertDisallowedFields('app_manage action="launch"', {
            filter: args.filter,
            apkPath: args.apkPath,
            url: args.url,
          });
          if (args.packageName !== undefined && args.query !== undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message:
                'Parameters "packageName" and "query" are mutually exclusive for app_manage action="launch".',
              retryable: false,
            });
          }
          if (args.packageName === undefined && args.query === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message:
                'Either "packageName" or "query" is required when app_manage action="launch".',
              retryable: false,
            });
          }
          try {
            const transport = getTransport();
            let targetSerial = args.device;
            let targetPackage = args.packageName;
            let matchedQuery: string | undefined;

            if (targetPackage === undefined && args.query !== undefined) {
              const resolveOpts: ResolveAppPackageOptions =
                deps.env !== undefined ? { env: deps.env } : {};
              const resolved = await resolveAppPackageByQuery(
                transport,
                targetSerial,
                args.query,
                resolveOpts,
              );
              targetSerial = resolved.serial;
              targetPackage = resolved.packageName;
              matchedQuery = resolved.query;
            } else if (args.thenSnapshot === true && !closed) {
              targetSerial = (await resolveDevice(transport, targetSerial, deps.env)).serial;
            }

            if (args.thenSnapshot === true && targetSerial !== undefined && !closed) {
              const serial = targetSerial;
              // Managers own pending sessions through closeAll. Neither warm-up gates launch.
              void Promise.allSettled([
                Promise.resolve().then(() => getUiDaemonManager().warmUp(serial, {
                  transport,
                  ...(deps.env !== undefined ? { env: deps.env } : {}),
                })),
                Promise.resolve().then(() => getScrcpyManager().warmUp(serial, { transport })),
              ]);
            }

            const launchResult = await launchApp(
              transport,
              targetSerial,
              targetPackage!,
              deps.env !== undefined ? { env: deps.env } : undefined,
            );
            snapshotCache.invalidate(launchResult.serial);

            const payloadBase = {
              ...launchResult,
              device: launchResult.serial,
              ...(matchedQuery !== undefined ? { matchedQuery } : {}),
            };

            if (args.thenSnapshot === true) {
              const guardOptions = buildUiGuardOptions(
                { guardMode: args.guardMode ?? "strict" },
                deps.env,
              );
              const settleOpts: CaptureSettledUiSnapshotOptions = {
                expectedPackage: launchResult.packageName,
                settleTimeoutMs: args.settleTimeoutMs ?? limits.launchSettleTimeoutMs,
                guardOptions,
                snapshotCache,
                uiDaemonManager: getUiDaemonManager(),
                ...(deps.env !== undefined ? { env: deps.env } : {}),
              };
              const snap = await captureSettledUiSnapshot(
                transport,
                launchResult.serial,
                settleOpts,
              );
              const format: UiSnapshotFormat = args.format ?? "compact";
              return formatJsonResult({
                ...payloadBase,
                snapshot: format === "full" ? snap : formatCompactUiSnapshot(snap),
              });
            }

            return formatJsonResult(payloadBase);
          } catch (error) {
            invalidateSnapshotCache(args.device);
            throw error;
          }
        }
        case "stop": {
          assertDisallowedFields('app_manage action="stop"', {
            filter: args.filter,
            query: args.query,
            apkPath: args.apkPath,
            url: args.url,
            thenSnapshot: args.thenSnapshot,
            format: args.format,
            settleTimeoutMs: args.settleTimeoutMs,
            guardMode: args.guardMode,
          });
          if (args.packageName === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message: 'Parameter "packageName" is required when app_manage action="stop".',
              retryable: false,
            });
          }
          try {
            const result = await stopApp(
              getTransport(),
              args.device,
              args.packageName,
              deps.env !== undefined ? { env: deps.env } : undefined,
            );
            snapshotCache.invalidate(result.serial);
            return formatJsonResult({ ...result, device: result.serial });
          } catch (error) {
            invalidateSnapshotCache(args.device);
            throw error;
          }
        }
        case "open-url": {
          assertDisallowedFields('app_manage action="open-url"', {
            filter: args.filter,
            query: args.query,
            apkPath: args.apkPath,
            packageName: args.packageName,
            thenSnapshot: args.thenSnapshot,
            format: args.format,
            settleTimeoutMs: args.settleTimeoutMs,
            guardMode: args.guardMode,
          });
          if (args.url === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message: 'Parameter "url" is required when app_manage action="open-url".',
              retryable: false,
            });
          }
          try {
            const result = await openUrl(
              getTransport(),
              args.device,
              args.url,
              deps.env !== undefined ? { env: deps.env } : undefined,
            );
            snapshotCache.invalidate(result.serial);
            return formatJsonResult({ ...result, device: result.serial });
          } catch (error) {
            invalidateSnapshotCache(args.device);
            throw error;
          }
        }
      }
    },
  });

  registerPalmoTool({
    name: "debloat",
    description:
      "Sync UAD-ng or preview/apply reversible debloat with anti-bootloop checks (Recommended by default).",
    schema: DebloatInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    execute: async (args) => {
      if (args.action === "sync") {
        assertDisallowedFields('debloat action="sync"', {
          device: args.device,
          includeAdvanced: args.includeAdvanced,
          mode: args.mode,
          packages: args.packages,
        });
        const syncOpts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {};
        if (deps.fetchImpl !== undefined) {
          syncOpts.fetchImpl = deps.fetchImpl;
        }
        if (deps.env !== undefined) {
          syncOpts.env = deps.env;
        }
        const result = await syncUadCatalog(
          deps.dataDir,
          syncOpts as SyncUadCatalogOptions,
        );
        return formatJsonResult(result);
      }

      const catalog = await loadUadCatalog(deps.dataDir, deps.env);
      const store = buildHistoryStore(deps);

      const debloatOpts: {
        serial?: string;
        dryRun: boolean;
        includeAdvanced: boolean;
        action?: DebloatAction;
        packages?: readonly string[];
        env?: NodeJS.ProcessEnv;
      } = {
        dryRun: args.action !== "apply",
        includeAdvanced: args.includeAdvanced === true,
      };
      if (args.device !== undefined) {
        debloatOpts.serial = args.device;
      }
      if (args.mode !== undefined) {
        debloatOpts.action = args.mode;
      }
      if (args.packages !== undefined) {
        debloatOpts.packages = args.packages;
      }
      if (deps.env !== undefined) {
        debloatOpts.env = deps.env;
      }

      try {
        const result = await runDebloat(
          getTransport(),
          catalog,
          store,
          debloatOpts as RunDebloatOptions,
        );
        if (!debloatOpts.dryRun) {
          snapshotCache.invalidate(result.serial);
        }
        return formatJsonResult(result);
      } catch (error) {
        if (!debloatOpts.dryRun) {
          invalidateSnapshotCache(args.device);
        }
        throw error;
      }
    },
  });

  registerPalmoTool({
    name: "profile_apply",
    description:
      "Manage profiles idempotently. Set guardMode in YAML only; supports appops, standbyBuckets and batteryWhitelist (Doze).",
    schema: ProfileApplyInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => {
      const profile = await loadProfile(args.profilePath);

      if (args.action === "verify") {
        const verifyOpts: { serial?: string; env?: NodeJS.ProcessEnv } = {};
        if (args.device !== undefined) {
          verifyOpts.serial = args.device;
        }
        if (deps.env !== undefined) {
          verifyOpts.env = deps.env;
        }
        const result = await verifyProfile(
          getTransport(),
          profile,
          verifyOpts as VerifyProfileOptions,
        );
        return formatJsonResult(result);
      }

      const store = buildHistoryStore(deps);
      const applyOpts: { serial?: string; dryRun: boolean; env?: NodeJS.ProcessEnv } = {
        dryRun: args.action !== "apply",
      };
      if (args.device !== undefined) {
        applyOpts.serial = args.device;
      }
      if (deps.env !== undefined) {
        applyOpts.env = deps.env;
      }

      try {
        const result = await applyProfile(
          getTransport(),
          profile,
          store,
          applyOpts as ApplyProfileOptions,
        );
        if (!applyOpts.dryRun) {
          snapshotCache.invalidate(result.serial);
        }
        return formatJsonResult(result);
      } catch (error) {
        if (!applyOpts.dryRun) {
          invalidateSnapshotCache(args.device);
        }
        throw error;
      }
    },
  });

  registerPalmoTool({
    name: "storage_manage",
    description:
      "Inspect /sdcard or trash/move reversibly with strict guards. Set dryRun=false to commit.",
    schema: StorageManageInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args) => {
      switch (args.action) {
        case "analyze": {
          assertDisallowedFields('storage_manage action="analyze"', {
            paths: args.paths,
            from: args.from,
            to: args.to,
            dryRun: args.dryRun,
            guardMode: args.guardMode,
          });
          const analyzeOpts: {
            serial?: string;
            path?: string;
            limit?: number;
            minSizeMb?: number;
            includeAndroid?: boolean;
            env?: NodeJS.ProcessEnv;
          } = {};
          if (args.device !== undefined) {
            analyzeOpts.serial = args.device;
          }
          if (args.path !== undefined) {
            analyzeOpts.path = args.path;
          }
          if (args.limit !== undefined) {
            analyzeOpts.limit = args.limit;
          }
          if (args.minSizeMb !== undefined) {
            analyzeOpts.minSizeMb = args.minSizeMb;
          }
          if (args.includeAndroid !== undefined) {
            analyzeOpts.includeAndroid = args.includeAndroid;
          }
          if (deps.env !== undefined) {
            analyzeOpts.env = deps.env;
          }
          const result = await analyzeStorage(
            getTransport(),
            analyzeOpts as AnalyzeStorageOptions,
          );
          return formatJsonResult(formatBoundedStorageAnalyzeResult(result));
        }
        case "list": {
          assertDisallowedFields('storage_manage action="list"', {
            paths: args.paths,
            from: args.from,
            to: args.to,
            dryRun: args.dryRun,
            guardMode: args.guardMode,
            minSizeMb: args.minSizeMb,
            includeAndroid: args.includeAndroid,
          });
          const listOpts: {
            serial?: string;
            path?: string;
            limit?: number;
            env?: NodeJS.ProcessEnv;
          } = {};
          if (args.device !== undefined) {
            listOpts.serial = args.device;
          }
          if (args.path !== undefined) {
            listOpts.path = args.path;
          }
          if (args.limit !== undefined) {
            listOpts.limit = args.limit;
          }
          if (deps.env !== undefined) {
            listOpts.env = deps.env;
          }
          const result = await listStorage(
            getTransport(),
            listOpts as ListStorageOptions,
          );
          return formatJsonResult(result);
        }
        case "trash": {
          assertDisallowedFields('storage_manage action="trash"', {
            path: args.path,
            from: args.from,
            to: args.to,
            limit: args.limit,
            minSizeMb: args.minSizeMb,
            includeAndroid: args.includeAndroid,
          });
          if (args.paths === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message: 'Parameter "paths" is required when storage_manage action="trash".',
              retryable: false,
            });
          }
          const store = buildHistoryStore(deps);
          const trashOpts: {
            paths: readonly string[];
            serial?: string;
            dryRun: boolean;
            guardMode: GuardMode;
            env?: NodeJS.ProcessEnv;
          } = {
            paths: args.paths,
            dryRun: args.dryRun ?? true,
            guardMode: args.guardMode ?? "strict",
          };
          if (args.device !== undefined) {
            trashOpts.serial = args.device;
          }
          if (deps.env !== undefined) {
            trashOpts.env = deps.env;
          }
          try {
            const result = await trashStorage(
              getTransport(),
              store,
              trashOpts as TrashStorageOptions,
            );
            if (!trashOpts.dryRun) {
              snapshotCache.invalidate(result.serial);
            }
            return formatJsonResult(result);
          } catch (error) {
            if (!trashOpts.dryRun) {
              invalidateSnapshotCache(args.device);
            }
            throw error;
          }
        }
        case "move": {
          assertDisallowedFields('storage_manage action="move"', {
            path: args.path,
            paths: args.paths,
            limit: args.limit,
            minSizeMb: args.minSizeMb,
            includeAndroid: args.includeAndroid,
          });
          if (args.from === undefined || args.to === undefined) {
            throw new PalmoError({
              code: "INVALID_ARGUMENTS",
              message:
                'Parameters "from" and "to" are required when storage_manage action="move".',
              retryable: false,
            });
          }
          const store = buildHistoryStore(deps);
          const moveOpts: {
            from: string;
            to: string;
            serial?: string;
            dryRun: boolean;
            guardMode: GuardMode;
            env?: NodeJS.ProcessEnv;
          } = {
            from: args.from,
            to: args.to,
            dryRun: args.dryRun ?? true,
            guardMode: args.guardMode ?? "strict",
          };
          if (args.device !== undefined) {
            moveOpts.serial = args.device;
          }
          if (deps.env !== undefined) {
            moveOpts.env = deps.env;
          }
          try {
            const result = await moveStorage(
              getTransport(),
              store,
              moveOpts as MoveStorageOptions,
            );
            if (!moveOpts.dryRun) {
              snapshotCache.invalidate(result.serial);
            }
            return formatJsonResult(result);
          } catch (error) {
            if (!moveOpts.dryRun) {
              invalidateSnapshotCache(args.device);
            }
            throw error;
          }
        }
      }
    },
  });

  registerPalmoTool({
    name: "undo",
    description:
      "Undo history in reverse: packages, settings, appops, standby buckets, batteryWhitelist (Doze), trash/move.",
    schema: UndoInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args) => {
      const store = buildHistoryStore(deps);
      try {
        const result = await undoHistory(
          getTransport(),
          store,
          args.historyId,
          args.device,
          deps.env,
        );
        snapshotCache.invalidate(result.serial);
        return formatJsonResult(result);
      } catch (error) {
        invalidateSnapshotCache(args.device);
        throw error;
      }
    },
  });

  registerPalmoTool({
    name: "ui_snapshot",
    description:
      "Inspect UI unless thenSnapshot=true already returned it. Use mode=\"screenshot\" only if the tree is insufficient.",
    schema: UiSnapshotInputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => {
      const guardOptions = buildUiGuardOptions(args, deps.env);

      if (args.mode === "screenshot") {
        assertDisallowedFields('ui_snapshot mode="screenshot"', {
          maxNodes: args.maxNodes,
          delta: args.delta,
          sinceStateHash: args.sinceStateHash,
          format: args.format,
        });
        const screenshotOpts: {
          guardOptions: UiGuardOptions;
          includeBase64: boolean;
          maxDimension?: number;
          driver?: UiDriver;
          scrcpyManager: ScrcpySessionManager;
          env?: NodeJS.ProcessEnv;
        } = {
          guardOptions,
          includeBase64: true,
          scrcpyManager: getScrcpyManager(),
        };
        if (deps.env !== undefined) {
          screenshotOpts.env = deps.env;
        }
        if (args.maxDimension !== undefined) {
          screenshotOpts.maxDimension = args.maxDimension;
        }
        if (args.driver !== undefined) {
          screenshotOpts.driver = args.driver;
        }

        const result = await captureScreenshot(
          getTransport(),
          args.device,
          screenshotOpts as CaptureScreenshotOptions,
        );

        if (result.base64 === undefined || result.base64.length === 0) {
          throw new PalmoError({
            code: "SCREENSHOT_FAILED",
            message: "Screenshot capture completed without base64 PNG data.",
            retryable: true,
          });
        }

        const summary = {
          serial: result.serial,
          driver: result.driver,
          mimeType: result.mimeType,
          width: result.width,
          height: result.height,
          originalWidth: result.originalWidth,
          originalHeight: result.originalHeight,
          resized: result.resized,
          byteLength: result.byteLength,
          sha256: result.sha256,
          capturedAt: result.capturedAt,
        };

        return {
          content: [
            {
              type: "image",
              data: result.base64,
              mimeType: result.mimeType,
            },
            {
              type: "text",
              text: JSON.stringify(summary),
            },
          ],
        };
      }

      assertDisallowedFields('ui_snapshot mode="snapshot"', {
        maxDimension: args.maxDimension,
        driver: args.driver,
      });
      const snapshotOpts: {
        guardOptions: UiGuardOptions;
        maxNodes?: number;
        snapshotCache: UiSnapshotCache;
        uiDaemonManager: UiDaemonManager;
        env?: NodeJS.ProcessEnv;
      } = {
        guardOptions,
        snapshotCache,
        uiDaemonManager: getUiDaemonManager(),
      };
      if (args.maxNodes !== undefined) {
        snapshotOpts.maxNodes = args.maxNodes;
      }
      if (deps.env !== undefined) {
        snapshotOpts.env = deps.env;
      }

      const result = await captureUiSnapshot(
        getTransport(),
        args.device,
        snapshotOpts as CaptureUiSnapshotOptions,
      );
      const format: UiSnapshotFormat = args.format ?? "compact";
      if (format === "full") return formatJsonResult(result);
      if (args.sinceStateHash !== undefined) {
        return formatJsonResult(formatUiSnapshotWithDelta(result, {
          cache: snapshotCache,
          sinceStateHash: args.sinceStateHash,
          guardMode: args.guardMode,
          maxNodes: args.maxNodes ?? limits.maxNodes.default,
        }));
      }
      return formatJsonResult(formatCompactUiSnapshot(result));
    },
  });

  registerPalmoTool({
    name: "ui_act",
    description:
      "Batch UI actions. Avoid fixed waits; thenSnapshot=true uses auto-settle after navigation, taps or submit. typeInto without ref/textMatch types into the sole focused editable field, so tapText -> waitSettle -> typeInto fits one call.",
    schema: UiActInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args) => {
      const guardOptions = buildUiGuardOptions(args, deps.env);
      const actOpts: {
        actions: readonly UiActionInput[];
        expectedStateHash?: string;
        thenSnapshot?: boolean;
        settleTimeoutMs?: number;
        guardOptions: UiGuardOptions;
        maxNodes?: number;
        driver?: UiDriver;
        scrcpyManager: ScrcpySessionManager;
        snapshotCache: UiSnapshotCache;
        uiDaemonManager: UiDaemonManager;
        env?: NodeJS.ProcessEnv;
      } = {
        actions: args.actions,
        guardOptions,
        scrcpyManager: getScrcpyManager(),
        snapshotCache,
        uiDaemonManager: getUiDaemonManager(),
      };
      if (deps.env !== undefined) {
        actOpts.env = deps.env;
      }
      if (args.expectedStateHash !== undefined) {
        actOpts.expectedStateHash = args.expectedStateHash;
      }
      if (args.thenSnapshot === true) {
        actOpts.thenSnapshot = true;
      }
      if (args.settleTimeoutMs !== undefined) {
        actOpts.settleTimeoutMs = args.settleTimeoutMs;
      }
      if (args.maxNodes !== undefined) {
        actOpts.maxNodes = args.maxNodes;
      }
      if (args.driver !== undefined) {
        actOpts.driver = args.driver;
      }

      const transport = getTransport();
      const delta = args.delta === true;
      const maxNodes = args.maxNodes ?? limits.maxNodes.default;
      let serial = args.device;
      let sinceStateHash = args.sinceStateHash ?? args.expectedStateHash;
      if (delta && sinceStateHash === undefined) {
        serial = (await resolveDevice(transport, serial, deps.env)).serial;
        sinceStateHash = snapshotCache.getHistory(serial, maxNodes, args.guardMode)[0]?.snapshot.stateHash;
      }
      const result = await runUiActions(
        transport,
        serial,
        actOpts as RunUiActionsOptions,
      );
      const format: UiSnapshotFormat = args.format ?? "compact";
      if (result.snapshot !== undefined && format === "compact") {
        return formatJsonResult({
          ...result,
          snapshot: !delta ? formatCompactUiSnapshot(result.snapshot)
            : sinceStateHash === undefined
              ? { ...formatCompactUiSnapshot(result.snapshot), deltaFallback: "cache_miss" }
              : formatUiSnapshotWithDelta(result.snapshot, {
                  cache: snapshotCache, sinceStateHash, guardMode: args.guardMode, maxNodes,
                }),
        });
      }
      return formatJsonResult(result);
    },
  });

  // Enforce structured Palmo JSON error envelopes for every tools/call failure,
  // including unknown tools and Zod input validation failures.
  mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (closed) {
      return formatMcpErrorResult(
        new PalmoError({
          code: "SERVER_CLOSED",
          message: "Palmo MCP server has been closed.",
          retryable: false,
        }),
      );
    }

    const toolName = request.params.name;
    const entry = toolRegistry.get(toolName);
    if (entry === undefined) {
      return formatMcpErrorResult(
        new PalmoError({
          code: "TOOL_NOT_FOUND",
          message: `Unknown Palmo MCP tool "${toolName}".`,
          retryable: false,
        }),
      );
    }

    const parsed = entry.schema.safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      return formatMcpErrorResult(
        new PalmoError({
          code: "INVALID_ARGUMENTS",
          message: `Invalid arguments for "${toolName}": ${formatZodIssues(parsed.error)}`,
          retryable: false,
        }),
      );
    }

    return trackToolExecution(() => entry.execute(parsed.data));
  });

  const originalClose = mcpServer.close.bind(mcpServer);
  mcpServer.close = async (): Promise<void> => {
    closed = true;
    snapshotCache.close();
    try {
      await waitForInFlightCalls();
      await originalClose();
    } finally {
      await closeTransport();
    }
  };

  mcpServer.server.onclose = () => {
    closed = true;
    snapshotCache.close();
    void closeTransport();
  };

  return mcpServer;
}
