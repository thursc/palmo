import type { ParsedWindowEntry } from "./types.js";

const WINDOW_TOKEN_RE = /^([0-9a-fA-F]+)\s+/;
const WINDOW_TITLE_WITH_USER_RE = /\bu\d+\s+(.+)$/;
const WINDOW_TITLE_FALLBACK_RE = /^[0-9a-fA-F]+\s+(.+)$/;
export const KEYGUARD_TITLE_RE =
  /\b(?:Keyguard|StatusBarKeyguard|KeyguardBouncer|KeyguardScrim|Bouncer)\b/i;
export const NOTIFICATION_SHADE_TITLE_RE = /\b(?:NotificationShade|StatusBarExpanded)\b/i;
export const CREDENTIAL_UI_RE =
  /\b(?:BiometricPrompt|ConfirmDeviceCredential|ConfirmLock(?:Pattern|Password|PIN)|GrantCredentialsPermission)\b/i;

export function expandComponentClassName(component: string): {
  readonly packageName: string;
  readonly fullClassName: string;
} | null {
  const slashIndex = component.indexOf("/");
  if (slashIndex <= 0 || slashIndex === component.length - 1) {
    return null;
  }
  const packageName = component.slice(0, slashIndex);
  const classPart = component.slice(slashIndex + 1);
  const fullClassName = classPart.startsWith(".") ? `${packageName}${classPart}` : classPart;
  return { packageName, fullClassName };
}

const COMPONENT_RE =
  /\b([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)(?=$|[\s},;)])/;
const COMPONENT_GLOBAL_RE = new RegExp(COMPONENT_RE.source, "g");

export function extractComponentFromText(text: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const match = COMPONENT_RE.exec(text);
  const pkg = match?.[1];
  const cls = match?.[2];
  if (pkg === undefined || cls === undefined) {
    return null;
  }
  return {
    packageName: pkg,
    component: `${pkg}/${cls}`,
  };
}

export function extractAllComponentsFromText(text: string): readonly {
  readonly packageName: string;
  readonly component: string;
}[] {
  const results: { readonly packageName: string; readonly component: string }[] = [];
  for (const match of text.matchAll(COMPONENT_GLOBAL_RE)) {
    const pkg = match[1];
    const cls = match[2];
    if (pkg !== undefined && cls !== undefined) {
      results.push({
        packageName: pkg,
        component: `${pkg}/${cls}`,
      });
    }
  }
  return results;
}

export function extractWindowToken(insideBraces: string): string | null {
  const match = WINDOW_TOKEN_RE.exec(insideBraces.trim());
  return match?.[1] !== undefined ? match[1].toLowerCase() : null;
}

export function extractWindowTitle(insideBraces: string): string {
  const trimmed = insideBraces.trim();
  const withUser = WINDOW_TITLE_WITH_USER_RE.exec(trimmed);
  if (withUser?.[1] !== undefined) {
    return withUser[1].trim();
  }
  const fallback = WINDOW_TITLE_FALLBACK_RE.exec(trimmed);
  if (fallback?.[1] !== undefined) {
    return fallback[1].trim();
  }
  return trimmed;
}

export function normalizeComponentKey(component: string): string {
  const trimmed = component.trim();
  const expanded = expandComponentClassName(trimmed);
  if (expanded !== null) {
    return `${expanded.packageName}/${expanded.fullClassName}`;
  }
  return trimmed;
}

export function formatWindowIdentity(windowToken: string | null, title: string): string {
  const trimmed = title.trim();
  const extracted = extractComponentFromText(trimmed);
  const normalizedTitle =
    extracted !== null && extracted.component === trimmed
      ? normalizeComponentKey(extracted.component)
      : trimmed;
  return windowToken !== null ? `${windowToken}|${normalizedTitle}` : normalizedTitle;
}

export function resolveCurrentFocusPackages(
  currentFocusWindows: readonly string[],
  windows: readonly ParsedWindowEntry[],
): readonly (string | null)[] {
  return currentFocusWindows.map((focusIdentity) => {
    const matched = windows.filter(
      (win) => win.visible && formatWindowIdentity(win.windowToken, win.title) === focusIdentity,
    );
    if (matched.length === 0) {
      return null;
    }
    const pkgs = new Set<string>();
    for (const win of matched) {
      if (win.explicitPackageName === null) {
        return null;
      }
      pkgs.add(win.explicitPackageName);
    }
    if (pkgs.size !== 1) {
      return null;
    }
    return [...pkgs][0] ?? null;
  });
}
