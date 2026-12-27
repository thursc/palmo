import {
  isForceStrictEnforced,
  type GuardMode,
  type SensitiveAppsPolicy,
  type UiAccessOptions,
  type UiWindowContext,
} from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import type { UiDaemonManager, UiDaemonMode } from "../ui-daemon.js";
import type { UiSnapshotCache } from "./cache.js";
import type { UiSnapshot } from "./types.js";

export const DEFAULT_MAX_UI_NODES = 200;

export interface UiGuardOptions {
  readonly mode?: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly allowUi?: boolean;
  readonly sensitivePolicy?: SensitiveAppsPolicy;
  readonly sensitivePolicyPath?: string;
  readonly extraSensitiveApps?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface CaptureUiSnapshotOptions {
  readonly guardOptions?: UiGuardOptions;
  readonly maxNodes?: number;
  readonly timeoutMs?: number;
  readonly snapshotCache?: UiSnapshotCache;
  readonly uiDaemonManager?: UiDaemonManager;
  readonly uiDaemonMode?: UiDaemonMode;
  readonly onCleanupWarning?: (warning: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UiSnapshotWithContext {
  readonly snapshot: UiSnapshot;
  readonly windowContext?: UiWindowContext;
  readonly contextChangedDuringCapture: boolean;
  readonly cleanupWarning?: string;
}

export interface CaptureSettledUiSnapshotOptions extends CaptureUiSnapshotOptions {
  readonly settleTimeoutMs?: number;
  readonly waitForReady?: boolean;
  readonly quietMs?: number;
  readonly expectedPackage?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SettledUiSnapshotWithContext extends UiSnapshotWithContext {
  readonly settleAbortedByError: boolean;
  readonly usedDaemonWaitSettle: boolean;
  /** Only a confirmed, non-timeout daemon response establishes event-driven stability. */
  readonly daemonSettled?: boolean;
}

export function resolveUiAccessOptions(
  guardOptions?: UiGuardOptions,
  env?: NodeJS.ProcessEnv,
): UiAccessOptions {
  const resolved: {
    mode: GuardMode;
    lockUiByDefault?: boolean;
    allowUi?: boolean;
    sensitivePolicy?: SensitiveAppsPolicy;
    sensitivePolicyPath?: string;
    extraSensitiveApps?: readonly string[];
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {
    mode: guardOptions?.mode ?? "strict",
  };

  if (guardOptions?.lockUiByDefault !== undefined) {
    resolved.lockUiByDefault = guardOptions.lockUiByDefault;
  }
  if (guardOptions?.allowUi !== undefined) {
    resolved.allowUi = guardOptions.allowUi;
  }
  if (guardOptions?.sensitivePolicy !== undefined) {
    resolved.sensitivePolicy = guardOptions.sensitivePolicy;
  }
  if (guardOptions?.sensitivePolicyPath !== undefined) {
    resolved.sensitivePolicyPath = guardOptions.sensitivePolicyPath;
  }
  if (guardOptions?.extraSensitiveApps !== undefined) {
    resolved.extraSensitiveApps = guardOptions.extraSensitiveApps;
  }
  if (guardOptions?.timeoutMs !== undefined) {
    resolved.timeoutMs = guardOptions.timeoutMs;
  }
  const baseEnv = guardOptions?.env ?? env;
  if (isForceStrictEnforced(guardOptions?.env, env)) {
    resolved.env = { ...(baseEnv ?? {}), PALMO_FORCE_STRICT: "1" };
  } else if (baseEnv !== undefined) {
    resolved.env = baseEnv;
  }

  return resolved;
}

export function validateMaxNodes(maxNodes: number | undefined): number {
  const resolved = maxNodes ?? DEFAULT_MAX_UI_NODES;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(resolved)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }
  return resolved;
}

export function validateOptionalTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid timeoutMs value: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }
}
