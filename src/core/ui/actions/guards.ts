import {
  areUiWindowContextsEquivalent,
  assertUiAllowed,
  isSamePackageUiTransitionAllowed,
  type UiWindowContext,
} from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import {
  captureUiSnapshotWithContextInQueue,
  type CaptureUiSnapshotOptions,
  type UiElement,
} from "../snapshot.js";
import { type UiAction } from "./types.js";
import { isCompatibleRefTarget } from "./targeting.js";
import { type BatchContext } from "./context.js";

export function createGuards(ctx: BatchContext) {
  const { transport, device, expectedStateHash, accessOptions, snapshotOpts, state } = ctx;

  const assertWindowContextUnchanged = (
    currentContext: UiWindowContext | undefined,
    stepIndex: number,
    actionType: UiAction["type"],
    ref?: string,
    allowSamePackageTransition = false,
  ): void => {
    const useSemanticContext = allowSamePackageTransition && actionType !== "type" && actionType !== "key";
    const baseline = useSemanticContext ? state.baseWindowContext : state.initialWindowContext;
    if (
      accessOptions.mode !== "strict" ||
      baseline === null ||
      currentContext === undefined
    ) {
      return;
    }
    if (areUiWindowContextsEquivalent(baseline, currentContext)) {
      return;
    }
    if (
      allowSamePackageTransition &&
      isSamePackageUiTransitionAllowed(baseline, currentContext)
    ) {
      return;
    }
    const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
    throw new PalmoError({
      code: "STALE_UI_STATE",
      message: `UI window/activity context changed before step ${stepIndex + 1} (${targetLabel}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
      retryable: true,
    });
  };

  const ensureGuardFresh = async (
    stepIndex: number,
    actionType: UiAction["type"],
    ref?: string,
    allowSamePackageTransition = false,
    exactContext?: UiWindowContext,
  ): Promise<void> => {
    if (accessOptions.mode === "strict" && !state.guardFresh) {
      const access = await assertUiAllowed(transport, device.serial, accessOptions);
      if (exactContext) {
        if (!access.windowContext || !areUiWindowContextsEquivalent(exactContext, access.windowContext)) {
          throw new PalmoError({
            code: "STALE_UI_STATE", message: "Window changed while reading display size.", retryable: true,
          });
        }
      } else {
        assertWindowContextUnchanged(access.windowContext, stepIndex, actionType, ref, allowSamePackageTransition);
      }
      state.guardFresh = true;
    }
  };

  const ensurePreMutationHashUnchanged = async (
    stepIndex: number,
    actionType: UiAction["type"],
    ref?: string,
  ): Promise<void> => {
    // Before any mutation performed by this batch (e.g. after an initial wait or scrcpy connect),
    // expectedStateHash must still match the full screen hash exactly.
    if (!state.hasMutated && state.snapshotDirty && expectedStateHash !== undefined) {
      const refreshed = await captureUiSnapshotWithContextInQueue(
        transport,
        device.serial,
        snapshotOpts as CaptureUiSnapshotOptions,
      );
      state.guardFresh = true;

      if (refreshed.contextChangedDuringCapture) {
        const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI window/activity context changed while refreshing snapshot before step ${stepIndex + 1} (${targetLabel}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }
      assertWindowContextUnchanged(refreshed.windowContext, stepIndex, actionType, ref);

      if (
        state.initialSnapshot !== null &&
        refreshed.snapshot.rotation !== state.initialSnapshot.rotation
      ) {
        const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI rotation changed from ${String(state.initialSnapshot.rotation)} to ${String(refreshed.snapshot.rotation)} before step ${stepIndex + 1} (${targetLabel}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }

      if (refreshed.snapshot.stateHash !== expectedStateHash) {
        const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI state changed from "${expectedStateHash}" to "${refreshed.snapshot.stateHash}" before step ${stepIndex + 1} (${targetLabel}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }

      state.snapshotDirty = false;
    }
  };

  const resolveRefElement = async (
    ref: string,
    stepIndex: number,
    actionType: "tap" | "type" | "typeInto" | "tapAndWaitChange",
  ): Promise<{ element: UiElement; hash: string }> => {
    if (state.refsInvalidated) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `Batch refs expired after package change before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }
    const original = state.initialSnapshot?.elements.find((element) => element.ref === ref);
    if (original === undefined) {
      throw new PalmoError({
        code: "ELEMENT_NOT_FOUND",
        message: `UI element "${ref}" was not found in the current snapshot (step ${stepIndex + 1}, after ${state.executedSteps.length} executed step(s)).`,
        retryable: false,
      });
    }

    if (!state.snapshotDirty && state.initialSnapshot !== null) {
      return { element: original, hash: state.initialSnapshot.stateHash };
    }

    const refreshed = await captureUiSnapshotWithContextInQueue(
      transport,
      device.serial,
      snapshotOpts as CaptureUiSnapshotOptions,
    );
    state.guardFresh = true;

    if (refreshed.contextChangedDuringCapture) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI window/activity context changed while refreshing snapshot before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }
    assertWindowContextUnchanged(refreshed.windowContext, stepIndex, actionType, ref);

    if (
      !state.hasMutated &&
      expectedStateHash !== undefined &&
      refreshed.snapshot.stateHash !== expectedStateHash
    ) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI state changed from "${expectedStateHash}" to "${refreshed.snapshot.stateHash}" before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }

    if (
      state.initialSnapshot !== null &&
      refreshed.snapshot.rotation !== state.initialSnapshot.rotation
    ) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI rotation changed from ${String(state.initialSnapshot.rotation)} to ${String(refreshed.snapshot.rotation)} before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }

    // Always require a single unambiguous compatible candidate (even when the same ref index exists)
    // so an inserted sibling within center tolerance cannot hijack the original target.
    const compatible = refreshed.snapshot.elements.filter((element) =>
      isCompatibleRefTarget(original, element),
    );
    const resolved = compatible.length === 1 ? compatible[0] : undefined;

    if (resolved === undefined) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI target "${ref}" is no longer uniquely compatible or present on screen before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    }

    state.lastKnownSnapshot = refreshed.snapshot;
    if (refreshed.windowContext !== undefined) {
      state.lastKnownWindowContext = refreshed.windowContext;
    }
    state.snapshotDirty = false;
    return { element: resolved, hash: refreshed.snapshot.stateHash };
  };

  return { assertWindowContextUnchanged, ensureGuardFresh, ensurePreMutationHashUnchanged, resolveRefElement };
}

export type Guards = ReturnType<typeof createGuards>;
