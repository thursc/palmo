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
import { isTapTargetOccupied, resolveRefTarget, type TargetFailureDetails } from "./targeting.js";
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
    const initialSnapshot = state.initialSnapshot;
    const original = initialSnapshot?.elements.find((element) => element.ref === ref);
    if (initialSnapshot === null || original === undefined) {
      throw new PalmoError({
        code: "ELEMENT_NOT_FOUND",
        message: `UI element "${ref}" was not found in the current snapshot (step ${stepIndex + 1}, after ${state.executedSteps.length} executed step(s)).`,
        retryable: false,
        details: {
          reason: "target_disappeared", ref, stepIndex, actionType,
        } satisfies TargetFailureDetails,
      });
    }

    if (!state.snapshotDirty) {
      return { element: original, hash: initialSnapshot.stateHash };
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

    if (refreshed.snapshot.rotation !== initialSnapshot.rotation) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI rotation changed from ${String(initialSnapshot.rotation)} to ${String(refreshed.snapshot.rotation)} before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
        details: {
          reason: "target_shifted", ref, stepIndex, actionType,
        } satisfies TargetFailureDetails,
      });
    }

    // Always require a single unambiguous compatible candidate (even when the same ref index exists)
    // so an inserted sibling within center tolerance cannot hijack the original target.
    // Recovering a displaced target also needs proof that this is still the same window, which
    // assertWindowContextUnchanged only provides in strict mode with both contexts available.
    const sameWindowVerified =
      accessOptions.mode === "strict" &&
      state.initialWindowContext !== null &&
      refreshed.windowContext !== undefined;
    const resolution = resolveRefTarget(
      original,
      initialSnapshot,
      refreshed.snapshot,
      actionType,
      sameWindowVerified,
    );

    if (resolution.element === undefined) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI target "${ref}" is no longer uniquely compatible or present on screen before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${state.executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
        details: { ...resolution.failure, ref, stepIndex, actionType } satisfies TargetFailureDetails,
      });
    }

    state.lastKnownSnapshot = refreshed.snapshot;
    if (refreshed.windowContext !== undefined) {
      state.lastKnownWindowContext = refreshed.windowContext;
    }
    state.snapshotDirty = false;
    return { element: resolution.element, hash: refreshed.snapshot.stateHash };
  };

  /** For targets found by text in a live tree, which have no earlier tree to compare against. */
  const assertTapTargetNotOccupied = (
    target: UiElement,
    elements: readonly UiElement[],
    stepIndex: number,
    actionType: UiAction["type"],
  ): void => {
    if (isTapTargetOccupied(target, elements, actionType)) {
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI target is covered by another control in step ${stepIndex + 1} (${actionType}) after ${state.executedSteps.length} executed step(s). No tap was sent to it. Re-capture snapshot and retry.`,
        retryable: true,
        details: { reason: "target_occupied", stepIndex, actionType } satisfies TargetFailureDetails,
      });
    }
  };

  return {
    assertWindowContextUnchanged, ensureGuardFresh, ensurePreMutationHashUnchanged,
    resolveRefElement, assertTapTargetNotOccupied,
  };
}

export type Guards = ReturnType<typeof createGuards>;
