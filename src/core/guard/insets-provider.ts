import { VALID_FLAG_TOKEN_RE } from "./window-attr-fields.js";

const INSETS_FRAME_PROVIDER_RE = /(?:^|[\s,[])InsetsFrameProvider\s*:\s*/g;
const INSETS_PROVIDER_BRACKET_FLAGS_RE = /^\[([^[\]\r\n{}]*)\]$/;
const INSETS_PROVIDER_DISALLOWED_RE =
  /\b(?:FLAG_SECURE|isSecure|isVisible|isOnScreen|mHasSurface|mViewVisibility)\b/i;
const INSETS_PROVIDER_FORBIDDEN_FLAG_KEY_RE = /(?<![A-Za-z0-9_])fl[ \t]*=/;
const INSETS_PROVIDER_ANY_FLAG_KEY_RE = /(?<![A-Za-z0-9_])(?:fl|flags)[ \t]*=/;
const INSETS_PROVIDER_TOP_ENTRY_RE = /^([A-Za-z][A-Za-z0-9_]*)[ \t]*=[ \t]*(.+)$/;
const INSETS_PROVIDER_NESTED_KEY_RE = /(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)[ \t]*=/g;
const ALLOWED_INSETS_PROVIDER_TOP_KEYS: ReadonlySet<string> = new Set([
  "id",
  "index",
  "type",
  "source",
  "flags",
  "insetsSize",
  "insetsSizeOverrides",
  "insetsSizeOverride",
  "minimalInsetsSizeInDisplayCutoutSafe",
  "mMinimalInsetsSizeInDisplayCutoutSafe",
  "boundingRects",
  "arbitraryRectangle",
]);
const ALLOWED_INSETS_PROVIDER_NESTED_KEYS: ReadonlySet<string> = new Set([
  "windowType",
  "insetsSize",
  "left",
  "top",
  "right",
  "bottom",
  "width",
  "height",
]);

function splitTopLevelProviderEntries(providerBody: string): readonly string[] | null {
  const entries: string[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let start = 0;

  for (let i = 0; i < providerBody.length; i += 1) {
    const ch = providerBody[i];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth < 0) {
        return null;
      }
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth < 0) {
        return null;
      }
    } else if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        return null;
      }
    } else if (ch === "," && braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      entries.push(providerBody.slice(start, i));
      start = i + 1;
    }
  }

  if (braceDepth !== 0 || bracketDepth !== 0 || parenDepth !== 0) {
    return null;
  }

  entries.push(providerBody.slice(start));
  return entries;
}

function isValidInsetsProviderBody(providerBody: string): boolean {
  if (
    providerBody.trim().length === 0 ||
    providerBody.includes(";") ||
    INSETS_PROVIDER_DISALLOWED_RE.test(providerBody) ||
    INSETS_PROVIDER_FORBIDDEN_FLAG_KEY_RE.test(providerBody)
  ) {
    return false;
  }

  const entries = splitTopLevelProviderEntries(providerBody);
  if (entries === null || entries.length === 0) {
    return false;
  }

  for (const rawEntry of entries) {
    const entry = rawEntry.trim();
    const entryMatch = INSETS_PROVIDER_TOP_ENTRY_RE.exec(entry);
    if (entryMatch?.[1] === undefined || entryMatch[2] === undefined) {
      return false;
    }

    const key = entryMatch[1];
    const value = entryMatch[2].trim();
    if (!ALLOWED_INSETS_PROVIDER_TOP_KEYS.has(key)) {
      return false;
    }

    if (key === "flags") {
      const bracketMatch = INSETS_PROVIDER_BRACKET_FLAGS_RE.exec(value);
      if (bracketMatch === null) {
        return false;
      }
      const inside = (bracketMatch[1] ?? "").trim();
      if (inside.length > 0) {
        const tokens = inside.split(/[\s,|]+/).filter((token) => token.length > 0);
        if (
          tokens.length === 0 ||
          tokens.some(
            (token) =>
              !VALID_FLAG_TOKEN_RE.test(token) ||
              token === "SECURE" ||
              token === "FLAG_SECURE",
          )
        ) {
          return false;
        }
      }
      continue;
    }

    if (INSETS_PROVIDER_ANY_FLAG_KEY_RE.test(value)) {
      return false;
    }

    for (const nestedMatch of value.matchAll(INSETS_PROVIDER_NESTED_KEY_RE)) {
      const nestedKey = nestedMatch[1];
      if (nestedKey === undefined || !ALLOWED_INSETS_PROVIDER_NESTED_KEYS.has(nestedKey)) {
        return false;
      }
    }
  }

  return true;
}

export function sanitizeMattrsBody(mattrsBody: string): {
  readonly sanitized: string;
  readonly malformed: boolean;
} {
  let result = "";
  let cursor = 0;

  INSETS_FRAME_PROVIDER_RE.lastIndex = 0;
  while (true) {
    const match = INSETS_FRAME_PROVIDER_RE.exec(mattrsBody);
    if (match === null) {
      break;
    }

    const matchStart = match.index;
    const prefixChar = mattrsBody[matchStart];
    const providerStart =
      prefixChar !== undefined && /[\s,[]/.test(prefixChar) ? matchStart + 1 : matchStart;
    const openBraceIndex = matchStart + match[0].length;

    if (mattrsBody[openBraceIndex] !== "{") {
      // Abort immediately (O(N)) and keep raw mattrsBody intact for fail-closed + FLAG_SECURE checks.
      return { sanitized: mattrsBody, malformed: true };
    }

    let depth = 0;
    let closeBraceIndex = -1;
    for (let i = openBraceIndex; i < mattrsBody.length; i += 1) {
      const ch = mattrsBody[i];
      if (ch === "\r" || ch === "\n") {
        // InsetsFrameProvider.toString() is single-line; never let an unclosed brace swallow later fl= lines.
        break;
      }
      if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBraceIndex = i;
          break;
        }
      }
    }

    if (closeBraceIndex === -1) {
      // Abort on first unbalanced provider to prevent O(N^2) scanning on nested unclosed input.
      return { sanitized: mattrsBody, malformed: true };
    }

    const nextChar = mattrsBody[closeBraceIndex + 1];
    if (nextChar !== undefined && !/[\s,}\]]/.test(nextChar)) {
      return { sanitized: mattrsBody, malformed: true };
    }

    const providerBody = mattrsBody.slice(openBraceIndex + 1, closeBraceIndex);
    if (!isValidInsetsProviderBody(providerBody)) {
      return { sanitized: mattrsBody, malformed: true };
    }

    result += `${mattrsBody.slice(cursor, providerStart)} `;
    cursor = closeBraceIndex + 1;
    INSETS_FRAME_PROVIDER_RE.lastIndex = cursor;
  }

  result += mattrsBody.slice(cursor);
  return { sanitized: result, malformed: false };
}
