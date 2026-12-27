import type { UiElement } from "./types.js";

export function simplifyAndroidClassName(rawClass: string): string {
  const trimmed = rawClass.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const dotIdx = trimmed.lastIndexOf(".");
  return dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : trimmed;
}

export function shortenResourceId(resourceId: string): string {
  const trimmed = resourceId.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const markerIdx = trimmed.indexOf(":id/");
  if (markerIdx >= 0) {
    const suffix = trimmed.slice(markerIdx + 4);
    if (suffix.length > 0) {
      return suffix;
    }
  }
  return trimmed;
}

export function isActionableUiElement(el: Omit<UiElement, "ref">): boolean {
  return el.clickable || el.longClickable || el.editable || el.scrollable || el.checkable;
}

export function uiSemantics(errorText: unknown, paneTitle: unknown, heading: unknown) {
  return {
    ...(typeof errorText === "string" && errorText.trim() ? { errorText } : {}),
    ...(typeof paneTitle === "string" && paneTitle.trim() ? { paneTitle } : {}),
    ...(heading === true ? { heading: true } : {}),
  };
}
