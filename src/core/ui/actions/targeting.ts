import { PalmoError } from "../../types.js";
import { type UiBounds, type UiElement, type UiPoint, type UiSnapshot } from "../snapshot.js";
import { type UiAction } from "./types.js";

const MAX_REF_CENTER_DRIFT_PX = 24;
const MAX_REF_SIZE_DRIFT_RATIO = 0.25;
const ANCESTOR_CONTAIN_TOLERANCE_PX = 2;

export type TargetFailureReason = "target_disappeared" | "target_shifted" | "target_occupied";

/** `PalmoError.details` for target failures. Must never carry raw strings from the UI tree. */
export type TargetFailureDetails = {
  readonly reason: TargetFailureReason;
  readonly stepIndex: number;
  readonly actionType: UiAction["type"];
  readonly ref?: string;
  readonly candidateCount?: number;
};

export function normalizeUiMatchText(raw: string): string {
  return raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function getElementMatchKind(
  element: UiElement,
  normalizedQuery: string,
  exact: boolean,
): "exact" | "substring" | null {
  const normText = normalizeUiMatchText(element.text);
  const normDesc = normalizeUiMatchText(element.contentDesc);
  if (
    (normText.length > 0 && normText === normalizedQuery) ||
    (normDesc.length > 0 && normDesc === normalizedQuery)
  ) {
    return "exact";
  }
  if (exact) {
    return null;
  }
  if (
    (normText.length > 0 && normText.includes(normalizedQuery)) ||
    (normDesc.length > 0 && normDesc.includes(normalizedQuery))
  ) {
    return "substring";
  }
  return null;
}

function boundsContainWithTolerance(outer: UiBounds, inner: UiBounds): boolean {
  return (
    outer.left <= inner.left + ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.top <= inner.top + ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.right >= inner.right - ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.bottom >= inner.bottom - ANCESTOR_CONTAIN_TOLERANCE_PX
  );
}

export function boundsArea(bounds: UiBounds): number {
  return Math.max(0, bounds.right - bounds.left) * Math.max(0, bounds.bottom - bounds.top);
}

function findNearestClickableAncestor(
  elements: readonly UiElement[],
  target: UiElement,
): UiElement | null {
  let best: UiElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const candidate of elements) {
    if (candidate.ref === target.ref || !candidate.clickable || !candidate.enabled) {
      continue;
    }
    if (!boundsContainWithTolerance(candidate.bounds, target.bounds)) {
      continue;
    }
    const area = boundsArea(candidate.bounds);
    if (area < bestArea) {
      bestArea = area;
      best = candidate;
    }
  }
  return best;
}

export function findUiTextMatches(
  elements: readonly UiElement[],
  rawQuery: string,
  options: { readonly exact?: boolean; readonly preferEditable?: boolean } = {},
): readonly UiElement[] {
  const normalizedQuery = normalizeUiMatchText(rawQuery);
  if (normalizedQuery.length === 0) {
    return [];
  }
  const exact = options.exact === true;
  const preferEditable = options.preferEditable === true;

  const ranked: Array<{ readonly element: UiElement; readonly tier: number; readonly order: number }> = [];

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el === undefined || !el.enabled) {
      continue;
    }
    const matchKind = getElementMatchKind(el, normalizedQuery, exact);
    if (matchKind === null) {
      continue;
    }
    const isExact = matchKind === "exact";
    const isActionable = el.clickable || findNearestClickableAncestor(elements, el) !== null;

    if (preferEditable && el.editable) {
      ranked.push({ element: el, tier: isExact ? 0 : 1, order: i });
      continue;
    }

    // Always keep the matched text element itself so taps land on its bounds
    // (Android propagates touch events to the enclosing clickable ancestor).
    // Clickability/ancestor presence is used only as a ranking signal, and
    // exact normalized matches outrank clickable substring matches.
    if (preferEditable) {
      const tier = isExact ? (isActionable ? 2 : 3) : isActionable ? 4 : 5;
      ranked.push({ element: el, tier, order: i });
      continue;
    }

    const tier = isExact ? (isActionable ? 0 : 1) : isActionable ? 2 : 3;
    ranked.push({ element: el, tier, order: i });
  }

  ranked.sort((a, b) => a.tier - b.tier || a.order - b.order);

  const seen = new Set<string>();
  const result: UiElement[] = [];
  for (const item of ranked) {
    if (seen.has(item.element.ref)) {
      continue;
    }
    seen.add(item.element.ref);
    result.push(item.element);
  }
  return result;
}

