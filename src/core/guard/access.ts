import type { AdbTransport } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import { isForceStrictEnforced } from "./force-strict.js";
import { matchesPackagePattern, resolveSensitivePatterns } from "./policies.js";
import type {
  ParsedWindowEntry,
  SensitiveAppsPolicy,
  UiAccessOptions,
  UiAccessResult,
  UiGuardBlockReason,
} from "./types.js";
import { captureUiState, type CapturedUiState } from "./ui-state-dump.js";
import { buildUiWindowContext } from "./window-context.js";
import { CREDENTIAL_UI_RE, expandComponentClassName } from "./window-identity.js";

function blockedResult(
  reason: UiGuardBlockReason,
  message: string,
  visiblePackages: readonly string[] = [],
  matchedPackages: readonly string[] = [],
): UiAccessResult {
  return { allowed: false, mode: "strict", reason, message, matchedPackages, visiblePackages };
}

function findSensitiveMatches(
  visiblePackages: ReadonlySet<string>,
  visibleComponents: ReadonlySet<string>,
  windows: readonly ParsedWindowEntry[],
  sensitivePatterns: readonly string[],
): ReadonlySet<string> {
  const matchedSensitive = new Set<string>();

  for (const pkg of visiblePackages) {
    if (sensitivePatterns.some((pattern) => matchesPackagePattern(pkg, pattern))) {
      matchedSensitive.add(pkg);
    }
  }

  for (const comp of visibleComponents) {
    const expanded = expandComponentClassName(comp);
    if (expanded !== null) {
      if (
        sensitivePatterns.some(
          (pattern) =>
            matchesPackagePattern(expanded.packageName, pattern) ||
            matchesPackagePattern(expanded.fullClassName, pattern),
        ) ||
        CREDENTIAL_UI_RE.test(expanded.fullClassName)
      ) {
        matchedSensitive.add(expanded.packageName);
      }
    }
  }

  for (const win of windows) {
    if (win.visible && win.isCredentialUi) {
      matchedSensitive.add(win.packageName ?? win.title);
    }
  }

  return matchedSensitive;
}

function evaluateUiState(
  { parsedActivities, parsedWindows }: CapturedUiState,
  sensitivePatterns: readonly string[],
): UiAccessResult {
  const visiblePackageSet = new Set<string>([
    ...parsedActivities.visiblePackages,
    ...parsedActivities.focusedPackages,
    ...parsedWindows.focusedPackages,
  ]);
  const visibleComponentSet = new Set<string>([
    ...parsedActivities.visibleComponents,
    ...parsedActivities.focusedComponents,
    ...parsedWindows.focusedComponents,
  ]);

  for (const win of parsedWindows.windows) {
    if (!win.visible) {
      continue;
    }
    if (win.packageName !== null) {
      visiblePackageSet.add(win.packageName);
    }
    if (win.component !== null) {
      visibleComponentSet.add(win.component);
    }
  }

  const visiblePackages = [...visiblePackageSet];

  if (parsedActivities.keyguardActive || parsedWindows.keyguardActive) {
    return blockedResult(
      "KEYGUARD_ACTIVE",
      "Device lockscreen/keyguard is active; UI access blocked in strict mode.",
      visiblePackages,
    );
  }

  if (parsedActivities.notificationShadeActive || parsedWindows.notificationShadeActive) {
    return blockedResult(
      "NOTIFICATION_SHADE_ACTIVE",
      "Notification shade is active; UI access blocked in strict mode.",
      visiblePackages,
    );
  }

  if (parsedActivities.visiblePackages.length === 0 || parsedWindows.windows.length === 0) {
    return blockedResult(
      "DUMP_PARSE_FAILED",
      "Incomplete active activity or window state parsed from dumpsys output (fail-closed).",
      visiblePackages,
    );
  }

  const secureWindows = parsedWindows.windows.filter((win) => win.visible && win.hasFlagSecure);
  if (secureWindows.length > 0) {
    const matchedSecure = [
      ...new Set(
        secureWindows
          .map((win) => win.packageName ?? win.title)
          .filter((value) => value.length > 0),
      ),
    ];
    return blockedResult(
      "FLAG_SECURE_ACTIVE",
      `Visible window with FLAG_SECURE detected (${matchedSecure.join(", ")}); UI access blocked in strict mode.`,
      visiblePackages,
      matchedSecure,
    );
  }

  const matchedSensitive = findSensitiveMatches(
    visiblePackageSet,
    visibleComponentSet,
    parsedWindows.windows,
    sensitivePatterns,
  );
  if (matchedSensitive.size > 0) {
    const matchedList = [...matchedSensitive];
    return blockedResult(
      "SENSITIVE_APP_VISIBLE",
      `Sensitive app visible (${matchedList.join(", ")}); UI access blocked in strict mode.`,
      visiblePackages,
      matchedList,
    );
  }

  const visibleWindows = parsedWindows.windows.filter((win) => win.visible);
  if (
    visibleWindows.length === 0 ||
    visibleWindows.some((win) => !win.hasInspectableAttrs || !win.hasVisibilityAttrs)
  ) {
    return blockedResult(
      "DUMP_PARSE_FAILED",
      "Visible window blocks lack required visibility or layout attributes to verify FLAG_SECURE (fail-closed).",
      visiblePackages,
    );
  }

  return {
    allowed: true,
    mode: "strict",
    message: "UI access allowed in strict mode.",
    matchedPackages: [],
    visiblePackages,
    windowContext: buildUiWindowContext(parsedActivities, parsedWindows),
  };
}

