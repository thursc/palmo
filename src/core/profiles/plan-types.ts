import type { AdbTransport, ShellExecOptions } from "../adb/transport.js";
import type { UadCatalog } from "../apps/uad.js";
import type { NormalizedOem } from "../diag/diagnostics.js";
import type { ProtectedPackageOptions } from "../guard/guard.js";
import type { HistoryEntry } from "../history/history.js";
import type { DeviceProfile, ProfilePlannedChange, ProfileSkippedNoop } from "./types.js";

export interface InternalPlannedStep {
  readonly change: ProfilePlannedChange;
  readonly historyEntry: HistoryEntry | null;
  readonly driftMessage: string;
  readonly packageName?: string;
  readonly systemCodePath?: string;
}

export interface InspectProfileOptions {
  readonly enforcePolicy: boolean;
  readonly policyOptions?: ProtectedPackageOptions | undefined;
  readonly uadCatalog?: UadCatalog | undefined;
  readonly dataDir?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Shared by the rule planners, which append to `steps` and `skippedNoop` in execution order. */
export interface PlanContext {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly profile: DeviceProfile;
  readonly options: InspectProfileOptions;
  readonly shellOpts: ShellExecOptions | undefined;
  readonly steps: InternalPlannedStep[];
  readonly skippedNoop: ProfileSkippedNoop[];
}

export interface PackagePolicyState {
  readonly oem: NormalizedOem | null;
  readonly uadCatalog: UadCatalog | null;
}

export interface ProfileInspectionResult extends PackagePolicyState {
  readonly steps: readonly InternalPlannedStep[];
  readonly skippedNoop: readonly ProfileSkippedNoop[];
}
