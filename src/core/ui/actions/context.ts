import { resolveDevice, type AdbTransport, type ShellExecOptions } from "../../adb/transport.js";
import { areUiWindowContextsEquivalent, assertUiAllowed, type UiWindowContext } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import { isUiDriver, type FastUiSession, type UiDriver } from "../scrcpy.js";
import {
  DEFAULT_MAX_UI_NODES,
  captureUiSnapshotWithContextInQueue,
  resolveUiAccessOptions,
  type CaptureUiSnapshotOptions,
  type SettledUiSnapshotWithContext,
  type UiGuardOptions,
  type UiSnapshot,
  type UiSnapshotWithContext,
} from "../snapshot.js";
import { type UiDaemonManager, type UiDaemonMode } from "../ui-daemon.js";
import {
  MAX_WAIT_MS,
  isBlockedStrictKey,
  UiActionBatchSchema,
  type ExecutedUiActionStep,
  type RunUiActionsOptions,
  formatZodIssues,
} from "./types.js";

export class BatchState {
  useScrcpy: boolean;
  actualDriver: "adb" | "scrcpy";
  tapChangeSent = false;
  usedCache = false;
  initialWindowContext: UiWindowContext | null = null;
  initialSnapshot: UiSnapshot | null = null;
  baseStateHash: string | null = null;
  baseWindowContext: UiWindowContext | null = null;
  refsInvalidated = false;
  navigationStep = -1;
  hasMutated = false;
  snapshotDirty = false;
  guardFresh = false;
  activeScrcpySession: FastUiSession | null = null;
  acquiredScrcpy = false;
  usedAdbForKey = false;
  readonly executedSteps: ExecutedUiActionStep[] = [];
  lastKnownSnapshot: UiSnapshot | null = null;
  lastKnownWindowContext: UiWindowContext | null = null;

  // Validated by the preceding step, reusable by the next step or thenSnapshot.
  settledCapture: {
    readonly forStepIndex: number;
    readonly captured: SettledUiSnapshotWithContext;
    readonly settleTimeoutMs: number;
  } | null = null;

  constructor(useScrcpy: boolean) {
    this.useScrcpy = useScrcpy;
    this.actualDriver = useScrcpy ? "scrcpy" : "adb";
  }

  invalidate(): void {
    this.snapshotDirty = true;
    this.guardFresh = false;
  }

  mutated(): void {
    this.hasMutated = true;
    this.invalidate();
  }

