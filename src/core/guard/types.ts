export type GuardMode = "strict" | "open";

export type UiGuardBlockReason =
  | "FORCE_STRICT_ENFORCED"
  | "UI_LOCKED_BY_DEFAULT"
  | "DUMP_PARSE_FAILED"
  | "KEYGUARD_ACTIVE"
  | "NOTIFICATION_SHADE_ACTIVE"
  | "FLAG_SECURE_ACTIVE"
  | "SENSITIVE_APP_VISIBLE";

export interface OemProtectedPolicy {
  readonly version: number;
  readonly common: readonly string[];
  readonly oems: Readonly<Record<string, readonly string[]>>;
}

export interface SensitiveAppsPolicy {
  readonly version: number;
  readonly categories: Readonly<Record<string, readonly string[]>>;
  readonly packages: readonly string[];
}

export interface ProtectedPackageOptions {
  readonly policy?: OemProtectedPolicy;
  readonly policyPath?: string;
  readonly extraProtected?: readonly string[];
}

export interface SensitivePackageOptions {
  readonly policy?: SensitiveAppsPolicy;
  readonly policyPath?: string;
  readonly extraSensitive?: readonly string[];
}

export interface UiAccessOptions {
  readonly mode: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly allowUi?: boolean;
  readonly sensitivePolicy?: SensitiveAppsPolicy;
  readonly sensitivePolicyPath?: string;
  readonly extraSensitiveApps?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UiVisibleWindowContext {
  readonly identity: string;
  readonly packageName: string | null;
  readonly explicitPackageName: string | null;
  readonly isSystemBar: boolean;
}

export interface UiWindowContext {
  readonly activityComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly visibleWindows: readonly string[];
  readonly resumedPackages: readonly string[];
  readonly currentFocusPackages: readonly (string | null)[];
  readonly visibleWindowDetails: readonly UiVisibleWindowContext[];
  readonly displayRotations: readonly string[];
  readonly hasConflictingRotations: boolean;
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
}

export interface UiAccessResult {
  readonly allowed: boolean;
  readonly mode: GuardMode;
  readonly reason?: UiGuardBlockReason;
  readonly message: string;
  readonly matchedPackages: readonly string[];
  readonly visiblePackages: readonly string[];
  readonly windowContext?: UiWindowContext;
}

export interface ParsedActivitiesDump {
  readonly recognized: boolean;
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly visiblePackages: readonly string[];
  readonly visibleComponents: readonly string[];
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
  readonly resumedPackages: readonly string[];
  readonly displayRotations: readonly string[];
  readonly rotationValues: readonly number[];
}

export interface ParsedWindowEntry {
  readonly windowToken: string | null;
  readonly title: string;
  readonly packageName: string | null;
  readonly explicitPackageName: string | null;
  readonly component: string | null;
  readonly visible: boolean;
  readonly hasVisibilityAttrs: boolean;
  readonly hasInspectableAttrs: boolean;
  readonly hasFlagSecure: boolean;
  readonly isKeyguardWindow: boolean;
  readonly isNotificationShade: boolean;
  readonly isCredentialUi: boolean;
  readonly isInputMethod: boolean;
  readonly isSystemBar: boolean;
}

export interface ParsedWindowsDump {
  readonly recognized: boolean;
  readonly keyguardActive: boolean;
  readonly notificationShadeActive: boolean;
  readonly windows: readonly ParsedWindowEntry[];
  readonly focusedPackages: readonly string[];
  readonly focusedComponents: readonly string[];
  readonly focusedAppComponents: readonly string[];
  readonly currentFocusWindows: readonly string[];
  readonly currentFocusPackages: readonly (string | null)[];
  readonly hasUnresolvedCurrentFocus: boolean;
  readonly hasUnresolvedFocusedApp: boolean;
  readonly displayRotations: readonly string[];
  readonly rotationValues: readonly number[];
}