function hasUniqueClassAndResourceId(
  elements: readonly UiElement[],
  target: UiElement,
): boolean {
  if (target.resourceId.length === 0) {
    return false;
  }
  let count = 0;
  for (const el of elements) {
    if (el.class === target.class && el.resourceId === target.resourceId) {
      count += 1;
      if (count > 1) {
        return false;
      }
    }
  }
  return count === 1;
}

function isSizeWithinDrift(original: UiElement, candidate: UiElement): boolean {
  const origWidth = original.bounds.right - original.bounds.left;
  const origHeight = original.bounds.bottom - original.bounds.top;
  const candWidth = candidate.bounds.right - candidate.bounds.left;
  const candHeight = candidate.bounds.bottom - candidate.bounds.top;
  return (
    Math.abs(origWidth - candWidth) <= origWidth * MAX_REF_SIZE_DRIFT_RATIO &&
    Math.abs(origHeight - candHeight) <= origHeight * MAX_REF_SIZE_DRIFT_RATIO
  );
}

function areEditableElementsWithinGeometry(a: UiElement, b: UiElement): boolean {
  if (a.class !== b.class || a.resourceId !== b.resourceId) {
    return false;
  }
  if (
    Math.abs(a.center.x - b.center.x) > MAX_REF_CENTER_DRIFT_PX ||
    Math.abs(a.center.y - b.center.y) > MAX_REF_CENTER_DRIFT_PX
  ) {
    return false;
  }
  return isSizeWithinDrift(a, b);
}

function isSamePreFocusedEditable(
  prev: UiElement,
  candidate: UiElement,
  preTapElements: readonly UiElement[],
  postTapElements: readonly UiElement[],
  tappedTarget: UiElement,
): boolean {
  if (prev.class !== candidate.class) {
    return false;
  }
  // R2-2(a): Same class + non-empty resourceId matches the pre-focused field at any position
  // (keyboard open/close shifts y under adjustResize).
  if (prev.resourceId.length > 0 && candidate.resourceId === prev.resourceId) {
    return true;
  }
  if (areEditableElementsWithinGeometry(prev, candidate)) {
    return true;
  }
  // A keyboard resize can move the old field. For identical anonymous fields require
  // both positions to remain distinct and a unique field under the tap in both trees.
  if (prev.resourceId.length === 0 && candidate.resourceId.length === 0) {
    if (prev.text === candidate.text && prev.contentDesc === candidate.contentDesc) {
      const sameField = (el: UiElement) => el.editable && el.class === prev.class && !el.resourceId &&
        el.text === prev.text && el.contentDesc === prev.contentDesc;
      if (preTapElements.filter(sameField).length !== postTapElements.filter(sameField).length) {
        return true;
      }
      // Scrolling can replace a row while preserving the field count and positions.
      const triggerStayed = postTapElements.some(el =>
        el.text === tappedTarget.text && el.contentDesc === tappedTarget.contentDesc &&
        areEditableElementsWithinGeometry(tappedTarget, el));
      if (!triggerStayed) return true;
      const sameTrigger = (el: UiElement) =>
        el.class === tappedTarget.class && el.resourceId === tappedTarget.resourceId &&
        el.text === tappedTarget.text && el.contentDesc === tappedTarget.contentDesc;
      if (preTapElements.filter(sameTrigger).length !== 1 ||
          postTapElements.filter(sameTrigger).length !== 1) {
        return true;
      }
      const underTap = (el: UiElement) =>
        el.editable && el.bounds.left <= tappedTarget.center.x && tappedTarget.center.x < el.bounds.right &&
        el.bounds.top <= tappedTarget.center.y && tappedTarget.center.y < el.bounds.bottom;
      const before = preTapElements.filter(underTap);
      const after = postTapElements.filter(underTap);
      const original = before[0];
      const oldFields = postTapElements.filter(el => el.editable && areEditableElementsWithinGeometry(prev, el));
      return !(
        before.length === 1 && original && !original.focused && sameField(original) &&
        areEditableElementsWithinGeometry(original, candidate) &&
        after.length === 1 && after[0] === candidate &&
        oldFields.length === 1 && sameField(oldFields[0]!) && !oldFields[0]!.focused &&
        postTapElements.filter(el => el.editable && el.focused).length === 1
      );
    }
    const preNoIdCount = preTapElements.filter(
      (el) => el.editable && el.class === prev.class && el.resourceId.length === 0,
    ).length;
    const postNoIdCount = postTapElements.filter(
      (el) => el.editable && el.class === candidate.class && el.resourceId.length === 0,
    ).length;
    if (preNoIdCount === 1 && postNoIdCount === 1) {
      return true;
    }
  }
  return false;
}

