import { KEYGUARD_ACTIVE_RE, extractScopedDisplayRotations, leadingIndent } from "./dump-lines.js";
import { extractFocusMetadataFromLines } from "./focus-metadata.js";
import type { ParsedWindowEntry, ParsedWindowsDump } from "./types.js";
import {
  analyzeWindowAttrs,
  extractBalancedMattrs,
  isAllowedLowIndentMattrsContinuation,
  updateMattrsStateForLine,
  type MattrsScanState,
} from "./window-attrs.js";
import {
  CREDENTIAL_UI_RE,
  KEYGUARD_TITLE_RE,
  NOTIFICATION_SHADE_TITLE_RE,
  extractComponentFromText,
  extractWindowTitle,
  extractWindowToken,
  resolveCurrentFocusPackages,
} from "./window-identity.js";

const WINDOWS_RECOGNIZED_RE =
  /WINDOW MANAGER WINDOWS|^\s*Window #\d+\s+Window\{|\bmCurrentFocus\s*=/im;

const WINDOW_HEADER_RE = /^\s*Window #\d+\s+Window\{(.*)\}\s*:?\s*$/i;

const WINDOWS_DISPLAY_ROTATION_RE =
  /\b(?:mCurrentRotation|curRotation|displayRotation|mRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/g;
const WINDOW_PACKAGE_RE = /\bpackage[ \t]*=[ \t]*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)+)\b/;
const WINDOW_EXPLICIT_VISIBLE_RE = /\b(?:isVisible|isOnScreen)\s*=\s*true\b/;
const WINDOW_EXPLICIT_HIDDEN_RE =
  /\b(?:isVisible|isOnScreen|mHasSurface)\s*=\s*false\b|\bmViewVisibility\s*=\s*0x[48]\b/i;
const WINDOW_VISIBILITY_ATTR_RE =
  /\b(?:isVisible|isOnScreen|mHasSurface)\s*=\s*(?:true|false)\b|\bmViewVisibility\s*=\s*0x[0-9a-f]+\b/i;

const KEYGUARD_TYPE_RE = /\b(?:ty|type)[ \t]*=[ \t]*(?:TYPE_)?KEYGUARD\b/i;

interface RawWindowBlock extends MattrsScanState {
  readonly windowToken: string | null;
  readonly title: string;
  readonly headerIndent: number;
  readonly lines: string[];
}

function collectWindowBlocks(lines: readonly string[]): {
  readonly rawBlocks: readonly RawWindowBlock[];
  readonly outsideWindowLines: readonly string[];
} {
  const rawBlocks: RawWindowBlock[] = [];
  const outsideWindowLines: string[] = [];
  let currentBlock: RawWindowBlock | null = null;

  for (const line of lines) {
    const headerMatch = WINDOW_HEADER_RE.exec(line);
    if (headerMatch?.[1] !== undefined) {
      currentBlock = {
        windowToken: extractWindowToken(headerMatch[1]),
        title: extractWindowTitle(headerMatch[1]),
        headerIndent: leadingIndent(line),
        lines: [],
        mattrsState: "none",
        mattrsBraceDepth: 0,
      };
      rawBlocks.push(currentBlock);
      continue;
    }

    if (currentBlock !== null) {
      const trimmed = line.trim();
      const indent = leadingIndent(line);
      if (trimmed.length > 0 && indent <= currentBlock.headerIndent) {
        if (
          currentBlock.mattrsState === "open" &&
          isAllowedLowIndentMattrsContinuation(line, indent, currentBlock.headerIndent)
        ) {
          currentBlock.lines.push(line);
          updateMattrsStateForLine(currentBlock, line);
          continue;
        }
        currentBlock = null;
        outsideWindowLines.push(line);
        continue;
      }
      currentBlock.lines.push(line);
      updateMattrsStateForLine(currentBlock, line);
    } else {
      outsideWindowLines.push(line);
    }
  }

  return { rawBlocks, outsideWindowLines };
}

