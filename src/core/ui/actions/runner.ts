import { buildShellCommand } from "../../adb/escape.js";
import { type AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import { resolveAndroidKeyCode } from "../scrcpy.js";
import {
  assessUiReadiness,
  captureSettledUiSnapshotInQueue,
  type CaptureSettledUiSnapshotOptions,
  type UiSnapshot,
} from "../snapshot.js";
import { DEFAULT_UI_SETTLE_TIMEOUT_MS } from "../ui-daemon.js";
import {
  type ExecutedUiActionStep,
  type RunUiActionsOptions,
  type RunUiActionsResult,
  shouldAutoSettle,
} from "./types.js";
import { assertInputCommandSucceeded } from "./input.js";
import { prepareBatch, initializeBatch } from "./context.js";
import { createGuards } from "./guards.js";
import { createDriver } from "./driver.js";
import { createSemantic } from "./semantic.js";
import { createTyping } from "./typing.js";
import { createWaits } from "./waits.js";
import { createTaps } from "./taps.js";

export async function runUiActions(
  transport: AdbTransport,
  serial: string | undefined,
  options: RunUiActionsOptions,
): Promise<RunUiActionsResult> {
  const ctx = await prepareBatch(transport, serial, options);
  const { device, state, actions, shellOpts, snapshotOpts, resolvedMaxNodes, accessOptions, sleepImpl, requestedDriver } = ctx;
  return transport.enqueue(device.serial, async () => {
    await initializeBatch(ctx);
    const guards = createGuards(ctx);
    const driver = createDriver(ctx, guards);
    const semantic = createSemantic(ctx, guards);
    const typing = createTyping(ctx, guards, driver, semantic);
    const waits = createWaits(ctx, semantic);
    const taps = createTaps(ctx, guards, driver, semantic);
    const { ensureGuardFresh, ensurePreMutationHashUnchanged } = guards;
    const { acquireScrcpySession, runOnScrcpySession, sendSwipe } = driver;

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i];
      if (action === undefined) {
        continue;
      }

      if (action.type === "wait") {
        if (action.ms > 0) {
          await sleepImpl(action.ms);
        }
        // An async screen change, rotation, or sensitive window may appear during wait.
        state.invalidate();
        (state.activeScrcpySession ?? options.scrcpyManager?.getActiveSession(device.serial))
          ?.invalidateDisplayCache?.();
        state.executedSteps.push({
          index: i,
          type: "wait",
          waitMs: action.ms,
        });
        continue;
      }

      if (action.type === "tap" || (action.type === "tapAndWaitChange" && action.ref !== undefined)) {
        await taps.tapTarget(i, action);
        continue;
      }
      if (action.type === "tapText" || action.type === "tapAndWaitChange" || action.type === "scrollToText") {
        await taps.tapText(i, action);
        continue;
      }
      if (action.type === "waitForText") {
        await waits.waitForText(i, action);
        continue;
      }
      if (action.type === "waitSettle") {
        await waits.waitSettle(i, action);
        continue;
      }
      if (action.type === "typeInto") {
        await typing.typeInto(i, action);
        continue;
      }
      if (action.type === "type") {
        await typing.typeText(i, action);
        continue;
      }

      if (action.type === "swipe") {
        await ensurePreMutationHashUnchanged(i, "swipe");
        await ensureGuardFresh(i, "swipe");
        const swipeResult = await acquireScrcpySession(i, "swipe");
        const stepCommand = await sendSwipe(i, "swipe", swipeResult.session,
          [action.x1, action.y1, action.x2, action.y2], action.durationMs);

        state.mutated();

        state.executedSteps.push({
          index: i,
          type: "swipe",
          command: stepCommand,
        });
        continue;
      }

      // action.type === "key"
      await ensurePreMutationHashUnchanged(i, "key");
      const allowSamePackage = state.hasMutated;
      await ensureGuardFresh(i, "key", undefined, allowSamePackage);
      let stepCommand: string;
      // `input keyevent` accepts every Android key name; the scrcpy keycode map does not.
      const forceAdbKey =
        requestedDriver === "auto" && state.useScrcpy && resolveAndroidKeyCode(action.key) === null;
      state.usedAdbForKey ||= forceAdbKey;
      const keySession = forceAdbKey
        ? null
        : (
            await acquireScrcpySession(i, "key", {
              allowSamePackageTransition: allowSamePackage,
            })
          ).session;
      if (keySession !== null) {
        await runOnScrcpySession(keySession, i, "key", (session) =>
          session.key(action.key),
        );
        stepCommand = `scrcpy:key(${action.key})`;
      } else {
        const cmd = buildShellCommand(["input", "keyevent", action.key]);
        const res = await transport.shell(device.serial, cmd, shellOpts);
        assertInputCommandSucceeded(res, i, "key", state.executedSteps.length);
        stepCommand = cmd;
      }

      state.mutated();

      state.executedSteps.push({
        index: i,
        type: "key",
        command: stepCommand,
      });
    }

    let finalSnapshot: UiSnapshot | undefined;
    if (options.thenSnapshot === true) {
      const settleTimeoutMs = options.settleTimeoutMs ??
        (actions.some(shouldAutoSettle) ? DEFAULT_UI_SETTLE_TIMEOUT_MS : 0);
      const last = state.settledCapture;
      state.settledCapture = null;
      const settled = last?.forStepIndex === actions.length &&
        !last.captured.settleAbortedByError && !last.captured.contextChangedDuringCapture &&
        (settleTimeoutMs === 0 ||
          (assessUiReadiness(last.captured.snapshot).ready &&
            (options.settleTimeoutMs === undefined || last.settleTimeoutMs >= settleTimeoutMs)))
        ? last.captured
        : await captureSettledUiSnapshotInQueue(transport, device.serial, {
            ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
            settleTimeoutMs,
            ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
          });

      finalSnapshot = settled.snapshot;
      if (
        !settled.settleAbortedByError &&
        options.snapshotCache !== undefined &&
        !settled.contextChangedDuringCapture &&
        accessOptions.mode === "strict" &&
        settled.windowContext !== undefined
      ) {
        options.snapshotCache.set(device.serial, {
          snapshot: settled.snapshot,
          windowContext: settled.windowContext,
          maxNodes: resolvedMaxNodes,
          guardMode: accessOptions.mode,
        });
      }
    }

    const result: {
      serial: string;
      driver: "adb" | "scrcpy";
      initialStateHash: string | null;
      executedCount: number;
      steps: readonly ExecutedUiActionStep[];
      snapshot?: UiSnapshot;
    } = {
      serial: device.serial,
      driver: state.usedAdbForKey && !state.acquiredScrcpy ? "adb" : state.actualDriver,
      initialStateHash: state.baseStateHash,
      executedCount: state.executedSteps.length,
      steps: state.executedSteps,
    };

    if (finalSnapshot !== undefined) {
      result.snapshot = finalSnapshot;
    }

    return result;
  }).catch((error: unknown) => {
    if (!state.tapChangeSent) throw error;
    const detail = error instanceof PalmoError ? error.message.replace(" Re-capture snapshot and retry.", "") : "UI action failed.";
    const failure = new PalmoError({
      code: error instanceof PalmoError ? error.code : "UI_ACTION_FAILED",
      message: detail + " The tap was sent. Check the screen before repeating it.",
      retryable: false,
      ...(error instanceof PalmoError && error.details !== undefined ? { details: error.details } : {}),
    });
    failure.cause = error;
    throw failure;
  });
}
