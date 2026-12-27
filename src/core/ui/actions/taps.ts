import { PalmoError } from "../../types.js";
import { captureSettledUiSnapshotInQueue, type UiBounds, type UiSnapshotWithContext } from "../snapshot.js";
import { resolveUiDaemonMode } from "../ui-daemon.js";
import { type UiAction } from "./types.js";
import { findUiTextMatches, type TargetFailureDetails } from "./targeting.js";
import { type BatchContext } from "./context.js";
import { type Guards } from "./guards.js";
import { type Driver } from "./driver.js";
import { type Semantic } from "./semantic.js";
import { viewportSignature, scrollGesture } from "./scroll.js";

export function createTaps(ctx: BatchContext, guards: Guards, driver: Driver, semantic: Semantic) {
  const { options, expectedStateHash, accessOptions, sleepImpl, state } = ctx;
  const { ensureGuardFresh, ensurePreMutationHashUnchanged, resolveRefElement, assertTapTargetNotOccupied } = guards;
  const { acquireScrcpySession, sendTap, sendSwipe } = driver;
  const { acceptSemanticCapture, captureLiveSemanticSnapshot, waitForTapChange } = semantic;

  const captureStableScroll = async (
    i: number, action: Extract<UiAction, { type: "scrollToText" }>,
  ): Promise<UiSnapshotWithContext> => {
    const manager = options.uiDaemonManager;
    const env = options.env ?? options.guardOptions?.env;
    if (manager && resolveUiDaemonMode(env, options.uiDaemonMode) !== "off" &&
        (typeof manager.isAvailable !== "function" || await manager.isAvailable(env))) {
      const settled = await captureSettledUiSnapshotInQueue(ctx.transport, ctx.device.serial, {
        ...ctx.snapshotOpts,
        quietMs: 120,
        settleTimeoutMs: Math.max(1, Math.floor(Math.min(options.timeoutMs ?? 600, 600))),
        waitForReady: false,
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      });
      acceptSemanticCapture(settled, i, action.type);
      if (settled.usedDaemonWaitSettle && !settled.settleAbortedByError && settled.daemonSettled === true) {
        state.guardFresh = true;
        return settled;
      }
      // A timeout, disabled events or generic polling can leave the target in motion.
    }
    let previous: UiSnapshotWithContext | undefined;
    let previousSignature: string | undefined;
    let previousBounds: UiBounds | undefined;
    // Budget only the pauses so even slow XML dumps get a second sample.
    const budget = options.timeoutMs ?? 720;
    for (let slept = 0; slept < budget;) {
      const delay = Math.min(120, budget - slept);
      await sleepImpl(delay);
      slept += delay;
      const current = await captureLiveSemanticSnapshot(i, action.type);
      const bounds = findUiTextMatches(current.snapshot.elements, action.text, { exact: action.exact })[0]?.bounds;
      const signature = viewportSignature(current.snapshot.elements);
      if ((previousSignature === signature && !bounds && !previousBounds) ||
          (bounds && previousBounds && bounds.left === previousBounds.left && bounds.top === previousBounds.top &&
           bounds.right === previousBounds.right && bounds.bottom === previousBounds.bottom)) {
        return current;
      }
      previousSignature = signature;
      previous = current;
      previousBounds = bounds;
    }
    // Unrelated animations must not prevent another swipe toward an absent target.
    if (previous && !previousBounds) return previous;
    throw new PalmoError({
      code: "STALE_UI_STATE",
      message: `List did not stabilize after scrolling in step ${i + 1}. No tap was sent.`,
      retryable: true,
      details: {
        reason: "target_shifted", stepIndex: i, actionType: action.type,
      } satisfies TargetFailureDetails,
    });
  };

  const tapTarget = async (i: number, action: Extract<UiAction, { type: "tap" | "tapAndWaitChange" }>): Promise<void> => {
    let command: string;
    if (action.type === "tap" && action.ref === undefined) {
      await ensurePreMutationHashUnchanged(i, "tap");
      await ensureGuardFresh(i, "tap");
      const { session } = await acquireScrcpySession(i, "tap");
      command = await sendTap(i, "tap", session, action.x!, action.y!);
      state.mutated();
    } else {
      const ref = action.ref!;
      // A cached ref can identify the target, but cannot provide the live pre-tap hash.
      if (action.type === "tapAndWaitChange" && (i > 0 || state.usedCache)) state.snapshotDirty = true;
      let target = await resolveRefElement(ref, i, action.type);
      await ensureGuardFresh(i, action.type, ref);
      const acquired = await acquireScrcpySession(i, action.type, { ref });
      if (acquired.reconnected) {
        target = await resolveRefElement(ref, i, action.type);
        await ensureGuardFresh(i, action.type, ref);
      }
      const { x, y } = target.element.center;
      command = await sendTap(i, action.type, acquired.session, x, y);
      state.mutated();
      if (action.type === "tapAndWaitChange") {
        await waitForTapChange(i, action, target.hash);
      }
    }
    state.executedSteps.push({
      index: i, type: action.type, command, ...(action.ref !== undefined ? { ref: action.ref } : {}),
    });
  };
  const tapText = async (i: number, action: Extract<UiAction, { type: "tapText" | "tapAndWaitChange" | "scrollToText" }>): Promise<void> => {
    await ensurePreMutationHashUnchanged(i, action.type);
    const targetIndex = action.type === "scrollToText" ? 0 : action.index ?? 0;
    let swipes = 0;
    let unchanged = 0;
    let live = await captureLiveSemanticSnapshot(i, action.type);
    while (true) {
      const target = findUiTextMatches(live.snapshot.elements, action.text!, {
        exact: action.exact === true,
      })[targetIndex];
      if (action.type === "scrollToText") {
        if (target && !action.tapOnFound) {
          state.invalidate();
          state.executedSteps.push({ index: i, type: action.type, ref: target.ref });
          break;
        }
        if (!target && (swipes >= action.maxSwipes || unchanged >= 2)) {
          throw new PalmoError({
            code: "ELEMENT_NOT_FOUND",
            message: `Text not found after ${swipes} swipes (step ${i + 1}, after ${state.executedSteps.length} executed step(s)).`,
            retryable: false,
            details: {
              reason: "target_disappeared", stepIndex: i, actionType: action.type,
            } satisfies TargetFailureDetails,
          });
        }
      } else if (!target) {
        throw new PalmoError({
          code: "ELEMENT_NOT_FOUND",
          message: `No UI element matching text "${action.text}" (index ${targetIndex}) was found on screen (step ${i + 1}, after ${state.executedSteps.length} executed step(s)).`,
          retryable: true,
          details: {
            reason: "target_disappeared", stepIndex: i, actionType: action.type,
          } satisfies TargetFailureDetails,
        });
      }

      const acquired = await acquireScrcpySession(i, action.type, {
        allowSamePackageTransition: state.hasMutated,
      });
      if (acquired.reconnected) {
        live = action.type === "scrollToText" && swipes > 0
          ? await captureStableScroll(i, action)
          : await captureLiveSemanticSnapshot(i, action.type);
        continue;
      }
      if (action.type === "scrollToText" && accessOptions.mode === "strict" && !live.windowContext) {
        throw new PalmoError({
          code: "STALE_UI_STATE", message: "Missing strict scroll window context.", retryable: true,
        });
      }
      if (action.type === "scrollToText" && !target) {
        const previousSignature = viewportSignature(live.snapshot.elements);
        const { coords, display } = await scrollGesture(ctx, live.snapshot, action.direction);
        await ensureGuardFresh(i, action.type, undefined, false, live.windowContext);
        await sendSwipe(i, action.type, acquired.session, coords, action.swipeDurationMs, display);
        state.mutated();
        swipes += 1;
        acquired.session?.invalidateDisplayCache?.();
        live = await captureStableScroll(i, action);
        unchanged = viewportSignature(live.snapshot.elements) === previousSignature ? unchanged + 1 : 0;
        continue;
      }

      assertTapTargetNotOccupied(target!, live.snapshot.elements, i, action.type);
      const { x, y } = target!.center;
      const command = await sendTap(i, action.type, acquired.session, x, y);
      state.mutated();
      if (action.type === "tapAndWaitChange") {
        await waitForTapChange(i, action, live.snapshot.stateHash);
      } else {
        state.armNavigation(i + 1, expectedStateHash);
      }
      state.executedSteps.push({ index: i, type: action.type, ref: target!.ref, command });
      break;
    }
  };

  return { tapTarget, tapText };
}