function parseWindowEntry(block: RawWindowBlock): ParsedWindowEntry {
  const body = block.lines.join("\n");
  const hasMattrsKey = /\bmAttrs\s*=/.test(body);
  const extractedMattrs = hasMattrsKey ? extractBalancedMattrs(body) : null;
  const hasMalformedMattrs = hasMattrsKey && extractedMattrs === null;
  // Never read window visibility or package fields from inside mAttrs={...}.
  const bodyOutsideMattrs =
    extractedMattrs !== null
      ? `${body.slice(0, extractedMattrs.bodyStart)} ${body.slice(extractedMattrs.bodyEnd)}`
      : body;

  const explicitVisible = WINDOW_EXPLICIT_VISIBLE_RE.test(bodyOutsideMattrs);
  const explicitHidden = WINDOW_EXPLICIT_HIDDEN_RE.test(bodyOutsideMattrs);
  const hasVisibilityAttrs = WINDOW_VISIBILITY_ATTR_RE.test(bodyOutsideMattrs);
  const {
    hasInspectableAttrs,
    hasFlagSecure,
    isInputMethodType,
    isSystemBarType,
    isNotificationShadeType,
  } = analyzeWindowAttrs(body);
  // Fail-closed: treat a window as hidden only when mAttrs is well-formed (or absent)
  // and visibility fields outside mAttrs explicitly mark it hidden.
  const visible = hasMalformedMattrs || explicitVisible || !explicitHidden;

  const extractedFromTitle = extractComponentFromText(block.title);
  const packageMatch = WINDOW_PACKAGE_RE.exec(bodyOutsideMattrs);
  const explicitPackageName = packageMatch?.[1] ?? null;
  // Keep title-inferred packageName for fail-closed sensitive-app blocking,
  // while requiring explicitPackageName (package= outside mAttrs) to allow transitions or SystemUI bars.
  const packageName = explicitPackageName ?? extractedFromTitle?.packageName ?? null;
  const component = extractedFromTitle?.component ?? null;
  const isKeyguardWindow =
    visible && (KEYGUARD_TITLE_RE.test(block.title) || KEYGUARD_TYPE_RE.test(body));
  const isNotificationShade =
    visible && (NOTIFICATION_SHADE_TITLE_RE.test(block.title) || isNotificationShadeType);
  const isCredentialUi =
    visible && (CREDENTIAL_UI_RE.test(block.title) || CREDENTIAL_UI_RE.test(component ?? ""));
  // Require an explicit, validated IME window type (ty=INPUT_METHOD) outside InsetsFrameProvider;
  // never trust a window title alone (which can be spoofed by an overlay window).
  const isInputMethod =
    !hasMalformedMattrs &&
    hasInspectableAttrs &&
    !isKeyguardWindow &&
    !isNotificationShade &&
    !isCredentialUi &&
    isInputMethodType;
  // Require validated system bar window type with explicit package=com.android.systemui (never title alone).
  const isSystemBar =
    !hasMalformedMattrs &&
    hasInspectableAttrs &&
    !isKeyguardWindow &&
    !isNotificationShade &&
    !isCredentialUi &&
    isSystemBarType &&
    explicitPackageName === "com.android.systemui";

  return {
    windowToken: block.windowToken,
    title: block.title,
    packageName,
    explicitPackageName,
    component,
    visible,
    hasVisibilityAttrs,
    hasInspectableAttrs,
    hasFlagSecure,
    isKeyguardWindow,
    isNotificationShade,
    isCredentialUi,
    isInputMethod,
    isSystemBar,
  };
}

export function parseWindowsDump(stdout: string): ParsedWindowsDump {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const recognized = WINDOWS_RECOGNIZED_RE.test(normalized);
  if (!recognized) {
    return {
      recognized: false,
      keyguardActive: false,
      notificationShadeActive: false,
      windows: [],
      focusedPackages: [],
      focusedComponents: [],
      focusedAppComponents: [],
      currentFocusWindows: [],
      currentFocusPackages: [],
      hasUnresolvedCurrentFocus: false,
      hasUnresolvedFocusedApp: false,
      displayRotations: [],
      rotationValues: [],
    };
  }

  const lines = normalized.split("\n");
  const { rawBlocks, outsideWindowLines } = collectWindowBlocks(lines);

  const focusMetadata = extractFocusMetadataFromLines(outsideWindowLines);
  let keyguardActive = KEYGUARD_ACTIVE_RE.test(normalized) || focusMetadata.keyguardActive;
  let notificationShadeActive = focusMetadata.notificationShadeActive;

  const windows: ParsedWindowEntry[] = [];
  for (const block of rawBlocks) {
    const entry = parseWindowEntry(block);
    if (entry.isKeyguardWindow) {
      keyguardActive = true;
    }
    if (entry.isNotificationShade) {
      notificationShadeActive = true;
    }
    windows.push(entry);
  }

  const currentFocusPackages = resolveCurrentFocusPackages(
    focusMetadata.currentFocusWindows,
    windows,
  );
  const parsedRotations = extractScopedDisplayRotations(
    outsideWindowLines,
    "win",
    WINDOWS_DISPLAY_ROTATION_RE,
  );

  return {
    recognized: true,
    keyguardActive,
    notificationShadeActive,
    windows,
    focusedPackages: focusMetadata.focusedPackages,
    focusedComponents: focusMetadata.focusedComponents,
    focusedAppComponents: focusMetadata.focusedAppComponents,
    currentFocusWindows: focusMetadata.currentFocusWindows,
    currentFocusPackages,
    hasUnresolvedCurrentFocus: focusMetadata.hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp: focusMetadata.hasUnresolvedFocusedApp,
    displayRotations: parsedRotations.entries,
    rotationValues: parsedRotations.values,
  };
}