export async function checkUiAccess(
  transport: AdbTransport,
  serial: string,
  options: UiAccessOptions,
): Promise<UiAccessResult> {
  if (options.mode === "open") {
    if (isForceStrictEnforced(options.env)) {
      return blockedResult(
        "FORCE_STRICT_ENFORCED",
        'Guard mode "open" is disabled by PALMO_FORCE_STRICT.',
      );
    }
    return {
      allowed: true,
      mode: "open",
      message: "UI access allowed in open mode.",
      matchedPackages: [],
      visiblePackages: [],
    };
  }

  if (options.mode !== "strict") {
    return blockedResult(
      "DUMP_PARSE_FAILED",
      `Unknown guard mode "${String(options.mode)}"; blocking UI access (fail-closed).`,
    );
  }

  if (options.lockUiByDefault === true && options.allowUi !== true) {
    return blockedResult(
      "UI_LOCKED_BY_DEFAULT",
      "UI access is locked by default in strict mode. Pass --allow-ui explicitly to unlock UI commands.",
    );
  }

  const sensitivePolicyOptions: {
    policy?: SensitiveAppsPolicy;
    policyPath?: string;
    extraSensitive?: readonly string[];
  } = {};
  if (options.sensitivePolicy !== undefined) {
    sensitivePolicyOptions.policy = options.sensitivePolicy;
  }
  if (options.sensitivePolicyPath !== undefined) {
    sensitivePolicyOptions.policyPath = options.sensitivePolicyPath;
  }
  if (options.extraSensitiveApps !== undefined) {
    sensitivePolicyOptions.extraSensitive = options.extraSensitiveApps;
  }

  const sensitivePatterns = resolveSensitivePatterns(sensitivePolicyOptions);
  const captured = await captureUiState(transport, serial, options.timeoutMs);
  if (!captured.ok) {
    return blockedResult("DUMP_PARSE_FAILED", captured.message);
  }
  return evaluateUiState(captured, sensitivePatterns);
}

export async function assertUiAllowed(
  transport: AdbTransport,
  serial: string,
  options: UiAccessOptions,
): Promise<UiAccessResult> {
  const result = await checkUiAccess(transport, serial, options);
  if (!result.allowed) {
    const reasonTag = result.reason !== undefined ? ` (${result.reason})` : "";
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `${result.message}${reasonTag}`,
      retryable: false,
    });
  }
  return result;
}
