export const KEYGUARD_ACTIVE_RE =
  /\b(?:mKeyguardShowing|KeyguardShowing|mAodShowing|isKeyguardLocked|mShowingLockscreen|mDreamingLockscreen|keyguard)\s*=\s*true\b/i;

function normalizeDisplayRotation(rawToken: string): number | null {
  switch (rawToken) {
    case "0":
      return 0;
    case "1":
    case "90":
      return 1;
    case "2":
    case "180":
      return 2;
    case "3":
    case "270":
      return 3;
    default:
      return null;
  }
}

// AccessibilityWindowsPopulator lists handles as "Display #0: [...]" without opening a section.
const DISPLAY_SECTION_HEADER_RE = /^\s*Display #(\d+)\b(?!\s*:\s*\[)/;

export function extractScopedDisplayRotations(
  lines: readonly string[],
  sourceTag: "act" | "win",
  regex: RegExp,
): { readonly entries: readonly string[]; readonly values: readonly number[] } {
  const entries: string[] = [];
  const values: number[] = [];
  const seenCounts = new Map<string, number>();
  let currentDisplay = "default";

  for (const line of lines) {
    const displayMatch = DISPLAY_SECTION_HEADER_RE.exec(line);
    if (displayMatch?.[1] !== undefined) {
      currentDisplay = displayMatch[1];
    }
    for (const match of line.matchAll(regex)) {
      const token = match[1];
      if (token === undefined) {
        continue;
      }
      const normalized = normalizeDisplayRotation(token);
      if (normalized === null) {
        continue;
      }
      const scopeKey = `${sourceTag}:${currentDisplay}`;
      const occ = seenCounts.get(scopeKey) ?? 0;
      seenCounts.set(scopeKey, occ + 1);
      entries.push(`${scopeKey}#${occ}=${normalized}`);
      values.push(normalized);
    }
  }

  return { entries, values };
}

export function leadingIndent(line: string): number {
  const idx = line.search(/\S/);
  return idx === -1 ? line.length : idx;
}