export function resolveFocusedEditable(
  elements: readonly UiElement[], stepIndex: number, previous?: UiElement,
): UiElement {
  const focused = elements.filter(el => el.editable && el.enabled && el.focused);
  if (previous && (focused.length !== 1 || !isCompatibleRefTarget(previous, focused[0]!))) {
    throw new PalmoError({
      code: "STALE_UI_STATE",
      message: `Focused field changed during scrcpy reconnect in step ${stepIndex + 1} (typeInto).`,
      retryable: true,
    });
  }
  if (focused.length === 0) {
    throw new PalmoError({
      code: "ELEMENT_NOT_FOUND",
      message: `No enabled editable field has focus in step ${stepIndex + 1} (typeInto).`,
      retryable: true,
      details: { reason: "target_disappeared", stepIndex, actionType: "typeInto" } satisfies TargetFailureDetails,
    });
  }
  if (focused.length > 1) {
    throw new PalmoError({
      code: "UI_ACTION_FAILED",
      message: `Multiple enabled editable fields have focus in step ${stepIndex + 1} (typeInto).`,
      retryable: true,
    });
  }
  return focused[0]!;
}

export function findValidFocusedEditable(
  postTapElements: readonly UiElement[],
  tappedTarget: UiElement,
  preTapElements: readonly UiElement[],
  preTapFocusedEditables: readonly UiElement[],
): UiElement | null {
  const focusedEditables = postTapElements.filter((el) => el.editable && el.focused);
  if (focusedEditables.length === 0) {
    return null;
  }
  if (tappedTarget.editable) {
    // R2-1: Accept a unique class+resourceId editable field at any position so keyboard
    // adjustResize (e.g. y=2250 -> y=1400) does not trigger false focus failures.
    if (hasUniqueClassAndResourceId(preTapElements, tappedTarget)) {
      const byId = focusedEditables.filter(
        (el) =>
          el.class === tappedTarget.class &&
          el.resourceId === tappedTarget.resourceId &&
          hasUniqueClassAndResourceId(postTapElements, el),
      );
      if (byId.length === 1) {
        return byId[0]!;
      }
      if (byId.length > 1) {
        return null;
      }
    }
    return (
      focusedEditables.find((el) => areEditableElementsWithinGeometry(tappedTarget, el)) ?? null
    );
  }
  // When tapping a non-editable trigger (e.g. fake search bar or field label),
  // require a genuinely new focused editable field rather than an already-focused sibling.
  return (
    focusedEditables.find(
      (el) =>
        !preTapFocusedEditables.some((prev) =>
          isSamePreFocusedEditable(prev, el, preTapElements, postTapElements, tappedTarget),
        ),
    ) ?? null
  );
}

