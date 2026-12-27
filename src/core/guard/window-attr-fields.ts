const FLAG_SECURE_BIT = 0x2000;

const WINDOW_TYPE_KEY_RE = /(?<![A-Za-z0-9_])(?:ty|type)[ \t]*=[ \t]*/gi;
const VALID_TYPE_KEY_DELIM_RE = /^[\s,({]$/;
const VALID_WINDOW_TYPE_VALUE_RE = /^(?:[A-Za-z][A-Za-z0-9_]*|[1-9]\d*)$/;
const INPUT_METHOD_TYPE_VALUE_RE = /^(?:(?:TYPE_)?INPUT_METHOD|2011)$/i;
const SYSTEM_BAR_TYPE_VALUE_RE =
  /^(?:(?:TYPE_)?(?:STATUS_BAR|NAVIGATION_BAR|NAVIGATION_BAR_PANEL)|2000|2019|2024)$/i;
const NOTIFICATION_SHADE_TYPE_VALUE_RE = /^(?:TYPE_)?NOTIFICATION_SHADE$/i;

const WINDOW_FLAGS_KEY_RE = /(?<![A-Za-z0-9_])(?:fl|flags)[ \t]*=[ \t]*/g;
const VALID_FLAG_KEY_DELIM_RE = /^[\s,({]$/;
const NEXT_ATTR_KEY_RE = /(?:^|[\s,]+)[A-Za-z_][A-Za-z0-9_]*[ \t]*=/;
const EXPLICIT_HEX_FLAG_RE = /^(?:0x|#)[0-9a-fA-F]{1,8}$/;
const BARE_HEX_FLAG_RE = /^[0-9a-fA-F]{1,8}$/;
export const VALID_FLAG_TOKEN_RE = /^(?:[A-Z][A-Z0-9_]*|(?:0x|#)?[0-9a-fA-F]{1,8})$/;

function extractWindowTypeToken(text: string, valueStartIndex: number): string {
  const rest = text.slice(valueStartIndex);
  const delimMatch = /[\s,)}]/.exec(rest);
  return delimMatch !== null ? rest.slice(0, delimMatch.index) : rest;
}

export function inspectWindowTypeFields(text: string): {
  readonly count: number;
  readonly allValid: boolean;
  readonly isInputMethodType: boolean;
  readonly hasExplicitNonImeType: boolean;
  readonly isSystemBarType: boolean;
  readonly hasExplicitNonSystemBarType: boolean;
  readonly isNotificationShadeType: boolean;
} {
  let count = 0;
  let allValid = true;
  let sawIme = false;
  let sawNonIme = false;
  let sawSystemBar = false;
  let sawNonSystemBar = false;
  let isNotificationShadeType = false;

  for (const match of text.matchAll(WINDOW_TYPE_KEY_RE)) {
    count += 1;
    const matchIndex = match.index ?? 0;
    const leadingDelim = matchIndex > 0 ? text[matchIndex - 1] : undefined;
    if (leadingDelim !== undefined && !VALID_TYPE_KEY_DELIM_RE.test(leadingDelim)) {
      allValid = false;
      sawNonIme = true;
      sawNonSystemBar = true;
    }
    const valueStart = matchIndex + match[0].length;
    const token = extractWindowTypeToken(text, valueStart);
    if (token.length === 0 || !VALID_WINDOW_TYPE_VALUE_RE.test(token)) {
      allValid = false;
      sawNonIme = true;
      sawNonSystemBar = true;
      continue;
    }
    if (NOTIFICATION_SHADE_TYPE_VALUE_RE.test(token)) {
      isNotificationShadeType = true;
    }
    if (INPUT_METHOD_TYPE_VALUE_RE.test(token)) {
      sawIme = true;
    } else {
      sawNonIme = true;
    }
    if (SYSTEM_BAR_TYPE_VALUE_RE.test(token)) {
      sawSystemBar = true;
    } else {
      sawNonSystemBar = true;
    }
  }

  return {
    count,
    allValid,
    isInputMethodType: allValid && sawIme && !sawNonIme,
    hasExplicitNonImeType: sawNonIme,
    isSystemBarType: allValid && sawSystemBar && !sawNonSystemBar,
    hasExplicitNonSystemBarType: sawNonSystemBar,
    isNotificationShadeType,
  };
}

function extractFlagTokensFromMatch(text: string, valueStartIndex: number): readonly string[] {
  const rest = text.slice(valueStartIndex);
  const lineEndMatch = /[\r\n}]/.exec(rest);
  const rawSegment = lineEndMatch !== null ? rest.slice(0, lineEndMatch.index) : rest;
  const nextKeyMatch = NEXT_ATTR_KEY_RE.exec(rawSegment);
  const segment =
    nextKeyMatch !== null ? rawSegment.slice(0, nextKeyMatch.index) : rawSegment;

  return segment.split(/[\s|,()]+/).filter((token) => token.length > 0);
}

export function inspectFlagFields(text: string): {
  readonly count: number;
  readonly allValid: boolean;
  readonly hasSecure: boolean;
} {
  let count = 0;
  let allValid = true;
  let hasSecure = false;

  for (const match of text.matchAll(WINDOW_FLAGS_KEY_RE)) {
    count += 1;
    const matchIndex = match.index ?? 0;
    const leadingDelim = matchIndex > 0 ? text[matchIndex - 1] : undefined;
    if (leadingDelim !== undefined && !VALID_FLAG_KEY_DELIM_RE.test(leadingDelim)) {
      // Unexpected delimiter before fl=/flags= (e.g. `sim={adjust=pan}fl=...` or `;fl=...`):
      // still inspect tokens for FLAG_SECURE, but fail-closed on malformed syntax.
      allValid = false;
    }
    const valueStart = matchIndex + match[0].length;
    const tokens = extractFlagTokensFromMatch(text, valueStart);
    if (tokens.length === 0 || !tokens.every((token) => VALID_FLAG_TOKEN_RE.test(token))) {
      allValid = false;
    }

    for (const token of tokens) {
      if (token === "SECURE" || token === "FLAG_SECURE") {
        hasSecure = true;
      } else if (EXPLICIT_HEX_FLAG_RE.test(token) || BARE_HEX_FLAG_RE.test(token)) {
        const hex = token.replace(/^(?:0x|#)/i, "");
        const flags = Number.parseInt(hex, 16);
        if (!Number.isNaN(flags) && (flags & FLAG_SECURE_BIT) !== 0) {
          hasSecure = true;
        }
      }
    }
  }

  return { count, allValid, hasSecure };
}
