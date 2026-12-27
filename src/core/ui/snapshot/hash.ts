import { createHash } from "node:crypto";

import type { UiElement } from "./types.js";

export function computeUiStateHash(elements: readonly UiElement[]): string {
  const canonical = elements.map((el) => [
    el.ref,
    el.class,
    el.text,
    el.contentDesc,
    el.resourceId,
    el.bounds.left,
    el.bounds.top,
    el.bounds.right,
    el.bounds.bottom,
    el.center.x,
    el.center.y,
    el.clickable,
    el.editable,
    el.scrollable,
    el.enabled,
    el.focused,
    el.checked,
    el.selected,
    el.checkable,
    el.longClickable,
    ...(el.errorText || el.paneTitle || el.heading
      ? [el.errorText ?? "", el.paneTitle ?? "", el.heading === true] : []),
  ]);

  const digest = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  return digest.slice(0, 16);
}
