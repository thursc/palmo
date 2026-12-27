import { shortenResourceId, simplifyAndroidClassName } from "./elements.js";
import type { UiElement, UiSnapshot } from "./types.js";

const LOADING_INDICATOR = /(?:^|[^a-z0-9])(?:progress[_-]?indicator|circular[_-]?progress|indeterminate|spinner|skeleton|shimmer|loading|loader)(?:$|[^a-z0-9])/i;
const PROGRESS_BAR = /(?:^|[^a-z0-9])progress[_-]?bar(?:$|[^a-z0-9])/i;
const LOADING_TEXT = /^(?:carregando|loading|aguarde|please wait|buscando|searching|conectando|connecting|inicializando|initializing)[.\u2026\s]*$/i;

export function isUiLoadingIndicator(cls: string, resourceId: string, text: string, actionable = false): boolean {
  const name = simplifyAndroidClassName(cls);
  if (/^(?:spinner|swiperefresh(?:layout)?)$|seekbar|slider/i.test(name)) return false;
  const identity = (name + " " + shortenResourceId(resourceId)).replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const bar = PROGRESS_BAR.test(identity);
  if (bar && /^(?:\d+(?:[.,]\d+)?%?|[\d:]+)$/.test(text.trim())) return false;
  return !actionable && (LOADING_INDICATOR.test(identity) || bar);
}

// Keep passive loading hints local to the captured array, outside public refs and stateHash.
export const loadingTrees = new WeakSet<readonly UiElement[]>();

export function assessUiReadiness({ elements }: Pick<UiSnapshot, "elements">): {
  ready: boolean;
  reason: "ok" | "empty" | "splash_like" | "loading_indicator" | "loading_text";
} {
  if (elements.length === 0) {
    return { ready: false, reason: loadingTrees.has(elements) ? "loading_indicator" : "empty" };
  }
  const hasLabelContent = (el: UiElement) => el.text.trim().length > 0 || el.contentDesc.trim().length > 0 ||
    Boolean(el.errorText?.trim()) || Boolean(el.paneTitle?.trim());
  const loading = (value: string) => LOADING_TEXT.test(value.trim().replace(/\s+/g, " "));
  const loadingText = (el: UiElement) => loading(el.text) || loading(el.contentDesc);
  const hasContent = (el: UiElement) => hasLabelContent(el) && !loadingText(el) &&
    !isUiLoadingIndicator(el.class, el.resourceId, el.text);
  if (elements.some(el => el.enabled !== false && (el.editable ||
      ((el.clickable || el.longClickable || el.checkable) && hasContent(el))))) {
    return { ready: true, reason: "ok" };
  }
  const hasLoadingIndicator = loadingTrees.has(elements) || elements.some(el =>
    el.enabled !== false && isUiLoadingIndicator(el.class, el.resourceId, el.text));
  if (hasLoadingIndicator && !elements.some(hasContent)) {
    return { ready: false, reason: "loading_indicator" };
  }
  if (elements.some(loadingText)) return { ready: false, reason: "loading_text" };
  const dialog = elements.some(el => /^(?:alertTitle|message|dialog_title|dialog_message)$/i.test(shortenResourceId(el.resourceId)));
  if (elements.length <= 2 && !dialog && !elements.some(el => el.enabled !== false && el.scrollable)) {
    return { ready: false, reason: "splash_like" };
  }
  return { ready: true, reason: "ok" };
}
