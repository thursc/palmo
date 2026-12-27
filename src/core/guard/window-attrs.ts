import { sanitizeMattrsBody } from "./insets-provider.js";
import { inspectFlagFields, inspectWindowTypeFields } from "./window-attr-fields.js";

const LOW_INDENT_MATTRS_TAIL_TOKEN_RE =
  /^(?:dimAmount|dimDuration|naviIconColor|alpha|blurBehindRadius|screenBrightness|buttonBrightness|rotationAnimation|userActivityTimeout|dvrrWindowFrameRateHint|samsungFlags|extensionFlags)=(?:[+-]?(?:\d+(?:\.\d+)?|0x[0-9a-fA-F]+)|true|false)$/;
const MATTRS_VALUED_MARKER_RE = /(?:^|[\s,({])(?:ty|type|fmt)[ \t]*=[ \t]*[A-Za-z0-9_.-]+/;
const MATTRS_EMPTY_MARKER_RE =
  /(?:^|[\s,({])(?:ty|type|fmt)[ \t]*=[ \t]*(?=$|[\r\n,)}]|[A-Za-z_][A-Za-z0-9_]*[ \t]*=)/;

export interface ExtractedMattrs {
  readonly body: string;
  readonly bodyStart: number;
  readonly bodyEnd: number;
}

export interface MattrsScanState {
  mattrsState: "none" | "open" | "closed";
  mattrsBraceDepth: number;
}

export function extractBalancedMattrs(blockText: string): ExtractedMattrs | null {
  const mattrsRe = /\bmAttrs\s*=\s*/g;
  const match = mattrsRe.exec(blockText);
  if (match === null) {
    return null;
  }
  // A valid WindowState block has a single mAttrs field; fail-closed if duplicated.
  if (mattrsRe.exec(blockText) !== null) {
    return null;
  }

  const openIndex = match.index + match[0].length;
  if (blockText[openIndex] !== "{") {
    return null;
  }

  let depth = 0;
  for (let i = openIndex; i < blockText.length; i += 1) {
    const ch = blockText[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: blockText.slice(openIndex + 1, i),
          bodyStart: openIndex + 1,
          bodyEnd: i,
        };
      }
    }
  }

  return null;
}

export function isAllowedLowIndentMattrsContinuation(
  line: string,
  indent: number,
  headerIndent: number,
): boolean {
  // Only allow genuine low-indent LayoutParams tail lines (0 < indent < headerIndent),
  // e.g. Android 16 / One UI 8's 1-space ` dimAmount=0.18 dimDuration=150 naviIconColor=0}`.
  if (indent <= 0 || indent >= headerIndent) {
    return false;
  }

  // One UI 9 can put the closing brace on a later line after more flags.
  const body = line.trim().replace(/\}{1,2}$/, "").trim();
  if (body.length === 0) {
    return false;
  }

  const tokens = body.split(/[ \t]+/);
  return tokens.every((token) => LOW_INDENT_MATTRS_TAIL_TOKEN_RE.test(token));
}

export function updateMattrsStateForLine(
  block: MattrsScanState,
  line: string,
): void {
  if (block.mattrsState === "closed") {
    return;
  }

  let scanStart = 0;
  if (block.mattrsState === "none") {
    const match = /\bmAttrs\s*=\s*/.exec(line);
    if (match === null) {
      return;
    }
    const openIndex = match.index + match[0].length;
    if (line[openIndex] !== "{") {
      return;
    }
    block.mattrsState = "open";
    block.mattrsBraceDepth = 0;
    scanStart = openIndex;
  }

  for (let i = scanStart; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "{") {
      block.mattrsBraceDepth += 1;
    } else if (ch === "}") {
      block.mattrsBraceDepth -= 1;
      if (block.mattrsBraceDepth === 0) {
        block.mattrsState = "closed";
        return;
      }
    }
  }
}

