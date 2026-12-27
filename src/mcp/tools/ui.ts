import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { resolveDevice } from "../../core/adb/transport.js";
import { PalmoError } from "../../core/types.js";
import { limits } from "../../core/ui/action-contract.js";
import { runUiActions } from "../../core/ui/actions.js";
import { captureScreenshot } from "../../core/ui/screenshot.js";
import {
  captureUiSnapshot,
  formatCompactUiSnapshot,
  formatUiSnapshotWithDelta,
  type UiGuardOptions,
} from "../../core/ui/snapshot.js";
import type { RegisterPalmoTool } from "../contract.js";
import { assertDisallowedFields, omitUndefined } from "../helpers.js";
import type { McpResources } from "../resources.js";
import { formatJsonResult } from "../results.js";
import { MUTATING_ANNOTATIONS, READ_ONLY_ANNOTATIONS } from "../schemas/common.js";
import {
  UiActInputSchema,
  UiSnapshotInputSchema,
  type UiActArgs,
  type UiSnapshotArgs,
} from "../schemas/ui.js";
import { buildUiGuardOptions } from "./ui-guard.js";

async function takeScreenshot(
  resources: McpResources,
  args: UiSnapshotArgs,
  guardOptions: UiGuardOptions,
): Promise<CallToolResult> {
  assertDisallowedFields('ui_snapshot mode="screenshot"', {
    maxNodes: args.maxNodes,
    delta: args.delta,
    sinceStateHash: args.sinceStateHash,
    format: args.format,
  });
  const screenshotOpts = omitUndefined({
    guardOptions,
    includeBase64: true,
    scrcpyManager: resources.getScrcpyManager(),
    env: resources.deps.env,
    maxDimension: args.maxDimension,
    driver: args.driver,
  });

  const result = await captureScreenshot(
    resources.getTransport(),
    args.device,
    screenshotOpts,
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

async function takeTreeSnapshot(
  resources: McpResources,
  args: UiSnapshotArgs,
  guardOptions: UiGuardOptions,
): Promise<CallToolResult> {
  assertDisallowedFields('ui_snapshot mode="snapshot"', {
    maxDimension: args.maxDimension,
    driver: args.driver,
  });
  const { snapshotCache } = resources;
  const snapshotOpts = omitUndefined({
    guardOptions,
    snapshotCache,
    uiDaemonManager: resources.getUiDaemonManager(),
    maxNodes: args.maxNodes,
    env: resources.deps.env,
  });

  const result = await captureUiSnapshot(
    resources.getTransport(),
    args.device,
    snapshotOpts,
  );
  if (args.format === "full") return formatJsonResult(result);
  if (args.sinceStateHash === undefined) {
    return formatJsonResult(formatCompactUiSnapshot(result));
  }
  return formatJsonResult(formatUiSnapshotWithDelta(result, {
    cache: snapshotCache,
    sinceStateHash: args.sinceStateHash,
    guardMode: args.guardMode,
    maxNodes: args.maxNodes ?? limits.maxNodes.default,
  }));
}

function buildActOptions(resources: McpResources, args: UiActArgs) {
  const guardOptions = buildUiGuardOptions(args, resources.deps.env);
  return omitUndefined({
    actions: args.actions,
    guardOptions,
    scrcpyManager: resources.getScrcpyManager(),
    snapshotCache: resources.snapshotCache,
    uiDaemonManager: resources.getUiDaemonManager(),
    env: resources.deps.env,
    expectedStateHash: args.expectedStateHash,
    thenSnapshot: args.thenSnapshot === true ? true : undefined,
    settleTimeoutMs: args.settleTimeoutMs,
    maxNodes: args.maxNodes,
    driver: args.driver,
  });
}

type ActSnapshot = NonNullable<Awaited<ReturnType<typeof runUiActions>>["snapshot"]>;

function formatActSnapshot(
  resources: McpResources,
  args: UiActArgs,
  snapshot: ActSnapshot,
  sinceStateHash: string | undefined,
): unknown {
  if (args.delta !== true) {
    return formatCompactUiSnapshot(snapshot);
  }
  if (sinceStateHash === undefined) {
    return { ...formatCompactUiSnapshot(snapshot), deltaFallback: "cache_miss" };
  }
  return formatUiSnapshotWithDelta(snapshot, {
    cache: resources.snapshotCache,
    sinceStateHash,
    guardMode: args.guardMode,
    maxNodes: args.maxNodes ?? limits.maxNodes.default,
  });
}

async function executeActions(
  resources: McpResources,
  args: UiActArgs,
): Promise<CallToolResult> {
  const actOpts = buildActOptions(resources, args);
  const transport = resources.getTransport();
  const maxNodes = args.maxNodes ?? limits.maxNodes.default;
  let serial = args.device;
  let sinceStateHash = args.sinceStateHash ?? args.expectedStateHash;
  if (args.delta === true && sinceStateHash === undefined) {
    serial = (await resolveDevice(transport, serial, resources.deps.env)).serial;
    const history = resources.snapshotCache.getHistory(serial, maxNodes, args.guardMode);
    sinceStateHash = history[0]?.snapshot.stateHash;
  }
  const result = await runUiActions(transport, serial, actOpts);
  if (result.snapshot === undefined || args.format === "full") {
    return formatJsonResult(result);
  }
  const snapshot = formatActSnapshot(resources, args, result.snapshot, sinceStateHash);
  return formatJsonResult({ ...result, snapshot });
}

export function registerUiTools(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  register({
    name: "ui_snapshot",
    description:
      "Inspect UI unless thenSnapshot=true already returned it. Use mode=\"screenshot\" only if the tree is insufficient.",
    schema: UiSnapshotInputSchema,
    annotations: READ_ONLY_ANNOTATIONS,
    execute: async (args) => {
      const guardOptions = buildUiGuardOptions(args, resources.deps.env);
      return args.mode === "screenshot"
        ? takeScreenshot(resources, args, guardOptions)
        : takeTreeSnapshot(resources, args, guardOptions);
    },
  });

  register({
    name: "ui_act",
    description:
      "Batch UI actions. Avoid fixed waits; thenSnapshot=true uses auto-settle after navigation, taps or submit. typeInto without ref/textMatch types into the sole focused editable field, so tapText -> waitSettle -> typeInto fits one call.",
    schema: UiActInputSchema,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (args) => executeActions(resources, args),
  });
}
