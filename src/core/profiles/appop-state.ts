import { isRunAnyInBackgroundOp, type AppopMode } from "../history/history.js";
import { PalmoError } from "../types.js";
import {
  ANDROID_EXCEPTION_TOKEN_RE,
  ANDROID_FAILURE_LINE_RE,
  escapeRegExp,
  firstLine,
} from "./shell-output.js";
import { PROFILE_APPOP_MODES, type ParsedAppopState } from "./types.js";

const VALID_APPOP_MODE_SET: ReadonlySet<string> = new Set<AppopMode>(PROFILE_APPOP_MODES);

function normalizeAppopModeToken(raw: string): AppopMode | null {
  const lower = raw.trim().toLowerCase();
  return VALID_APPOP_MODE_SET.has(lower) ? (lower as AppopMode) : null;
}

interface DetailedAppopState extends ParsedAppopState {
  readonly uidMode: AppopMode | null;
}

export function parseDetailedAppopStateOutput(
  stdout: string,
  op: string,
  packageName: string,
): DetailedAppopState {
  const normalized = stdout.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Empty output from "cmd appops get ${packageName} ${op}".`,
      retryable: false,
    });
  }

  if (ANDROID_FAILURE_LINE_RE.test(normalized) || ANDROID_EXCEPTION_TOKEN_RE.test(normalized)) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading appop "${op}" for "${packageName}" failed: ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const canonicalOp = /^OP_.+/i.test(op) ? op.slice(3) : op;
  const escapedOp = escapeRegExp(canonicalOp);
  const noOperationsRe = /^No operations\.?$/i;
  const packageOpRe = new RegExp(
    `^\\s*(?:OP_)?${escapedOp}\\s*:\\s*([A-Za-z]+)(?:\\s*[;,(]|\\s*$)`,
    "i",
  );
  const uidOpWithNameRe = new RegExp(
    `^\\s*Uid\\s+mode\\s*:\\s*(?:OP_)?${escapedOp}\\s*:\\s*([A-Za-z]+)(?:\\s*[;,(]|\\s*$)`,
    "i",
  );
  const uidBareModeRe = /^\s*Uid\s+mode\s*:\s*([A-Za-z]+)(?:\s*[;,(]|\s*$)/i;
  const defaultModeRe = /^\s*Default\s+mode\s*:\s*([A-Za-z]+)(?:\s*[;,(]|\s*$)/i;

  let packageMode: AppopMode | null = null;
  let uidMode: AppopMode | null = null;
  let defaultMode: AppopMode | null = null;
  let hasNoOperations = false;
  let hasUnrecognizedLine = false;

  const lines = normalized.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (noOperationsRe.test(trimmed)) {
      hasNoOperations = true;
      continue;
    }

    const uidNamedMatch = uidOpWithNameRe.exec(trimmed);
    if (uidNamedMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(uidNamedMatch[1]);
      if (parsedMode !== null) {
        uidMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const uidBareMatch = uidBareModeRe.exec(trimmed);
    if (uidBareMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(uidBareMatch[1]);
      if (parsedMode !== null) {
        uidMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const defaultMatch = defaultModeRe.exec(trimmed);
    if (defaultMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(defaultMatch[1]);
      if (parsedMode !== null) {
        if (defaultMode !== null && defaultMode !== parsedMode) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: `Conflicting default appop modes for "${packageName}" "${op}": "${defaultMode}" vs "${parsedMode}".`,
            retryable: false,
          });
        }
        defaultMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    const pkgMatch = packageOpRe.exec(trimmed);
    if (pkgMatch?.[1] !== undefined) {
      const parsedMode = normalizeAppopModeToken(pkgMatch[1]);
      if (parsedMode !== null) {
        packageMode = parsedMode;
      } else {
        hasUnrecognizedLine = true;
      }
      continue;
    }

    hasUnrecognizedLine = true;
  }

  if (hasNoOperations && hasUnrecognizedLine) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unable to parse appop mode for "${packageName}" "${op}": ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const isRunAnyBg = isRunAnyInBackgroundOp(op);

  if (isRunAnyBg) {
    if (uidMode !== null && uidMode !== "allow" && uidMode !== "default") {
      // In AOSP AppOpsService, an explicit non-default UID mode takes precedence over package mode.
      return {
        effectiveMode: uidMode,
        packageMode: packageMode ?? "default",
        uidMode,
      };
    }
    if (packageMode !== null) {
      if (packageMode === "default") {
        // AOSP AppStateTrackerImpl treats persisted MODE_DEFAULT (3) != MODE_ALLOWED (0)
        // as background-restricted, so an explicit "default" entry is NOT effectively "allow".
        return { effectiveMode: "default", packageMode: "default", uidMode };
      }
      if (packageMode === "allow" && uidMode === "default") {
        // Persisted UID MODE_DEFAULT (3) != MODE_ALLOWED (0) keeps the UID restricted even if package is allow.
        return { effectiveMode: "default", packageMode: "allow", uidMode };
      }
      return { effectiveMode: packageMode, packageMode, uidMode };
    }
    if (uidMode !== null) {
      return { effectiveMode: uidMode, packageMode: "default", uidMode };
    }
    if (hasNoOperations) {
      return { effectiveMode: defaultMode ?? "allow", packageMode: "default", uidMode: null };
    }
  } else {
    if (packageMode !== null) {
      if (packageMode === "default") {
        const effective =
          uidMode !== null && uidMode !== "default" ? uidMode : (defaultMode ?? "default");
        return { effectiveMode: effective, packageMode: "default", uidMode };
      }
      return { effectiveMode: packageMode, packageMode, uidMode };
    }
    if (uidMode !== null) {
      // Only Uid mode is set; no package-level override exists ("default").
      const effective = uidMode === "default" ? (defaultMode ?? "default") : uidMode;
      return { effectiveMode: effective, packageMode: "default", uidMode };
    }
    if (hasNoOperations) {
      return { effectiveMode: defaultMode ?? "default", packageMode: "default", uidMode: null };
    }
  }

  if (lines.length === 1) {
    const bare = normalizeAppopModeToken(normalized);
    if (bare !== null) {
      return { effectiveMode: bare, packageMode: bare, uidMode: null };
    }
  }

  throw new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: `Unable to parse appop mode for "${packageName}" "${op}": ${firstLine(normalized)}`,
    retryable: false,
  });
}

export function parseAppopStateOutput(
  stdout: string,
  op: string,
  packageName: string,
): ParsedAppopState {
  const { effectiveMode, packageMode } = parseDetailedAppopStateOutput(stdout, op, packageName);
  return { effectiveMode, packageMode };
}

export function parseAppopModeOutput(
  stdout: string,
  op: string,
  packageName: string,
): AppopMode {
  return parseAppopStateOutput(stdout, op, packageName).effectiveMode;
}
