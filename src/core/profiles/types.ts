import type { UadCatalog } from "../apps/uad.js";
import type { GuardMode, ProtectedPackageOptions } from "../guard/guard.js";
import type { AppopMode } from "../history/history.js";

export const PROFILE_APPOP_MODES = [
  "allow",
  "ignore",
  "deny",
  "default",
  "foreground",
] as const;

export const PROFILE_STANDBY_BUCKETS = [
  "active",
  "working_set",
  "frequent",
  "rare",
  "restricted",
] as const;

export type ProfileAppopMode = (typeof PROFILE_APPOP_MODES)[number];
export type ProfileStandbyBucket = (typeof PROFILE_STANDBY_BUCKETS)[number];

export interface ProfilePackages {
  readonly disable: readonly string[];
  readonly uninstallSystem: readonly string[];
}

export interface ProfileSettings {
  readonly global: Readonly<Record<string, string>>;
  readonly secure: Readonly<Record<string, string>>;
  readonly system: Readonly<Record<string, string>>;
}

export interface ProfileAppopRule {
  readonly packageName: string;
  readonly op: string;
  readonly mode: ProfileAppopMode;
}

export interface ProfileStandbyBucketRule {
  readonly packageName: string;
  readonly bucket: ProfileStandbyBucket;
}

export interface DeviceProfile {
  readonly name: string;
  readonly description?: string;
  readonly guardMode: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly packages: ProfilePackages;
  readonly settings: ProfileSettings;
  readonly appops: readonly ProfileAppopRule[];
  readonly standbyBuckets: readonly ProfileStandbyBucketRule[];
  readonly batteryWhitelist: readonly string[];
}

export interface DeviceProfileInput {
  readonly name: string;
  readonly description?: string;
  readonly guardMode?: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly packages?: {
    readonly disable?: readonly string[];
    readonly uninstallSystem?: readonly string[];
  };
  readonly settings?: {
    readonly global?: Readonly<Record<string, string>>;
    readonly secure?: Readonly<Record<string, string>>;
    readonly system?: Readonly<Record<string, string>>;
  };
  readonly appops?: readonly ProfileAppopRule[];
  readonly standbyBuckets?: readonly ProfileStandbyBucketRule[];
  readonly batteryWhitelist?: readonly string[];
}

export type ProfileChangeKind =
  | "package_disable"
  | "package_uninstall_system"
  | "setting_put"
  | "appop_set"
  | "standby_bucket"
  | "battery_whitelist";

export interface ProfilePlannedChange {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly current: string | null;
  readonly desired: string;
  readonly command: string;
}

export type ProfileSkipReason =
  | "already_disabled"
  | "not_installed"
  | "already_absent"
  | "already_set";

export interface ProfileSkippedNoop {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly reason: ProfileSkipReason;
  readonly current: string | null;
  readonly desired: string;
}

export interface ApplyProfileOptions {
  readonly serial?: string;
  readonly dryRun?: boolean;
  readonly policyOptions?: ProtectedPackageOptions;
  readonly uadCatalog?: UadCatalog;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface ParsedAppopState {
  readonly effectiveMode: AppopMode;
  readonly packageMode: AppopMode;
}

export interface ApplyProfileResult {
  readonly serial: string;
  readonly profileName: string;
  readonly guardMode: GuardMode;
  readonly dryRun: boolean;
  readonly planned: readonly ProfilePlannedChange[];
  readonly applied: readonly ProfilePlannedChange[];
  readonly skippedNoop: readonly ProfileSkippedNoop[];
  readonly historyId: string | null;
}

export interface ProfileDrift {
  readonly kind: ProfileChangeKind;
  readonly target: string;
  readonly expected: string;
  readonly actual: string | null;
  readonly message: string;
}

export interface VerifyProfileOptions {
  readonly serial?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}

export interface VerifyProfileResult {
  readonly serial: string;
  readonly profileName: string;
  readonly guardMode: GuardMode;
  readonly compliant: boolean;
  readonly driftCount: number;
  readonly drifts: readonly ProfileDrift[];
}
