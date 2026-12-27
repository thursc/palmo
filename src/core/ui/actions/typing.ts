import { buildShellCommand } from "../../adb/escape.js";
import { type ShellExecResult } from "../../adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  isSamePackageUiTransitionAllowed,
  type UiWindowContext,
} from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import { resolveAndroidKeyCode } from "../scrcpy.js";
import {
  captureSettledUiSnapshotInQueue,
  captureUiSnapshotWithContextInQueue,
  type CaptureSettledUiSnapshotOptions,
  type CaptureUiSnapshotOptions,
  type UiElement,
  type UiSnapshotWithContext,
} from "../snapshot.js";
import { resolveUiDaemonMode } from "../ui-daemon.js";
import { type UiAction } from "./types.js";
import { INPUT_FAILURE_RE, buildInputTextCommand, assertInputCommandSucceeded } from "./input.js";
import {
  findUiTextMatches, findValidFocusedEditable, isCompatibleRefTarget, resolveFocusedEditable,
  type TargetFailureDetails,
} from "./targeting.js";
import { type BatchContext } from "./context.js";
import { type Guards } from "./guards.js";
import { type Driver } from "./driver.js";
import { type Semantic } from "./semantic.js";

export function createTyping(ctx: BatchContext, guards: Guards, driver: Driver, semantic: Semantic) {
  const { transport, device, options, expectedStateHash, requestedDriver, sleepImpl, shellOpts, snapshotOpts, state } = ctx;
  const { ensureGuardFresh, ensurePreMutationHashUnchanged, resolveRefElement, assertTapTargetNotOccupied } = guards;
  const { acquireScrcpySession, runOnScrcpySession, sendTap } = driver;
  const { captureLiveSemanticSnapshot } = semantic;

  const TYPE_INTO_EDITABLE_FOCUS_TIMEOUT_MS = 600;
  const TYPE_INTO_TRANSITION_FOCUS_TIMEOUT_MS = 1_200;
  const MAX_FALLBACK_CLEAR_KEYS = 64;
  const DEFAULT_FALLBACK_CLEAR_KEYS = 32;
  const assertFocusWaitWindowContext = (
    currentContext: UiWindowContext | undefined,
    preTapContext: UiWindowContext | null,
    stepIndex: number,
  ): void => {
    if (currentContext === undefined) {
      return;
    }
    // Always block unexpected package/window drift during typeInto focus wait whenever
    // windowContext is available (regardless of guard mode).
    if (preTapContext !== null) {
      if (
        !areUiWindowContextsEquivalent(preTapContext, currentContext) &&
        !isSamePackageUiTransitionAllowed(preTapContext, currentContext)
      ) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI window/package changed while waiting for input focus in step ${stepIndex + 1} (typeInto) after ${state.executedSteps.length} executed step(s). Aborted before clearing or typing.`,
          retryable: true,
        });
      }
    }
    state.baseWindowContext = currentContext;
    state.lastKnownWindowContext = currentContext;
  };

  const waitForEditableFocus = async (
    tappedTarget: UiElement,
    preTapElements: readonly UiElement[],
    preTapFocusedEditables: readonly UiElement[],
    preTapWindowContext: UiWindowContext | null,
    stepIndex: number,
  ): Promise<UiElement | null> => {
    // R2-2(b): Always verify focus on the post-tap screen before clearing/typing/submitting,
    // even when the tapped target was already focused prior to the tap.
    const budgetMs = tappedTarget.editable
      ? TYPE_INTO_EDITABLE_FOCUS_TIMEOUT_MS
      : TYPE_INTO_TRANSITION_FOCUS_TIMEOUT_MS;
    const effectiveEnv = options.env ?? options.guardOptions?.env;
    const daemonMode = resolveUiDaemonMode(effectiveEnv, options.uiDaemonMode);
    let useDaemonThisLoop =
      options.uiDaemonManager !== undefined &&
      daemonMode !== "off" &&
      (typeof options.uiDaemonManager.isAvailable === "function"
        ? await options.uiDaemonManager.isAvailable(effectiveEnv)
        : true);

    const useWallClock = options.sleep === undefined;
    const startMs = useWallClock ? Date.now() : 0;
    let accumulatedElapsedMs = 0;
    let nextDelayMs = 80;
    let attempt = 0;

    while (true) {
      const elapsedMs = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
      const remainingMs = budgetMs - elapsedMs;
      if (attempt > 0 && remainingMs <= 0) {
        return null;
      }
      const sliceBudgetMs = attempt === 0 ? budgetMs : remainingMs;

      if (useDaemonThisLoop && options.uiDaemonManager !== undefined) {
        const quietMs = tappedTarget.editable ? 80 : 120;
        const attemptTimeoutMs = Math.max(1, Math.min(sliceBudgetMs, quietMs + 150));
        try {
          const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
            ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
            settleTimeoutMs: attemptTimeoutMs,
            quietMs,
            sleep: sleepImpl,
          });
          attempt += 1;
          assertFocusWaitWindowContext(settled.windowContext, preTapWindowContext, stepIndex);
          state.lastKnownSnapshot = settled.snapshot;
          state.guardFresh = !settled.contextChangedDuringCapture;
          const focusedEditable = findValidFocusedEditable(
            settled.snapshot.elements,
            tappedTarget,
            preTapElements,
            preTapFocusedEditables,
          );
          if (focusedEditable !== null) {
            return focusedEditable;
          }
          if (!useWallClock) {
            accumulatedElapsedMs += attemptTimeoutMs;
          }
          const afterElapsed = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
          const afterRemaining = budgetMs - afterElapsed;
          if (afterRemaining <= 0) {
            return null;
          }
          const delayMs = Math.min(nextDelayMs, afterRemaining);
          await sleepImpl(delayMs);
          accumulatedElapsedMs += delayMs;
          nextDelayMs = Math.min(160, nextDelayMs + 40);
          continue;
        } catch (error) {
          if (
            error instanceof PalmoError &&
            (error.code === "POLICY_BLOCKED" || error.code === "STALE_UI_STATE")
          ) {
            throw error;
          }
          // Fall through to adaptive polling for the remaining budget.
          useDaemonThisLoop = false;
          attempt += 1;
          continue;
        }
      }

      const pollElapsed = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
      const pollRemaining = budgetMs - pollElapsed;
      if (pollRemaining <= 0) {
        return null;
      }
      const delayMs = Math.min(nextDelayMs, pollRemaining);
      await sleepImpl(delayMs);
      accumulatedElapsedMs += delayMs;
      nextDelayMs = Math.min(160, nextDelayMs + 40);
      attempt += 1;

      let polled: UiSnapshotWithContext;
      try {
        polled = await captureUiSnapshotWithContextInQueue(
          transport,
          device.serial,
          snapshotOpts as CaptureUiSnapshotOptions,
        );
      } catch (error) {
        if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
          throw error;
        }
        return null;
      }
      assertFocusWaitWindowContext(polled.windowContext, preTapWindowContext, stepIndex);
      state.lastKnownSnapshot = polled.snapshot;
      state.guardFresh = !polled.contextChangedDuringCapture;
      const focusedEditable = findValidFocusedEditable(
        polled.snapshot.elements,
        tappedTarget,
        preTapElements,
        preTapFocusedEditables,
      );
      if (focusedEditable !== null) {
        return focusedEditable;
      }
    }
  };

  const clearFocusedField = async (
    stepIndex: number,
    focusedEditable: UiElement | null,
  ): Promise<void> => {
    await ensureGuardFresh(stepIndex, "typeInto", undefined, true);
    const comboCmd = buildShellCommand([
      "input",
      "keycombination",
      "KEYCODE_CTRL_LEFT",
      "KEYCODE_A",
    ]);
    const comboRes = await transport.shell(device.serial, comboCmd, shellOpts);
    const comboOutput = `${comboRes.stderr}\n${comboRes.stdout}`;
    const comboFailed =
      (comboRes.exitCode !== null && comboRes.exitCode !== 0) ||
      comboRes.truncated ||
      INPUT_FAILURE_RE.test(comboRes.stderr) ||
      INPUT_FAILURE_RE.test(comboRes.stdout) ||
      /\b(?:Unknown|Invalid)\s+(?:command|argument)/i.test(comboOutput);

    if (!comboFailed) {
      const delCmd = buildShellCommand(["input", "keyevent", "KEYCODE_DEL"]);
      const delRes = await transport.shell(device.serial, delCmd, shellOpts);
      assertInputCommandSucceeded(delRes, stepIndex, "typeInto", state.executedSteps.length, true);
      return;
    }

    // Fallback for Android 11 (SDK 30) where `input keycombination` is unavailable.
    const moveEndCmd = buildShellCommand(["input", "keyevent", "KEYCODE_MOVE_END"]);
    const moveEndRes = await transport.shell(device.serial, moveEndCmd, shellOpts);
    assertInputCommandSucceeded(moveEndRes, stepIndex, "typeInto", state.executedSteps.length, true);

    const delCount =
      focusedEditable !== null && focusedEditable.text.length > 0
        ? Math.min(focusedEditable.text.length, MAX_FALLBACK_CLEAR_KEYS)
        : DEFAULT_FALLBACK_CLEAR_KEYS;
    const delArgv = ["input", "keyevent", ...Array.from({ length: delCount }, () => "KEYCODE_DEL")];
    const delCmd = buildShellCommand(delArgv);
    const delRes = await transport.shell(device.serial, delCmd, shellOpts);
    assertInputCommandSucceeded(delRes, stepIndex, "typeInto", state.executedSteps.length, true);
  };

  const submitText = async (
    i: number,
    action: Extract<UiAction, { type: "type" | "typeInto" }>,
  ): Promise<string> => {
    if (action.type === "type" || action.ref === undefined) state.armNavigation(i + 1, expectedStateHash);
    state.guardFresh = false;
    await ensureGuardFresh(i, action.type, action.ref, true);
    const forceAdbEnter =
      requestedDriver === "auto" && state.useScrcpy && resolveAndroidKeyCode("ENTER") === null;
    state.usedAdbForKey ||= forceAdbEnter;
    if (!forceAdbEnter) {
      const enterResult = await acquireScrcpySession(i, action.type, { allowSamePackageTransition: true });
      if (enterResult.reconnected) await ensureGuardFresh(i, action.type, action.ref, true);
      if (enterResult.session !== null) {
        await runOnScrcpySession(enterResult.session, i, action.type, session => session.key("ENTER"), true);
        return "+scrcpy:key(ENTER)";
      }
    }
    const enterCmd = buildShellCommand(["input", "keyevent", "ENTER"]);
    let enterRes: ShellExecResult;
    try {
      enterRes = await transport.shell(device.serial, enterCmd, shellOpts);
    } catch (error) {
      throw new PalmoError({
        code: error instanceof PalmoError ? error.code : "ADB_COMMAND_FAILED",
        message: `UI action step ${i + 1} (${action.type}) failed after ${state.executedSteps.length} executed step(s) (input text redacted).`,
        retryable: error instanceof PalmoError ? error.retryable : true,
      });
    }
    assertInputCommandSucceeded(enterRes, i, action.type, state.executedSteps.length, true);
    return "+" + enterCmd;
  };

  const focusTarget = async (i: number, action: Extract<UiAction, { type: "typeInto" }>) => {
    let target: UiElement;
    let preTapElements: readonly UiElement[] = [];
    let preTapFocusedEditables: readonly UiElement[] = [];
    let preTapWindowContext: UiWindowContext | null = state.baseWindowContext;

    if (action.ref !== undefined) {
      target = (await resolveRefElement(action.ref, i, "typeInto")).element;
      await ensureGuardFresh(i, "typeInto", action.ref);
      preTapElements =
        state.lastKnownSnapshot?.elements ?? state.initialSnapshot?.elements ?? [];
      preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
      preTapWindowContext = state.lastKnownWindowContext ?? state.baseWindowContext;
    } else {
      await ensurePreMutationHashUnchanged(i, "typeInto");
      const liveCapture = await captureLiveSemanticSnapshot(i, "typeInto");
      preTapElements = liveCapture.snapshot.elements;
      preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
      preTapWindowContext = liveCapture.windowContext ?? state.baseWindowContext;
      const matches = findUiTextMatches(preTapElements, action.textMatch!, {
        exact: action.exact === true,
        preferEditable: true,
      });
      const first = matches[0];
      if (first === undefined) {
        throw new PalmoError({
          code: "ELEMENT_NOT_FOUND",
          message: `No UI input matching "${action.textMatch!}" was found on screen (step ${i + 1}, after ${state.executedSteps.length} executed step(s)).`,
          retryable: true,
          details: {
            reason: "target_disappeared", stepIndex: i, actionType: action.type,
          } satisfies TargetFailureDetails,
        });
      }
      target = first;
    }

    const focusSessionResult = await acquireScrcpySession(
      i,
      "typeInto",
      action.ref !== undefined
        ? { ref: action.ref }
        : { allowSamePackageTransition: state.hasMutated },
    );
    if (focusSessionResult.reconnected) {
      if (action.ref !== undefined) {
        target = (await resolveRefElement(action.ref, i, "typeInto")).element;
        preTapElements =
          state.lastKnownSnapshot?.elements ?? state.initialSnapshot?.elements ?? [];
        preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
        preTapWindowContext = state.lastKnownWindowContext ?? state.baseWindowContext;
      } else {
        state.snapshotDirty = true;
        const liveCapture = await captureLiveSemanticSnapshot(i, "typeInto");
        preTapElements = liveCapture.snapshot.elements;
        preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
        preTapWindowContext = liveCapture.windowContext ?? state.baseWindowContext;
        const matches = findUiTextMatches(preTapElements, action.textMatch!, {
          exact: action.exact === true,
          preferEditable: true,
        });
        const revalidated = matches[0];
        if (revalidated === undefined) {
          throw new PalmoError({
            code: "ELEMENT_NOT_FOUND",
            message: `UI input matching "${action.textMatch!}" disappeared after scrcpy reconnect (step ${i + 1}, after ${state.executedSteps.length} executed step(s)).`,
            retryable: true,
            details: {
              reason: "target_disappeared", stepIndex: i, actionType: action.type,
            } satisfies TargetFailureDetails,
          });
        }
        target = revalidated;
      }
      await ensureGuardFresh(i, "typeInto", action.ref ?? target.ref, state.hasMutated);
    }

    if (action.ref === undefined) {
      assertTapTargetNotOccupied(target, preTapElements, i, "typeInto");
    }
    await sendTap(i, "typeInto", focusSessionResult.session, target.center.x, target.center.y);

    state.mutated();

    const focusedEditable = await waitForEditableFocus(
      target,
      preTapElements,
      preTapFocusedEditables,
      preTapWindowContext,
      i,
    );
    if (focusedEditable === null) {
      throw new PalmoError({
        code: "UI_ACTION_FAILED",
        message: `Failed to confirm editable focus on target before clearing or typing in step ${i + 1} (typeInto) after ${state.executedSteps.length} executed step(s) (input text redacted).`,
        retryable: true,
      });
    }

    return { target, focusedEditable };
  };

  const readFocusedField = async (i: number): Promise<UiElement> => {
    const { snapshot } = await captureLiveSemanticSnapshot(i, "typeInto");
    if (!state.hasMutated && expectedStateHash !== undefined &&
        (snapshot.stateHash !== expectedStateHash || snapshot.rotation !== state.initialSnapshot?.rotation)) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI state changed before typing in step ${i + 1} (typeInto).`,
        retryable: true,
      });
    }
    return resolveFocusedEditable(snapshot.elements, i);
  };

  const typeInto = async (i: number, action: Extract<UiAction, { type: "typeInto" }>): Promise<void> => {
    const useFocus = action.ref === undefined && action.textMatch === undefined;
    let target: UiElement;
    let focusedEditable: UiElement;
    if (useFocus) {
      target = await readFocusedField(i);
      focusedEditable = target;
    } else {
      ({ target, focusedEditable } = await focusTarget(i, action));
    }

    if (action.clearFirst === true) {
      await clearFocusedField(i, focusedEditable);
      state.mutated();
    }

    await ensureGuardFresh(i, "typeInto", action.ref, true);
    const textResult = await acquireScrcpySession(i, "typeInto", {
      allowSamePackageTransition: true,
    });
    if (textResult.reconnected) {
      await ensureGuardFresh(i, "typeInto", action.ref, true);
      if (useFocus) {
        const current = await readFocusedField(i);
        if (!isCompatibleRefTarget(target, current)) {
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `Focused field changed during scrcpy reconnect in step ${i + 1} (typeInto).`,
            retryable: true,
          });
        }
        target = current;
      }
    }

    let stepCommand: string;
    if (textResult.session !== null) {
      await runOnScrcpySession(
        textResult.session,
        i,
        "typeInto",
        (session) => session.type(action.text),
        true,
      );
      stepCommand = "scrcpy:type(<redacted>)";
    } else {
      const textCmd = buildInputTextCommand(action.text);
      let textRes: ShellExecResult;
      try {
        textRes = await transport.shell(device.serial, textCmd, shellOpts);
      } catch (error) {
        const code = error instanceof PalmoError ? error.code : "ADB_COMMAND_FAILED";
        const retryable = error instanceof PalmoError ? error.retryable : true;
        throw new PalmoError({
          code,
          message: `UI action step ${i + 1} (typeInto) failed after ${state.executedSteps.length} executed step(s) (input text redacted).`,
          retryable,
        });
      }
      assertInputCommandSucceeded(textRes, i, "typeInto", state.executedSteps.length, true);
      stepCommand = "'input' 'text' <redacted>";
    }

    if (action.submit === true) stepCommand += await submitText(i, action);

    state.mutated();
    state.executedSteps.push({
      index: i,
      type: "typeInto",
      ref: action.ref ?? target.ref,
      command: stepCommand,
    });
  };
  const typeText = async (i: number, action: Extract<UiAction, { type: "type" }>): Promise<void> => {
    if (action.ref !== undefined) {
      let element = (await resolveRefElement(action.ref, i, "type")).element;
      await ensureGuardFresh(i, "type", action.ref);

      const focusResult = await acquireScrcpySession(i, "type", { ref: action.ref });
      if (focusResult.reconnected) {
        element = (await resolveRefElement(action.ref, i, "type")).element;
        await ensureGuardFresh(i, "type", action.ref);
      }

      await sendTap(i, "type", focusResult.session, element.center.x, element.center.y);

      state.mutated();
    } else {
      await ensurePreMutationHashUnchanged(i, "type");
    }

    // In strict mode, re-verify guard & window context before injecting text (also protects after focus tap).
    const allowSamePackage = action.ref !== undefined || state.hasMutated;
    await ensureGuardFresh(i, "type", action.ref, allowSamePackage);
    let stepCommand: string;
    const textResult = await acquireScrcpySession(
      i,
      "type",
      action.ref !== undefined
        ? { ref: action.ref }
        : { allowSamePackageTransition: allowSamePackage },
    );
    if (action.ref !== undefined && textResult.reconnected) {
      const revalidatedTarget = (await resolveRefElement(action.ref, i, "type")).element;
      if (!revalidatedTarget.focused) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI target "${action.ref}" lost focus after scrcpy reconnect/fallback before injecting text in step ${i + 1} (type ref=${action.ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
          details: {
            reason: "target_shifted", ref: action.ref, stepIndex: i, actionType: action.type,
          } satisfies TargetFailureDetails,
        });
      }
      await ensureGuardFresh(i, "type", action.ref, true);
    }
    if (textResult.session !== null) {
      await runOnScrcpySession(
        textResult.session,
        i,
        "type",
        (session) => session.type(action.text),
        true,
      );
      stepCommand = "scrcpy:type(<redacted>)";
    } else {
      const textCmd = buildInputTextCommand(action.text);
      let textRes: ShellExecResult;
      try {
        textRes = await transport.shell(device.serial, textCmd, shellOpts);
      } catch (error) {
        const code = error instanceof PalmoError ? error.code : "ADB_COMMAND_FAILED";
        const retryable = error instanceof PalmoError ? error.retryable : true;
        throw new PalmoError({
          code,
          message: `UI action step ${i + 1} (type) failed after ${state.executedSteps.length} executed step(s) (input text redacted).`,
          retryable,
        });
      }
      assertInputCommandSucceeded(textRes, i, "type", state.executedSteps.length, true);
      stepCommand = "'input' 'text' <redacted>";
    }

    state.mutated();
    if (action.submit === true) {
      stepCommand += await submitText(i, action);
      state.mutated();
    }

    const step: {
      index: number;
      type: "type";
      ref?: string;
      command: string;
    } = {
      index: i,
      type: "type",
      command: stepCommand,
    };
    if (action.ref !== undefined) {
      step.ref = action.ref;
    }
    state.executedSteps.push(step);
  };

  return { typeInto, typeText };
}
