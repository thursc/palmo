import {
  CREDENTIAL_UI_RE,
  KEYGUARD_TITLE_RE,
  NOTIFICATION_SHADE_TITLE_RE,
  extractAllComponentsFromText,
  extractComponentFromText,
  extractWindowTitle,
  extractWindowToken,
  formatWindowIdentity,
  normalizeComponentKey,
} from "./window-identity.js";

const STRUCTURAL_CURRENT_FOCUS_LINE_RE = /^\s*mCurrentFocus\s*=\s*(.*)$/;
const STRUCTURAL_FOCUSED_APP_LINE_RE = /^\s*mFocusedApp\s*=\s*(.*)$/;
const CURRENT_FOCUS_VALUE_RE = /^Window\{([^}]*)\}$/;
const EXACT_COMPONENT_RE =
  /^([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)$/;
const FOCUSED_APP_RECORD_BODY_RE =
  /^[0-9A-Za-z]+\s+u-?\d+\s+([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\/([A-Za-z0-9_.$]+)(?:\s+(?:t-?\d+|d\d+|f))*$/;
const FOCUSED_APP_ACTIVITY_RECORD_RE = /^ActivityRecord\{([^{}]+)\}$/;
const FOCUSED_APP_TOKEN_RE = /^Token\{[0-9A-Za-z]+\s+(ActivityRecord\{[^{}]+\})\}$/;
const FOCUSED_APP_WINDOW_TOKEN_DIRECT_RE = /^AppWindowToken\{([^{}]+)\}$/;
const FOCUSED_APP_WINDOW_TOKEN_WRAPPED_RE =
  /^AppWindowToken\{[0-9A-Za-z]+\s+(?:token=)?(ActivityRecord\{[^{}]+\}|Token\{[0-9A-Za-z]+\s+ActivityRecord\{[^{}]+\}\})\}$/;

function extractComponentFromRecordBody(body: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const match = FOCUSED_APP_RECORD_BODY_RE.exec(body.trim());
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

function parseFocusedAppComponent(rhs: string): {
  readonly packageName: string;
  readonly component: string;
} | null {
  const exactMatch = EXACT_COMPONENT_RE.exec(rhs);
  if (exactMatch?.[1] !== undefined && exactMatch[2] !== undefined) {
    return {
      packageName: exactMatch[1],
      component: `${exactMatch[1]}/${exactMatch[2]}`,
    };
  }

  const activityRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(rhs);
  if (activityRecordMatch?.[1] !== undefined) {
    return extractComponentFromRecordBody(activityRecordMatch[1]);
  }

  const tokenMatch = FOCUSED_APP_TOKEN_RE.exec(rhs);
  if (tokenMatch?.[1] !== undefined) {
    const innerRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(tokenMatch[1]);
    return innerRecordMatch?.[1] !== undefined
      ? extractComponentFromRecordBody(innerRecordMatch[1])
      : null;
  }

  const appWindowTokenWrappedMatch = FOCUSED_APP_WINDOW_TOKEN_WRAPPED_RE.exec(rhs);
  if (appWindowTokenWrappedMatch?.[1] !== undefined) {
    const inner = appWindowTokenWrappedMatch[1];
    const innerRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(inner);
    if (innerRecordMatch?.[1] !== undefined) {
      return extractComponentFromRecordBody(innerRecordMatch[1]);
    }
    const innerTokenMatch = FOCUSED_APP_TOKEN_RE.exec(inner);
    if (innerTokenMatch?.[1] !== undefined) {
      const nestedRecordMatch = FOCUSED_APP_ACTIVITY_RECORD_RE.exec(innerTokenMatch[1]);
      return nestedRecordMatch?.[1] !== undefined
        ? extractComponentFromRecordBody(nestedRecordMatch[1])
        : null;
    }
    return null;
  }

  const appWindowTokenDirectMatch = FOCUSED_APP_WINDOW_TOKEN_DIRECT_RE.exec(rhs);
  if (appWindowTokenDirectMatch?.[1] !== undefined) {
    return extractComponentFromRecordBody(appWindowTokenDirectMatch[1]);
  }

  return null;
}

export interface ExtractedFocusMetadata {
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly extractedPackages: readonly string[];
  readonly extractedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
}

export function extractFocusMetadataFromLines(lines: readonly string[]): ExtractedFocusMetadata {
  let keyguardActive = false;
  let notificationShadeActive = false;
  let hasUnresolvedCurrentFocus = false;
  let hasUnresolvedFocusedApp = false;
  const focusedPackages = new Set<string>();
  const focusedComponents = new Set<string>();
  const extractedPackages = new Set<string>();
  const extractedComponents = new Set<string>();
  const focusedAppComponents = new Set<string>();
  const currentFocusWindows = new Set<string>();

  for (const line of lines) {
    const currentFocusMatch = STRUCTURAL_CURRENT_FOCUS_LINE_RE.exec(line);
    if (currentFocusMatch?.[1] !== undefined) {
      const rhs = currentFocusMatch[1].trim();
      const winMatch = CURRENT_FOCUS_VALUE_RE.exec(rhs);
      const inside = winMatch?.[1]?.trim() ?? "";
      if (winMatch === null || inside.length === 0) {
        hasUnresolvedCurrentFocus = true;
        continue;
      }
      const token = extractWindowToken(inside);
      const title = extractWindowTitle(inside);
      if (title.length === 0) {
        hasUnresolvedCurrentFocus = true;
        continue;
      }
      currentFocusWindows.add(formatWindowIdentity(token, title));
      if (KEYGUARD_TITLE_RE.test(title)) {
        keyguardActive = true;
      }
      if (NOTIFICATION_SHADE_TITLE_RE.test(title)) {
        notificationShadeActive = true;
      }
      const extracted = extractComponentFromText(title);
      if (extracted !== null) {
        focusedPackages.add(extracted.packageName);
        focusedComponents.add(extracted.component);
        extractedPackages.add(extracted.packageName);
        extractedComponents.add(extracted.component);
      } else if (CREDENTIAL_UI_RE.test(title)) {
        focusedComponents.add(`com.android.systemui/${title}`);
      }
      continue;
    }

    const focusedAppMatch = STRUCTURAL_FOCUSED_APP_LINE_RE.exec(line);
    if (focusedAppMatch?.[1] !== undefined) {
      const rhs = focusedAppMatch[1].trim();
      const parsed =
        rhs.length === 0 || /^null\b/i.test(rhs) ? null : parseFocusedAppComponent(rhs);
      if (parsed === null) {
        hasUnresolvedFocusedApp = true;
        for (const fallback of extractAllComponentsFromText(rhs)) {
          focusedPackages.add(fallback.packageName);
          focusedComponents.add(fallback.component);
        }
        continue;
      }
      focusedPackages.add(parsed.packageName);
      focusedComponents.add(parsed.component);
      extractedPackages.add(parsed.packageName);
      extractedComponents.add(parsed.component);
      focusedAppComponents.add(normalizeComponentKey(parsed.component));
    }
  }

  return {
    keyguardActive,
    notificationShadeActive,
    focusedPackages: [...focusedPackages],
    focusedComponents: [...focusedComponents],
    extractedPackages: [...extractedPackages],
    extractedComponents: [...extractedComponents],
    focusedAppComponents: [...focusedAppComponents],
    currentFocusWindows: [...currentFocusWindows].sort(),
    hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp,
  };
}
