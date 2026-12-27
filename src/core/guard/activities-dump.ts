import { KEYGUARD_ACTIVE_RE, extractScopedDisplayRotations, leadingIndent } from "./dump-lines.js";
import { extractFocusMetadataFromLines } from "./focus-metadata.js";
import type { ParsedActivitiesDump } from "./types.js";
import { extractComponentFromText } from "./window-identity.js";

const ACTIVITIES_RECOGNIZED_RE =
  /ACTIVITY MANAGER ACTIVITIES|^\s*Display #\d+|^\s*(?:RootTask|Task|Stack)\s*[#{]|\b(?:mResumedActivity|ResumedActivity|topResumedActivity|mFocusedApp)\s*[:=]|\b(?:KeyguardController|mKeyguardShowing|mAodShowing)\b/im;

const DIRECT_RESUMED_ACTIVITY_RE =
  /\b(?:mResumedActivity|ResumedActivity|topResumedActivity)\s*[:=]\s*([^\r\n]+)/g;
const ACTIVITIES_DISPLAY_ROTATION_RE =
  /\b(?:mCurrentRotation|curRotation|displayRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/g;

const ACTIVITY_RECORD_HEADER_RE = /^\s*(?:\*\s*(?:Hist #\d+:\s*)?)?ActivityRecord\{[^\r\n]*/;
const IGNORED_ACTIVITY_CONTEXT_RE =
  /\b(?:m?LastPausedActivity|mLastNoHistoryActivity|mLastWakeup|mSleepingActivities)\b/;
const ACTIVITY_BOUNDARY_RE = /^\s*(?:Display #\d+|RootTask\s*#|Task\{|Stack\s*#|KeyguardController:)/;
const ACTIVITY_FOCUS_SECTION_RESET_RE =
  /^\s*(?:ACTIVITY MANAGER ACTIVITIES\b|Display #\d+\b)/i;
const ACTIVITY_IGNORED_FOCUS_SECTION_RE =
  /^\s*(?:ACTIVITY MANAGER (?!ACTIVITIES\b)|Recent tasks\b|\*\s*Recent #\d+|(?:\S+\s+){0,3}Event Log\b|(?:\S+\s+){0,3}History(?:\s*\([^)]*\))?\s*:|Historical\b|m?LastPausedActivity\s*:\s*$)/i;
const ACTIVITY_VISIBLE_ATTR_RE =
  /\b(?:mVisible|mVisibleRequested|visible)\s*=\s*true\b|\bstate\s*=\s*RESUMED\b/;
const ACTIVITY_RESUMED_ATTR_RE = /\bstate\s*=\s*RESUMED\b/;

function extractStructuralActivityFocusLines(lines: readonly string[]): readonly string[] {
  const candidateLines: string[] = [];
  let inIgnoredSection = false;
  let ignoredBlockIndent: number | null = null;
  let activityRecordIndent: number | null = null;

  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    if (ACTIVITY_FOCUS_SECTION_RESET_RE.test(line)) {
      inIgnoredSection = false;
      ignoredBlockIndent = null;
      activityRecordIndent = null;
      continue;
    }

    if (inIgnoredSection) {
      continue;
    }

    const indent = leadingIndent(line);

    if (ignoredBlockIndent !== null) {
      if (indent > ignoredBlockIndent) {
        continue;
      }
      ignoredBlockIndent = null;
    }

    if (activityRecordIndent !== null) {
      if (indent > activityRecordIndent) {
        continue;
      }
      activityRecordIndent = null;
    }

    if (ACTIVITY_IGNORED_FOCUS_SECTION_RE.test(line)) {
      inIgnoredSection = true;
      continue;
    }

    if (IGNORED_ACTIVITY_CONTEXT_RE.test(line)) {
      ignoredBlockIndent = indent;
      continue;
    }

    if (ACTIVITY_RECORD_HEADER_RE.test(line)) {
      activityRecordIndent = indent;
      continue;
    }

    candidateLines.push(line);
  }

  return candidateLines;
}

export function parseActivitiesDump(stdout: string): ParsedActivitiesDump {
  const normalized = stdout.replaceAll("\r\n", "\n");
  const recognized = ACTIVITIES_RECOGNIZED_RE.test(normalized);
  if (!recognized) {
    return {
      recognized: false,
      keyguardActive: false,
      notificationShadeActive: false,
      visiblePackages: [],
      visibleComponents: [],
      focusedPackages: [],
      focusedComponents: [],
      focusedAppComponents: [],
      currentFocusWindows: [],
      hasUnresolvedCurrentFocus: false,
      hasUnresolvedFocusedApp: false,
      resumedPackages: [],
      displayRotations: [],
      rotationValues: [],
    };
  }

  const lines = normalized.split("\n");
  const focusMetadata = extractFocusMetadataFromLines(extractStructuralActivityFocusLines(lines));
  const keyguardActive = KEYGUARD_ACTIVE_RE.test(normalized) || focusMetadata.keyguardActive;
  const notificationShadeActive = focusMetadata.notificationShadeActive;
  const visiblePackages = new Set<string>(focusMetadata.extractedPackages);
  const visibleComponents = new Set<string>(focusMetadata.extractedComponents);
  const resumedPackages = new Set<string>();

  for (const match of normalized.matchAll(DIRECT_RESUMED_ACTIVITY_RE)) {
    const fragment = match[1];
    if (fragment === undefined) {
      continue;
    }
    const extracted = extractComponentFromText(fragment);
    if (extracted !== null) {
      visiblePackages.add(extracted.packageName);
      visibleComponents.add(extracted.component);
      resumedPackages.add(extracted.packageName);
    }
  }

  const parsedRotations = extractScopedDisplayRotations(
    lines,
    "act",
    ACTIVITIES_DISPLAY_ROTATION_RE,
  );
  let currentRecord: {
    readonly packageName: string;
    readonly component: string;
    readonly indent: number;
  } | null = null;

  for (const line of lines) {
    if (line.trim().length === 0) {
      continue;
    }

    if (ACTIVITY_BOUNDARY_RE.test(line) || IGNORED_ACTIVITY_CONTEXT_RE.test(line)) {
      currentRecord = null;
      continue;
    }

    const indent = leadingIndent(line);

    if (ACTIVITY_RECORD_HEADER_RE.test(line)) {
      const extracted = extractComponentFromText(line);
      currentRecord =
        extracted !== null
          ? {
              packageName: extracted.packageName,
              component: extracted.component,
              indent,
            }
          : null;
      if (currentRecord !== null && ACTIVITY_VISIBLE_ATTR_RE.test(line)) {
        visiblePackages.add(currentRecord.packageName);
        visibleComponents.add(currentRecord.component);
        if (ACTIVITY_RESUMED_ATTR_RE.test(line)) {
          resumedPackages.add(currentRecord.packageName);
        }
      }
      continue;
    }

    if (currentRecord !== null) {
      if (indent <= currentRecord.indent) {
        currentRecord = null;
        continue;
      }
      if (ACTIVITY_VISIBLE_ATTR_RE.test(line)) {
        visiblePackages.add(currentRecord.packageName);
        visibleComponents.add(currentRecord.component);
        if (ACTIVITY_RESUMED_ATTR_RE.test(line)) {
          resumedPackages.add(currentRecord.packageName);
        }
      }
    }
  }

  return {
    recognized: true,
    keyguardActive,
    notificationShadeActive,
    visiblePackages: [...visiblePackages],
    visibleComponents: [...visibleComponents],
    focusedPackages: focusMetadata.focusedPackages,
    focusedComponents: focusMetadata.focusedComponents,
    focusedAppComponents: focusMetadata.focusedAppComponents,
    currentFocusWindows: focusMetadata.currentFocusWindows,
    hasUnresolvedCurrentFocus: focusMetadata.hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp: focusMetadata.hasUnresolvedFocusedApp,
    resumedPackages: [...resumedPackages],
    displayRotations: parsedRotations.entries,
    rotationValues: parsedRotations.values,
  };
}
