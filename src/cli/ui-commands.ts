import { resolveDevice } from "../core/adb/transport.js";
import { PalmoError } from "../core/types.js";
import {
  runUiActions,
  UiActionBatchSchema,
  type RunUiActionsOptions,
  type UiActionInput,
} from "../core/ui/actions.js";
import { captureScreenshot, type CaptureScreenshotOptions } from "../core/ui/screenshot.js";
import { ScrcpySessionManager, type UiDriver } from "../core/ui/scrcpy.js";
import { captureUiSnapshot, UiSnapshotCache, type UiGuardOptions } from "../core/ui/snapshot.js";
import { limits } from "../core/ui/action-contract.js";
import { UiDaemonManager } from "../core/ui/ui-daemon.js";
import type { CliResult, CommandContext } from "./types.js";
import { MAX_ACT_ACTIONS_BYTES, readStdinUtf8, readActionsFileUtf8 } from "./actions-input.js";
import {
  buildCliUiGuardOptions,
  formatCliSnapshot,
  formatUiSnapshotText,
  formatScreenshotText,
  formatUiActionsText,
} from "./ui-output.js";

export async function handleAct({
  parsed, deps, snapshotCache, createTransport, createScrcpyManager, createUiDaemonManager,
}: CommandContext): Promise<CliResult> {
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

  const scrcpyManager = createScrcpyManager();
  const uiDaemonManager = createUiDaemonManager();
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

  const transport = createTransport();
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

export async function handleSnap({
  parsed, deps, snapshotCache, createTransport, createUiDaemonManager,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const uiDaemonManager = createUiDaemonManager();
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

export async function handleScreenshot({
  parsed, deps, createTransport, createScrcpyManager,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const scrcpyManager = createScrcpyManager();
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