  armNavigation(step: number, expectedStateHash: string | undefined): void {
    if (expectedStateHash === undefined) this.navigationStep = step;
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function prepareBatch(
  transport: AdbTransport,
  serial: string | undefined,
  options: RunUiActionsOptions,
) {
  const validated = UiActionBatchSchema.safeParse(options.actions);
  if (!validated.success) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UI actions: ${formatZodIssues(validated.error)}`,
      retryable: false,
    });
  }

  let expectedStateHash: string | undefined;
  if (options.expectedStateHash !== undefined) {
    const trimmedHash = options.expectedStateHash.trim();
    if (trimmedHash.length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "expectedStateHash cannot be empty.",
        retryable: false,
      });
    }
    expectedStateHash = trimmedHash;
  }

  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid timeoutMs value: ${String(options.timeoutMs)}.`,
      retryable: false,
    });
  }

  if (
    options.maxNodes !== undefined &&
    (!Number.isInteger(options.maxNodes) || options.maxNodes < 1)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(options.maxNodes)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  if (
    options.settleTimeoutMs !== undefined &&
    (!Number.isInteger(options.settleTimeoutMs) ||
      options.settleTimeoutMs < 0 ||
      options.settleTimeoutMs > MAX_WAIT_MS)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid settleTimeoutMs value: ${String(options.settleTimeoutMs)}. Expected an integer between 0 and ${MAX_WAIT_MS}.`,
      retryable: false,
    });
  }

  const requestedDriver: UiDriver = options.driver ?? "auto";
  if (!isUiDriver(requestedDriver)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UI driver "${String(requestedDriver)}". Expected "auto", "adb", or "scrcpy".`,
      retryable: false,
    });
  }

  let useScrcpy = false;
  if (requestedDriver === "scrcpy") {
    if (
      options.scrcpyManager === undefined ||
      !(await options.scrcpyManager.isAvailable(transport))
    ) {
      throw new PalmoError({
        code: "SCRCPY_UNAVAILABLE",
        message:
          'UI driver "scrcpy" was requested, but scrcpy-server is unavailable. Run "palmo scrcpy sync" or set PALMO_SCRCPY_SERVER_PATH to a valid local scrcpy-server v3.x binary.',
        retryable: false,
      });
    }
    useScrcpy = true;
  } else if (requestedDriver === "auto") {
    useScrcpy =
      options.scrcpyManager !== undefined &&
      (await options.scrcpyManager.isAvailable(transport));
  }

  const actions = validated.data;
  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);

  if (accessOptions.mode === "strict") {
    for (const action of actions) {
      if (action.type === "key" && isBlockedStrictKey(action.key)) {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Key "${action.key}" is blocked in strict mode because it expands the notification shade.`,
          retryable: false,
        });
      }
    }
  }

  const sleepImpl = options.sleep ?? defaultSleep;
  const shellOpts: ShellExecOptions | undefined =
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;

  const snapshotOpts: {
    guardOptions?: UiGuardOptions;
    maxNodes?: number;
    timeoutMs?: number;
    uiDaemonManager?: UiDaemonManager;
    uiDaemonMode?: UiDaemonMode;
    env?: NodeJS.ProcessEnv;
  } = {};
  if (options.guardOptions !== undefined) {
    snapshotOpts.guardOptions = options.guardOptions;
  }
  if (options.maxNodes !== undefined) {
    snapshotOpts.maxNodes = options.maxNodes;
  }
  if (options.timeoutMs !== undefined) {
    snapshotOpts.timeoutMs = options.timeoutMs;
  }
  if (options.uiDaemonManager !== undefined) {
    snapshotOpts.uiDaemonManager = options.uiDaemonManager;
  }
  if (options.uiDaemonMode !== undefined) {
    snapshotOpts.uiDaemonMode = options.uiDaemonMode;
  }
  if (options.env !== undefined) {
    snapshotOpts.env = options.env;
  }

  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);

  const state = new BatchState(useScrcpy);
  const resolvedMaxNodes = options.maxNodes ?? DEFAULT_MAX_UI_NODES;
  return {
    transport, device, options, actions, expectedStateHash, requestedDriver, accessOptions,
    sleepImpl, shellOpts, snapshotOpts, state, resolvedMaxNodes,
  };
}

export type BatchContext = Awaited<ReturnType<typeof prepareBatch>>;

export async function initializeBatch(ctx: BatchContext): Promise<void> {
  const { actions, expectedStateHash, options, device, accessOptions, resolvedMaxNodes, transport, snapshotOpts, state } = ctx;
  const anyActionUsesRef = actions.some(action => "ref" in action && action.ref !== undefined);
  const needsInitialSnapshot = expectedStateHash !== undefined || anyActionUsesRef;

  if (needsInitialSnapshot) {
    const cached = options.snapshotCache?.get(device.serial);
    if (
      cached !== undefined &&
      expectedStateHash === undefined &&
      accessOptions.mode === "strict" &&
      cached.guardMode === "strict" &&
      cached.windowContext !== undefined &&
      cached.maxNodes === resolvedMaxNodes
    ) {
      const allRefsPresent = actions.every(
        (action) =>
          !("ref" in action) ||
          action.ref === undefined ||
          cached.snapshot.elements.some((element) => element.ref === action.ref),
      );
      if (allRefsPresent) {
        // Always run a fresh live strict guard before reusing any cached snapshot,
        // then re-verify the exact cache entry is still fresh (not expired or invalidated during await).
        let liveAccess;
        try {
          liveAccess = await assertUiAllowed(transport, device.serial, accessOptions);
        } catch (error) {
          options.snapshotCache?.invalidate(device.serial);
          throw error;
        }
        const stillValid = options.snapshotCache?.get(device.serial);
        if (
          stillValid === cached &&
          liveAccess.windowContext !== undefined &&
          areUiWindowContextsEquivalent(cached.windowContext, liveAccess.windowContext)
        ) {
          state.initialSnapshot = cached.snapshot;
          state.baseWindowContext = liveAccess.windowContext;
          state.baseStateHash = cached.snapshot.stateHash;
          state.guardFresh = true;
          state.usedCache = true;
        }
      }
    }

    if (!state.usedCache) {
      // captureUiSnapshotWithContextInQueue performs pre-flight and post-flight assertUiAllowed.
      let initial: UiSnapshotWithContext;
      try {
        initial = await captureUiSnapshotWithContextInQueue(
          transport,
          device.serial,
          snapshotOpts as CaptureUiSnapshotOptions,
        );
      } catch (error) {
        options.snapshotCache?.invalidate(device.serial);
        throw error;
      }
      if (initial.contextChangedDuringCapture) {
        options.snapshotCache?.invalidate(device.serial);
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message:
            "UI window/activity context changed during initial snapshot capture. Aborted before executing any action.",
          retryable: true,
        });
      }

      state.initialSnapshot = initial.snapshot;
      state.baseWindowContext = initial.windowContext ?? null;
      state.guardFresh = true;

      if (expectedStateHash !== undefined && state.initialSnapshot.stateHash !== expectedStateHash) {
        options.snapshotCache?.invalidate(device.serial);
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI state hash mismatch: expected "${expectedStateHash}", got "${state.initialSnapshot.stateHash}". Aborted before executing any action.`,
          retryable: true,
        });
      }

      state.baseStateHash = state.initialSnapshot.stateHash;
    }
  } else {
    try {
      const access = await assertUiAllowed(transport, device.serial, accessOptions);
      state.baseWindowContext = access.windowContext ?? null;
      state.guardFresh = true;
    } catch (error) {
      options.snapshotCache?.invalidate(device.serial);
      throw error;
    }
  }

  // Semantic navigation may advance state.baseWindowContext, but coordinates and refs stay pinned.
  state.initialWindowContext = state.baseWindowContext;
  // Invalidate pre-action cached snapshot and any warm scrcpy display cache before executing steps.
  options.snapshotCache?.invalidate(device.serial);
  options.scrcpyManager?.getActiveSession(device.serial)?.invalidateDisplayCache?.();
}
