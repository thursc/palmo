import { PalmoError } from "../../types.js";
import {
  DEFAULT_MAX_UI_NODES,
  computeUiStateHash,
  isUiLoadingIndicator,
  simplifyAndroidClassName,
  type UiBounds,
  type UiElement,
  type UiPoint,
  type UiSnapshot,
} from "../snapshot.js";
import type { UiDaemonNode, UiDaemonTreeLike } from "./types.js";

const EDITABLE_CLASS_RE =
  /(?:^|\.)(?:[A-Za-z0-9_$]*EditText|AutoCompleteTextView|MultiAutoCompleteTextView)$/;

export function convertDaemonTreeToUiSnapshot(
  serial: string,
  tree: UiDaemonTreeLike,
  options: { readonly maxNodes?: number; readonly capturedAt?: string } = {},
): UiSnapshot {
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_UI_NODES;
  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(maxNodes)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  const elements: UiElement[] = [];
  let truncated = tree.truncated === true;

  for (const node of tree.nodes) {
    if (!Array.isArray(node.bounds) || node.bounds.length !== 4) {
      continue;
    }
    const [left, top, right, bottom] = node.bounds;
    if (
      !Number.isSafeInteger(left) ||
      !Number.isSafeInteger(top) ||
      !Number.isSafeInteger(right) ||
      !Number.isSafeInteger(bottom)
    ) {
      continue;
    }

    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0 || right <= 0 || bottom <= 0) {
      continue;
    }

    const rawClass = typeof node.class === "string" ? node.class : "";
    const isPassword = node.password === true;
    // Defense-in-depth: never expose text or contentDesc from password fields
    // even if a daemon build accidentally populated them.
    const text = isPassword ? "" : typeof node.text === "string" ? node.text : "";
    const contentDesc = isPassword
      ? ""
      : typeof node.contentDesc === "string"
        ? node.contentDesc
        : "";
    const resourceId = typeof node.resourceId === "string" ? node.resourceId : "";
    const clickable = node.clickable === true;
    const longClickable = node.longClickable === true;
    const scrollable = node.scrollable === true;
    const checkable = node.checkable === true;
    const checked = node.checked === true;
    const enabled = node.enabled !== false;
    const focused = node.focused === true;
    const selected = node.selected === true;
    const editable =
      node.editable === true || EDITABLE_CLASS_RE.test(rawClass.trim());

    const isUseful =
      clickable ||
      longClickable ||
      editable ||
      scrollable ||
      checkable ||
      text.trim().length > 0 ||
      contentDesc.trim().length > 0 ||
      (enabled && isUiLoadingIndicator(rawClass, resourceId, text));

    if (!isUseful) {
      continue;
    }

    if (elements.length >= maxNodes) {
      truncated = true;
      continue;
    }

    const bounds: UiBounds = { left, top, right, bottom };
    const center: UiPoint = {
      x: Math.max(0, Math.floor((left + right) / 2)),
      y: Math.max(0, Math.floor((top + bottom) / 2)),
    };

    elements.push({
      ref: `e${elements.length + 1}`,
      class: simplifyAndroidClassName(rawClass),
      text,
      contentDesc,
      resourceId,
      bounds,
      center,
      clickable,
      editable,
      scrollable,
      enabled,
      focused,
      checked,
      selected,
      checkable,
      longClickable,
    });
  }

  const stateHash = computeUiStateHash(elements);
  const rotation =
    typeof tree.rotation === "number" && Number.isInteger(tree.rotation)
      ? tree.rotation
      : null;

  return {
    serial,
    stateHash,
    capturedAt: options.capturedAt ?? new Date().toISOString(),
    rotation,
    totalNodes:
      typeof tree.totalNodes === "number" && Number.isInteger(tree.totalNodes)
        ? tree.totalNodes
        : tree.nodes.length,
    elementCount: elements.length,
    truncated,
    elements,
  };
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseDaemonNode(raw: unknown): UiDaemonNode {
  if (!isPlainRecord(raw)) {
    throw new PalmoError({
      code: "UI_DAEMON_PROTOCOL_ERROR",
      message: "UI daemon returned a non-object node entry.",
      retryable: true,
    });
  }
  const rawBounds = raw.bounds;
  if (
    !Array.isArray(rawBounds) ||
    rawBounds.length !== 4 ||
    typeof rawBounds[0] !== "number" ||
    typeof rawBounds[1] !== "number" ||
    typeof rawBounds[2] !== "number" ||
    typeof rawBounds[3] !== "number"
  ) {
    throw new PalmoError({
      code: "UI_DAEMON_PROTOCOL_ERROR",
      message: "UI daemon returned a node with invalid bounds.",
      retryable: true,
    });
  }

  const password = raw.password === true;
  const node: {
    class: string;
    text: string;
    contentDesc: string;
    resourceId: string;
    package?: string;
    bounds: readonly [number, number, number, number];
    clickable: boolean;
    longClickable: boolean;
    scrollable: boolean;
    editable: boolean;
    focused: boolean;
    enabled: boolean;
    selected: boolean;
    password: boolean;
    checkable: boolean;
    checked: boolean;
    visible?: boolean;
  } = {
    class: typeof raw.class === "string" ? raw.class : "",
    text: password ? "" : typeof raw.text === "string" ? raw.text : "",
    contentDesc: password ? "" : typeof raw.contentDesc === "string" ? raw.contentDesc : "",
    resourceId: typeof raw.resourceId === "string" ? raw.resourceId : "",
    bounds: [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]],
    clickable: raw.clickable === true,
    longClickable: raw.longClickable === true,
    scrollable: raw.scrollable === true,
    editable: raw.editable === true,
    focused: raw.focused === true,
    enabled: raw.enabled !== false,
    selected: raw.selected === true,
    password,
    checkable: raw.checkable === true,
    checked: raw.checked === true,
  };
  if (typeof raw.package === "string") {
    node.package = raw.package;
  }
  if (typeof raw.visible === "boolean") {
    node.visible = raw.visible;
  }
  return node;
}