export function isCompatibleRefTarget(
  original: UiElement,
  candidate: UiElement,
): boolean {
  if (
    original.class !== candidate.class ||
    original.resourceId !== candidate.resourceId ||
    original.editable !== candidate.editable ||
    original.clickable !== candidate.clickable
  ) {
    return false;
  }

  if (original.enabled && !candidate.enabled) {
    return false;
  }

  if (!original.editable) {
    if (original.text !== candidate.text || original.contentDesc !== candidate.contentDesc) {
      return false;
    }
  }

  if (
    Math.abs(original.center.x - candidate.center.x) > MAX_REF_CENTER_DRIFT_PX ||
    Math.abs(original.center.y - candidate.center.y) > MAX_REF_CENTER_DRIFT_PX
  ) {
    return false;
  }

  return isSizeWithinDrift(original, candidate);
}

function hasSameIdentity(a: UiElement, b: UiElement): boolean {
  return (
    a.class === b.class &&
    a.resourceId === b.resourceId &&
    a.text === b.text &&
    a.contentDesc === b.contentDesc
  );
}

/** Same field as `original` for diagnosis: identified editables keep their identity as text changes. */
function isSameTarget(original: UiElement, candidate: UiElement): boolean {
  if (original.editable && candidate.editable && original.resourceId.trim().length > 0) {
    return original.class === candidate.class && original.resourceId === candidate.resourceId;
  }
  return hasSameIdentity(original, candidate);
}

function coversPoint(element: UiElement, point: UiPoint): boolean {
  const { left, top, right, bottom } = element.bounds;
  return left <= point.x && point.x < right && top <= point.y && point.y < bottom;
}

function isInteractive(element: UiElement): boolean {
  return element.clickable || element.longClickable || element.editable;
}

/**
 * typeInto on a label or fake search bar expects its own input there: one enclosing the label or
 * enclosed by the bar. An input that only partially overlaps the target is a different control.
 */
function isExpectedInput(target: UiElement, layer: UiElement, actionType: UiAction["type"]): boolean {
  return (
    actionType === "typeInto" &&
    !target.editable &&
    layer.editable &&
    (boundsContainWithTolerance(layer.bounds, target.bounds) ||
      boundsContainWithTolerance(target.bounds, layer.bounds))
  );
}

/**
 * Whether a different interactive control covers the center of a target found in a single tree.
 * Dump order is not z-order, but ancestors always precede their descendants: only an earlier
 * element enclosing the target can be its container.
 */
export function isTapTargetOccupied(
  target: UiElement,
  elements: readonly UiElement[],
  actionType: UiAction["type"],
): boolean {
  const targetIndex = elements.indexOf(target);
  return elements.some((el, index) => {
    if (
      el === target ||
      !isInteractive(el) ||
      !coversPoint(el, target.center) ||
      isExpectedInput(target, el, actionType)
    ) {
      return false;
    }
    if (index < targetIndex) {
      return !boundsContainWithTolerance(el.bounds, target.bounds);
    }
    // A wrapper and its clickable child can expose the same label for a single control.
    const sharesLabel =
      (target.text.trim().length > 0 && el.text === target.text) ||
      (target.contentDesc.trim().length > 0 && el.contentDesc === target.contentDesc);
    return !(sharesLabel && boundsContainWithTolerance(target.bounds, el.bounds));
  });
}

/**
 * Whether a layer that was not already over (or around) the original target now covers `target`.
 * Each initial layer accounts for one unchanged layer, so new, duplicated, or newly interactive
 * ones count as occupiers wherever they appear in the dump. `target` is `original` itself when
 * it no longer exists in `after`.
 */
