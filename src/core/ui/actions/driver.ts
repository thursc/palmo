import { buildShellCommand } from "../../adb/escape.js";
import { PalmoError } from "../../types.js";
import { DEFAULT_SWIPE_DURATION_MS, type ControlDisplayHint, type FastUiSession } from "../scrcpy.js";
import { type UiAction } from "./types.js";
import { assertInputCommandSucceeded } from "./input.js";
import { type BatchContext } from "./context.js";
import { type Guards } from "./guards.js";

export function createDriver(ctx: BatchContext, guards: Guards) {
  const { transport, device, options, requestedDriver, shellOpts, state } = ctx;
  const { ensureGuardFresh, ensurePreMutationHashUnchanged } = guards;

  const acquireScrcpySession = async (
    stepIndex: number,
    actionType: UiAction["type"],
    optionsForStep?: {
      readonly ref?: string;
      readonly allowSamePackageTransition?: boolean;
    },
  ): Promise<{ readonly session: FastUiSession | null; readonly reconnected: boolean }> => {
    if (!state.useScrcpy || options.scrcpyManager === undefined) {
      return { session: null, reconnected: false };
    }
    if (state.activeScrcpySession !== null && state.activeScrcpySession.isOpen) {
      return { session: state.activeScrcpySession, reconnected: false };
    }
    const previousWarm = options.scrcpyManager.getActiveSession(device.serial);
    try {
      const session = await options.scrcpyManager.getSession(
        transport,
        device.serial,
        options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
      );
      state.activeScrcpySession = session;
      state.acquiredScrcpy = true;
      state.actualDriver = "scrcpy";

      // Opening or reconnecting a scrcpy session can take seconds; re-validate
      // screen state/context and strict privacy guard after connection before injecting input.
      const reconnected = previousWarm === undefined || session !== previousWarm;
      if (reconnected) {
        state.invalidate();
        if (optionsForStep?.ref === undefined) {
          await ensurePreMutationHashUnchanged(stepIndex, actionType);
          await ensureGuardFresh(
            stepIndex,
            actionType,
            undefined,
            optionsForStep?.allowSamePackageTransition === true,
          );
        }
      }
      return { session, reconnected };
    } catch (error) {
      if (
        requestedDriver === "auto" &&
        !state.hasMutated &&
        error instanceof PalmoError &&
        (error.code === "SCRCPY_UNAVAILABLE" || error.code === "SCRCPY_SESSION_ERROR")
      ) {
        state.useScrcpy = false;
        state.actualDriver = "adb";
        state.activeScrcpySession = null;
        state.invalidate();
        if (optionsForStep?.ref === undefined) {
          await ensurePreMutationHashUnchanged(stepIndex, actionType);
          await ensureGuardFresh(
            stepIndex,
            actionType,
            undefined,
            optionsForStep?.allowSamePackageTransition === true,
          );
        }
        return { session: null, reconnected: true };
      }
      throw error;
    }
  };

  const runOnScrcpySession = async (
    session: FastUiSession,
    stepIndex: number,
    actionType: UiAction["type"],
    operation: (activeSession: FastUiSession) => Promise<void>,
    redactError = false,
  ): Promise<void> => {
    try {
      await operation(session);
    } catch (error) {
      state.activeScrcpySession = null;
      if (options.scrcpyManager !== undefined) {
        await options.scrcpyManager.invalidateSession(device.serial, session);
      }
      if (redactError) {
        if (
          error instanceof PalmoError &&
          (error.code === "INVALID_ARGUMENTS" ||
            error.code === "POLICY_BLOCKED" ||
            error.code === "STALE_UI_STATE")
        ) {
          throw error;
        }
        throw new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `scrcpy UI action step ${stepIndex + 1} (${actionType}) failed after ${state.executedSteps.length} executed step(s) (input text redacted).`,
          retryable: true,
        });
      }
      if (error instanceof PalmoError) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: `scrcpy UI action step ${stepIndex + 1} (${actionType}) failed after ${state.executedSteps.length} executed step(s): ${detail}`,
        retryable: true,
      });
    }
  };

  const displayHint = (): ControlDisplayHint | undefined => {
    const rotation = (state.lastKnownSnapshot ?? state.initialSnapshot)?.rotation;
    if (rotation !== null && rotation !== undefined) return { rotation };
    const context = state.baseWindowContext;
    if (!context || context.hasConflictingRotations) return undefined;
    for (const entry of context.displayRotations) {
      const match = /:(?:default|0)#\d+=([0-3])$/.exec(entry);
      if (match) return { rotation: Number(match[1]) };
    }
    return undefined;
  };

  const sendTap = async (
    i: number, type: UiAction["type"], session: FastUiSession | null, x: number, y: number,
  ): Promise<string> => {
    if (session !== null) {
      const hint = displayHint();
      await runOnScrcpySession(session, i, type, active => hint ? active.tap(x, y, hint) : active.tap(x, y));
      return `scrcpy:tap(${x},${y})`;
    }
    const cmd = buildShellCommand(["input", "tap", String(x), String(y)]);
    const res = await transport.shell(device.serial, cmd, shellOpts);
    assertInputCommandSucceeded(res, i, type, state.executedSteps.length);
    return cmd;
  };

  const sendSwipe = async (
    i: number, type: "swipe" | "scrollToText", session: FastUiSession | null,
    coords: [number, number, number, number], durationMs?: number, hint = displayHint(),
  ): Promise<string> => {
    if (session !== null) {
      await runOnScrcpySession(session, i, type, active => active.swipe(...coords, durationMs, hint));
      const [x1, y1, x2, y2] = coords;
      return `scrcpy:swipe(${x1},${y1}->${x2},${y2},${durationMs ?? DEFAULT_SWIPE_DURATION_MS}ms)`;
    }
    const argv = ["input", "swipe", ...coords.map(String)];
    if (durationMs !== undefined) argv.push(String(durationMs));
    const cmd = buildShellCommand(argv);
    const res = await transport.shell(device.serial, cmd, shellOpts);
    assertInputCommandSucceeded(res, i, type, state.executedSteps.length);
    return cmd;
  };

  return { acquireScrcpySession, runOnScrcpySession, sendTap, sendSwipe };
}

export type Driver = ReturnType<typeof createDriver>;
