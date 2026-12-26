import { PalmoError } from "../../types.js";
import {
  captureSettledUiSnapshotInQueue,
  captureUiSnapshotWithContextInQueue,
  type CaptureSettledUiSnapshotOptions,
  type CaptureUiSnapshotOptions,
  type UiSnapshotWithContext,
} from "../snapshot.js";
import { DEFAULT_UI_SETTLE_QUIET_MS, DEFAULT_UI_SETTLE_TIMEOUT_MS } from "../ui-daemon.js";
import { DEFAULT_WAIT_FOR_TEXT_MS, type UiAction } from "./types.js";
import { findUiTextMatches } from "./targeting.js";
import { type BatchContext } from "./context.js";
import { type Semantic } from "./semantic.js";

export function createWaits(ctx: BatchContext, semantic: Semantic) {
  const { transport, device, options, expectedStateHash, sleepImpl, snapshotOpts, state } = ctx;
  const { takeSettledCapture, acceptSemanticCapture } = semantic;

  const waitForText = async (i: number, action: Extract<UiAction, { type: "waitForText" }>): Promise<void> => {
    const timeoutMs = action.timeoutMs ?? DEFAULT_WAIT_FOR_TEXT_MS;
    const exact = action.exact === true;
    const useWallClock = options.sleep === undefined;
    const startMs = useWallClock ? Date.now() : 0;
    let accumulatedSleepMs = 0;
    let nextDelayMs = 100;
    let sawValidSnapshot = false;
    let lastError: unknown;
    const reusable = takeSettledCapture(i);
    let attempt = 0;

    while (true) {
      let captured: UiSnapshotWithContext | undefined;
      try {
        captured =
          attempt === 0 && reusable !== null
            ? reusable
            : await captureUiSnapshotWithContextInQueue(
                transport,
                device.serial,
                snapshotOpts as CaptureUiSnapshotOptions,
              );
        sawValidSnapshot = true;
      } catch (error) {
        if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
          throw error;
        }
        lastError = error;
      }
      attempt += 1;

      if (captured !== undefined) {
        acceptSemanticCapture(captured, i, "waitForText");
        const matches = findUiTextMatches(captured.snapshot.elements, action.text, { exact });
        if (matches.length > 0) {
          const waitedMs = useWallClock ? Math.max(0, Date.now() - startMs) : accumulatedSleepMs;
          state.invalidate();
          state.executedSteps.push({
            index: i,
            type: "waitForText",
            waitMs: waitedMs,
          });
          break;
        }
      }

      const elapsedMs = useWallClock ? Date.now() - startMs : accumulatedSleepMs;
      const remainingMs = timeoutMs - elapsedMs;
      if (remainingMs <= 0) {
        if (!sawValidSnapshot && lastError !== undefined) {
          throw lastError;
        }
        throw new PalmoError({
          code: "ELEMENT_NOT_FOUND",
          message: `Timed out after ${timeoutMs}ms waiting for text "${action.text}" (step ${i + 1}, after ${state.executedSteps.length} executed step(s)).`,
          retryable: true,
        });
      }

      const delayMs = Math.min(nextDelayMs, remainingMs);
      await sleepImpl(delayMs);
      accumulatedSleepMs += delayMs;
      nextDelayMs = Math.min(200, nextDelayMs + 50);
    }
  };
  const waitSettle = async (i: number, action: Extract<UiAction, { type: "waitSettle" }>): Promise<void> => {
    const expectedPackage =
      state.navigationStep !== i && state.baseWindowContext?.resumedPackages.length === 1
        ? state.baseWindowContext.resumedPackages[0]
        : undefined;
    const startMs = Date.now();
    const settleTimeoutMs = action.timeoutMs ?? DEFAULT_UI_SETTLE_TIMEOUT_MS;
    const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
      ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
      settleTimeoutMs,
      quietMs: action.quietMs ?? DEFAULT_UI_SETTLE_QUIET_MS,
      ...(expectedPackage !== undefined ? { expectedPackage } : {}),
      // Omitted unless injected, so the polling fallback budgets by wall clock.
      ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    });
    const waitMs = Math.max(0, Date.now() - startMs);
    acceptSemanticCapture(settled, i, "waitSettle");

    const hashPinned = !state.hasMutated && expectedStateHash !== undefined;
    if (
      hashPinned &&
      (settled.snapshot.stateHash !== expectedStateHash ||
        settled.snapshot.rotation !== state.initialSnapshot?.rotation)
    ) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI state changed from "${expectedStateHash}" to "${settled.snapshot.stateHash}" (rotation ${String(settled.snapshot.rotation)}) during step ${i + 1} (waitSettle) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }

    // A capture followed by a failed poll is no longer the latest observation: never reuse it.
    const reusable = !settled.settleAbortedByError;
    state.settledCapture = reusable ? { forStepIndex: i + 1, captured: settled, settleTimeoutMs } : null;
    state.snapshotDirty = !(hashPinned && reusable);
    // Non-semantic steps must still run their own live guard before injecting input.
    state.guardFresh = false;
    (state.activeScrcpySession ?? options.scrcpyManager?.getActiveSession(device.serial))
      ?.invalidateDisplayCache?.();
    state.executedSteps.push({ index: i, type: "waitSettle", waitMs });
  };

  return { waitForText, waitSettle };
}
