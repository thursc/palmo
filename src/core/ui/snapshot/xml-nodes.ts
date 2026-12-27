import { isActionableUiElement, simplifyAndroidClassName, uiSemantics } from "./elements.js";
import { isUiLoadingIndicator } from "./readiness.js";
import type { UiBounds, UiElement } from "./types.js";

const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;
const EDITABLE_CLASS_RE =
  /(?:^|\.)(?:[A-Za-z0-9_$]*EditText|AutoCompleteTextView|MultiAutoCompleteTextView)$/;

export function parseUiBounds(raw: string): UiBounds | null {
  const match = BOUNDS_RE.exec(raw.trim());
  if (match === null) {
    return null;
  }

  const left = Number.parseInt(match[1] ?? "", 10);
  const top = Number.parseInt(match[2] ?? "", 10);
  const right = Number.parseInt(match[3] ?? "", 10);
  const bottom = Number.parseInt(match[4] ?? "", 10);

  if (
    !Number.isSafeInteger(left) ||
    !Number.isSafeInteger(top) ||
    !Number.isSafeInteger(right) ||
    !Number.isSafeInteger(bottom)
  ) {
    return null;
  }

  return { left, top, right, bottom };
}

export type UiNode = Omit<UiElement, "ref">;

/** Read a `<node>` that has a visible area; `null` when its bounds are missing, malformed or off-screen. */
export function readUiNode(attributes: Readonly<Record<string, string>>): UiNode | null {
  const bounds = attributes.bounds === undefined ? null : parseUiBounds(attributes.bounds);
  if (bounds === null) {
    return null;
  }
  const width = bounds.right - bounds.left;
  const height = bounds.bottom - bounds.top;
  if (width <= 0 || height <= 0 || bounds.right <= 0 || bounds.bottom <= 0) {
    return null;
  }

  const isTrue = (name: string): boolean => attributes[name] === "true";
  const rawClass = attributes.class ?? "";
  const password = isTrue("password");
  return {
    class: simplifyAndroidClassName(rawClass),
    text: password ? "" : attributes.text ?? "",
    contentDesc: password ? "" : attributes["content-desc"] ?? "",
    ...uiSemantics(
      password ? undefined : attributes["error-text"] ?? attributes.errorText ?? attributes.error,
      attributes["pane-title"] ?? attributes.paneTitle,
      isTrue("heading"),
    ),
    resourceId: attributes["resource-id"] ?? "",
    bounds,
    center: {
      x: Math.max(0, Math.floor((bounds.left + bounds.right) / 2)),
      y: Math.max(0, Math.floor((bounds.top + bounds.bottom) / 2)),
    },
    clickable: isTrue("clickable"),
    editable: isTrue("editable") || EDITABLE_CLASS_RE.test(rawClass.trim()),
    scrollable: isTrue("scrollable"),
    enabled: attributes.enabled !== "false",
    focused: isTrue("focused"),
    checked: isTrue("checked"),
    selected: isTrue("selected"),
    checkable: isTrue("checkable"),
    longClickable: isTrue("long-clickable"),
  };
}

export function isUsefulUiNode(node: UiNode): boolean {
  return (
    isActionableUiElement(node) ||
    node.text.trim().length > 0 ||
    node.contentDesc.trim().length > 0 ||
    Boolean(node.errorText || node.paneTitle || node.heading)
  );
}

/** A label-less, passive loading hint. Takes the raw class because `node.class` is already simplified. */
export function isLoadingUiNode(node: UiNode, rawClass: string): boolean {
  return node.enabled && isUiLoadingIndicator(rawClass, node.resourceId, node.text);
}