function hasNewLayerOver(
  original: UiElement,
  before: readonly UiElement[],
  target: UiElement,
  after: readonly UiElement[],
  actionType: UiAction["type"],
  includeNonInteractive: boolean,
): boolean {
  const originalIndex = before.indexOf(original);
  const targetIndex = after.indexOf(target);
  const known = before.flatMap((element, index) =>
    element !== original && coversPoint(element, original.center)
      ? [{ element, precedes: index < originalIndex }]
      : [],
  );
  return after.some((el, index) => {
    if (el === target || !coversPoint(el, target.center)) {
      return false;
    }
    const encloses = boundsContainWithTolerance(el.bounds, target.bounds);
    const enclosed = boundsContainWithTolerance(target.bounds, el.bounds);
    const knownIndex = known.findIndex(
      ({ element: prev, precedes }) =>
        prev.class === el.class &&
        prev.resourceId === el.resourceId &&
        prev.clickable === el.clickable &&
        prev.longClickable === el.longClickable &&
        prev.editable === el.editable &&
        (targetIndex === -1 || precedes === index < targetIndex) &&
        encloses === boundsContainWithTolerance(prev.bounds, original.bounds) &&
        enclosed === boundsContainWithTolerance(original.bounds, prev.bounds) &&
        // Containers and identified layers may update their own label (counters, state).
        (encloses || el.resourceId.trim().length > 0 || hasSameIdentity(prev, el)),
    );
    if (knownIndex !== -1) {
      known.splice(knownIndex, 1);
      return false;
    }
    return (
      (includeNonInteractive || isInteractive(el)) && !isExpectedInput(target, el, actionType)
    );
  });
}

export type RefTargetResolution =
  | { readonly element: UiElement }
  | {
      readonly element?: undefined;
      readonly failure: Pick<TargetFailureDetails, "reason" | "candidateCount">;
    };

/**
 * Re-locates a ref in a refreshed tree. A target that moved beyond the center tolerance is
 * recovered only when `allowRecovery` is set (the caller verified the same window) and it is
 * identified, unique in both complete trees, otherwise unchanged, and not covered.
 */
export function resolveRefTarget(
  original: UiElement,
  before: Pick<UiSnapshot, "elements" | "truncated">,
  after: Pick<UiSnapshot, "elements" | "truncated">,
  actionType: UiAction["type"],
  allowRecovery: boolean,
): RefTargetResolution {
  const isOccupied = (target: UiElement, includeNonInteractive: boolean): boolean =>
    hasNewLayerOver(
      original, before.elements, target, after.elements, actionType, includeNonInteractive,
    );
  const occupied: RefTargetResolution = { failure: { reason: "target_occupied" } };

  const compatible = after.elements.filter((el) => isCompatibleRefTarget(original, el));
  if (compatible.length === 1) {
    const element = compatible[0]!;
    return isOccupied(element, false) ? occupied : { element };
  }
  if (compatible.length > 1) {
    return { failure: { reason: "target_shifted", candidateCount: compatible.length } };
  }

  const candidates = after.elements.filter((el) => isSameTarget(original, el));
  const candidate = candidates[0];
  if (candidate === undefined) {
    return isOccupied(original, false) ? occupied : { failure: { reason: "target_disappeared" } };
  }
  if (candidates.length === 1) {
    // Displaced targets are held to a stricter bar: any new layer over them blocks recovery.
    if (isOccupied(candidate, true)) {
      return occupied;
    }
    const isIdentified = [original.resourceId, original.text, original.contentDesc].some(
      (value) => value.trim().length > 0,
    );
    if (
      allowRecovery &&
      isIdentified &&
      // A twin in the initial tree (or past the node limit) could be the one that survived.
      !before.truncated &&
      !after.truncated &&
      before.elements.filter((el) => isSameTarget(original, el)).length === 1 &&
      hasSameIdentity(original, candidate) &&
      original.clickable === candidate.clickable &&
      original.editable === candidate.editable &&
      original.enabled === candidate.enabled &&
      isSizeWithinDrift(original, candidate)
    ) {
      return { element: candidate };
    }
  }
  return { failure: { reason: "target_shifted", candidateCount: candidates.length } };
}