export function analyzeWindowAttrs(blockText: string): {
  readonly hasInspectableAttrs: boolean;
  readonly hasFlagSecure: boolean;
  readonly isInputMethodType: boolean;
  readonly isSystemBarType: boolean;
  readonly isNotificationShadeType: boolean;
} {
  const explicitSecure =
    /\bFLAG_SECURE\b/.test(blockText) || /\bisSecure\s*=\s*true\b/i.test(blockText);

  if (/\bmAttrs\s*=/.test(blockText)) {
    const extractedMattrs = extractBalancedMattrs(blockText);
    if (extractedMattrs === null || extractedMattrs.body.trim().length === 0) {
      const rawFlags = inspectFlagFields(blockText);
      const sanitizedRaw = sanitizeMattrsBody(blockText);
      const rawTypes = inspectWindowTypeFields(sanitizedRaw.sanitized);
      return {
        hasInspectableAttrs: false,
        hasFlagSecure: explicitSecure || rawFlags.hasSecure,
        isInputMethodType: false,
        isSystemBarType: false,
        isNotificationShadeType: rawTypes.isNotificationShadeType,
      };
    }

    const sanitizedMattrs = sanitizeMattrsBody(extractedMattrs.body);
    const sanitizedBlockText =
      blockText.slice(0, extractedMattrs.bodyStart) +
      sanitizedMattrs.sanitized +
      blockText.slice(extractedMattrs.bodyEnd);

    const mattrsFlagInfo = inspectFlagFields(sanitizedMattrs.sanitized);
    const blockFlagInfo = inspectFlagFields(sanitizedBlockText);
    const allFlagsValid =
      !sanitizedMattrs.malformed &&
      mattrsFlagInfo.allValid &&
      blockFlagInfo.allValid;
    const sanitizedOutside = sanitizeMattrsBody(
      `${blockText.slice(0, extractedMattrs.bodyStart)} ${blockText.slice(extractedMattrs.bodyEnd)}`,
    );
    const mattrsTypeInfo = inspectWindowTypeFields(sanitizedMattrs.sanitized);
    const outsideTypeInfo = inspectWindowTypeFields(sanitizedOutside.sanitized);
    const allTypesValid =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.allValid &&
      outsideTypeInfo.allValid;
    const hasAnyFlagField = mattrsFlagInfo.count > 0 || blockFlagInfo.count > 0;
    const hasEmptyMarker = MATTRS_EMPTY_MARKER_RE.test(sanitizedMattrs.sanitized);
    const hasValuedMarker = MATTRS_VALUED_MARKER_RE.test(sanitizedMattrs.sanitized);
    const hasInspectableAttrs =
      !hasEmptyMarker &&
      allFlagsValid &&
      allTypesValid &&
      (hasAnyFlagField || hasValuedMarker);
    const isInputMethodType =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.isInputMethodType &&
      !outsideTypeInfo.hasExplicitNonImeType;
    const isSystemBarType =
      !sanitizedMattrs.malformed &&
      !sanitizedOutside.malformed &&
      mattrsTypeInfo.isSystemBarType &&
      !outsideTypeInfo.hasExplicitNonSystemBarType;
    const isNotificationShadeType =
      mattrsTypeInfo.isNotificationShadeType ||
      outsideTypeInfo.isNotificationShadeType;

    return {
      hasInspectableAttrs,
      hasFlagSecure: explicitSecure || mattrsFlagInfo.hasSecure || blockFlagInfo.hasSecure,
      isInputMethodType,
      isSystemBarType,
      isNotificationShadeType,
    };
  }

  const flagInfo = inspectFlagFields(blockText);
  const sanitizedNoMattrs = sanitizeMattrsBody(blockText);
  const typeInfo = inspectWindowTypeFields(sanitizedNoMattrs.sanitized);
  const allTypesValid = !sanitizedNoMattrs.malformed && typeInfo.allValid;
  const isInputMethodType = allTypesValid && typeInfo.isInputMethodType;
  const isSystemBarType = allTypesValid && typeInfo.isSystemBarType;
  const isNotificationShadeType = typeInfo.isNotificationShadeType;
  if (flagInfo.count > 0) {
    return {
      hasInspectableAttrs: flagInfo.allValid && allTypesValid,
      hasFlagSecure: explicitSecure || flagInfo.hasSecure,
      isInputMethodType,
      isSystemBarType,
      isNotificationShadeType,
    };
  }

  return {
    hasInspectableAttrs: /\bisSecure\s*=\s*(?:true|false)\b/i.test(blockText) && allTypesValid,
    hasFlagSecure: explicitSecure,
    isInputMethodType,
    isSystemBarType,
    isNotificationShadeType,
  };
}
