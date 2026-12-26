import { isSamePackageUiTransitionAllowed } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import {
  captureSettledUiSnapshotInQueue,
  captureUiSnapshotWithContextInQueue,
  type CaptureSettledUiSnapshotOptions,
  type CaptureUiSnapshotOptions,
  type UiSnapshotWithContext,
} from "../snapshot.js";
import { type UiAction, type SemanticActionType } from "./types.js";
import { findUiTextMatches } from "./targeting.js";
import { type BatchContext } from "./context.js";
import { type Guards } from "./guards.js";

export function createSemantic(ctx: BatchContext, guards: Guards) {
  const { transport, device, options, actions, expectedStateHash, accessOptions, sleepImpl, snapshotOpts, state } = ctx;
  const { assertWindowContextUnchanged } = guards;

  const assertSemanticWindowTransition = (
    captured: UiSnapshotWithContext,
    stepIndex: number,
    actionType: SemanticActionType,
    postTap = false,
    allowPackageChange = true,
  ): void => {
    if (captured.contextChangedDuringCapture && !postTap) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI window/activity context changed during live snapshot capture in step ${stepIndex + 1} (${actionType}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }
    // Only an immediately preceding semantic navigation can authorize one package change.
    // Both contexts must independently have unambiguous focus, ownership and rotation.
    const current = captured.windowContext;
    if (
      allowPackageChange && state.navigationStep === stepIndex && expectedStateHash === undefined &&
      accessOptions.mode === "strict" && state.baseWindowContext && current &&
      state.baseWindowContext.resumedPackages[0] !== current.resumedPackages[0] &&
      isSamePackageUiTransitionAllowed(state.baseWindowContext, state.baseWindowContext) &&
      isSamePackageUiTransitionAllowed(current, current) &&
      current.displayRotations.length === state.baseWindowContext.displayRotations.length &&
      current.displayRotations.every((rotation, i) => rotation === state.baseWindowContext?.displayRotations[i]) &&
      current.visibleWindowDetails.every(win =>
        win.isSystemBar || win.explicitPackageName === current.resumedPackages[0])
    ) {
      state.refsInvalidated = true;
      state.navigationStep = -1;
      return;
    }
    const requiresExactContext = !state.hasMutated && expectedStateHash !== undefined;
    assertWindowContextUnchanged(
      captured.windowContext,
      stepIndex,
      actionType,
      undefined,
      !requiresExactContext,
    );
  };

  const acceptSemanticCapture = (
    captured: UiSnapshotWithContext,
    stepIndex: number,
    actionType: SemanticActionType,
  ): void => {
    assertSemanticWindowTransition(captured, stepIndex, actionType);
    state.lastKnownElements = captured.snapshot.elements;
    if (captured.windowContext !== undefined) {
      state.baseWindowContext = captured.windowContext;
      state.lastKnownWindowContext = captured.windowContext;
    }
  };

  const takeSettledCapture = (stepIndex: number): UiSnapshotWithContext | null => {
    const reusable = state.settledCapture?.forStepIndex === stepIndex ? state.settledCapture.captured : null;
    state.settledCapture = null;
    return reusable;
  };

  const captureLiveSemanticSnapshot = async (
    stepIndex: number,
    actionType: "tapText" | "typeInto" | "scrollToText" | "tapAndWaitChange",
  ): Promise<UiSnapshotWithContext> => {
    // The preceding waitSettle capture already passed the post-flight guard and transition check
    // inside this queue barrier, with no input or wait since: same freshness as a new capture.
    const reusable = takeSettledCapture(stepIndex);
    if (reusable !== null) {
      state.guardFresh = true;
      return reusable;
    }
    // Semantic targeting always reads the live tree so cached snapshots (up to 15s old)
    // inherited from a prior ref action can never drive tapText/typeInto.
    const captured = await captureUiSnapshotWithContextInQueue(
      transport,
      device.serial,
      snapshotOpts as CaptureUiSnapshotOptions,
    );
    acceptSemanticCapture(captured, stepIndex, actionType);
    state.guardFresh = true;
    return captured;
  };

  const waitForTapChange = async (
    i: number, action: Extract<UiAction, { type: "tapAndWaitChange" }>, beforeHash: string,
  ): Promise<void> => {
    state.tapChangeSent = true;
    state.armNavigation(i, expectedStateHash);
    const start = Date.now();
    let slept = 0;
    const remaining = () => action.timeoutMs - (options.sleep ? slept : Date.now() - start);
    const pause = async (ms: number) => {
      await sleepImpl(ms);
      slept += ms;
    };
    const changed = (capture: UiSnapshotWithContext) => {
      // Check the post-flight window even when the tree raced an activity change.
      if (capture.contextChangedDuringCapture) {
        // A ref remains pinned if the package changed mid-read. Same-package
        // activity changes can still be sampled again without repeating the tap.
        assertSemanticWindowTransition(capture, i, action.type, true, action.ref === undefined);
        if (capture.windowContext) state.baseWindowContext = capture.windowContext;
        return false;
      }
      acceptSemanticCapture(capture, i, action.type);
      return capture.snapshot.stateHash !== beforeHash &&
        (action.waitForText === undefined ||
          findUiTextMatches(capture.snapshot.elements, action.waitForText).length > 0);
    };
    while (true) {
      try {
        const live = await captureUiSnapshotWithContextInQueue(
          transport, device.serial, snapshotOpts as CaptureUiSnapshotOptions,
        );
        if (changed(live)) {
          const budget = remaining();
          if (budget <= 0) break;
          const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
            ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
            settleTimeoutMs: budget,
            ...(options.sleep ? { sleep: pause } : {}),
          });
          if (changed(settled) && !settled.settleAbortedByError) {
            state.settledCapture = { forStepIndex: i + 1, captured: settled };
            break;
          }
        }
      } catch (error) {
        if (!(error instanceof PalmoError) || !error.retryable ||
            (error.code !== "UI_DUMP_FAILED" && error.code !== "ADB_TIMEOUT")) throw error;
      }
      const delay = Math.min(100, remaining());
      if (delay <= 0) {
        throw new PalmoError({
          code: "UI_ACTION_FAILED",
          message: `Timed out after ${action.timeoutMs}ms in step ${i + 1} (tapAndWaitChange) after ${state.executedSteps.length} executed step(s).`,
          retryable: false,
        });
      }
      await pause(delay);
    }
    // Transfer only an unused authorization to the immediately following wait.
    if (state.navigationStep === i && actions[i + 1]?.type === "waitSettle") {
      state.navigationStep = i + 1;
    }
    state.tapChangeSent = false;
  };

  return { captureLiveSemanticSnapshot, takeSettledCapture, acceptSemanticCapture, waitForTapChange };
}

export type Semantic = ReturnType<typeof createSemantic>;
