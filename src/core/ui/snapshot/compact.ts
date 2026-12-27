import { isActionableUiElement, shortenResourceId } from "./elements.js";
import type { CompactUiSnapshot, UiElement, UiSnapshot } from "./types.js";

function uiLabelKey(el: UiElement): string {
  const { left, top, right, bottom } = el.bounds;
  return JSON.stringify([left, top, right, bottom, el.text.trim(), el.contentDesc.trim(), el.enabled]);
}

/**
 * Elements worth showing in `compact`. Drops only static nodes that have no label, or that
 * repeat the label and bounds of another element. Refs are never renumbered.
 */
export function selectCompactUiElements(elements: readonly UiElement[]): UiElement[] {
  const mustKeep = (el: UiElement): boolean =>
    isActionableUiElement(el) || el.focused || el.checked || el.selected ||
    Boolean(el.errorText || el.paneTitle || el.heading);
  const shownLabels = new Set(elements.filter(mustKeep).map(uiLabelKey));

  return elements.filter((el) => {
    if (mustKeep(el)) {
      return true;
    }
    if (el.text.trim().length === 0 && el.contentDesc.trim().length === 0) {
      return false;
    }
    const key = uiLabelKey(el);
    if (shownLabels.has(key)) {
      return false;
    }
    shownLabels.add(key);
    return true;
  });
}

export function formatCompactUiElement(el: UiElement): string {
  const parts: string[] = [el.ref, el.class.length > 0 ? el.class : "Node"];

  if (el.text.length > 0) {
    parts.push(JSON.stringify(el.text));
  }
  const trimmedDesc = el.contentDesc.trim();
  if (trimmedDesc.length > 0 && trimmedDesc !== el.text.trim()) {
    parts.push(`desc=${JSON.stringify(el.contentDesc)}`);
  }
  if (el.errorText?.trim()) parts.push(`err=${JSON.stringify(el.errorText)}`);
  if (el.paneTitle?.trim()) parts.push(`pane=${JSON.stringify(el.paneTitle)}`);
  if (el.heading) parts.push("h");
  const shortId = isActionableUiElement(el) ? shortenResourceId(el.resourceId) : "";
  if (shortId.length > 0) {
    parts.push(`#${shortId}`);
  }

  parts.push(`@(${el.center.x},${el.center.y})`);
  if (el.scrollable) {
    parts.push(`[${el.bounds.left},${el.bounds.top},${el.bounds.right},${el.bounds.bottom}]`);
  }

  const flags: string[] = [];
  if (el.clickable) flags.push("click");
  if (el.longClickable) flags.push("longClick");
  if (el.editable) flags.push("edit");
  if (el.scrollable) flags.push("scroll");
  if (el.checkable) flags.push("check");
  if (el.checked) flags.push("checked");
  if (el.focused) flags.push("focus");
  if (el.selected) flags.push("selected");
  if (!el.enabled) flags.push("disabled");
  if (flags.length > 0) {
    parts.push(`[${flags.join(",")}]`);
  }

  return parts.join(" ");
}

export function formatCompactUiSnapshot(snapshot: UiSnapshot): CompactUiSnapshot {
  const compact: {
    format: "compact";
    serial: string;
    stateHash: string;
    capturedAt: string;
    rotation: number | null;
    totalNodes: number;
    elementCount: number;
    truncated: boolean;
    elements: readonly string[];
    cleanupWarning?: string;
  } = {
    format: "compact",
    serial: snapshot.serial,
    stateHash: snapshot.stateHash,
    capturedAt: snapshot.capturedAt,
    rotation: snapshot.rotation,
    totalNodes: snapshot.totalNodes,
    elementCount: snapshot.elementCount,
    truncated: snapshot.truncated,
    elements: selectCompactUiElements(snapshot.elements).map(formatCompactUiElement),
  };
  if (snapshot.cleanupWarning !== undefined) {
    compact.cleanupWarning = snapshot.cleanupWarning;
  }
  return compact;
}
