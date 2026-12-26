import { z } from "zod";
import { DEFAULT_MAX_UI_NODES } from "./snapshot.js";
import { DEFAULT_SCREENSHOT_MAX_DIMENSION } from "./screenshot.js";
import {
  DEFAULT_UI_SETTLE_TIMEOUT_MS, MAX_UI_SETTLE_TIMEOUT_MS, DEFAULT_UI_SETTLE_QUIET_MS,
  MIN_UI_SETTLE_QUIET_MS, MAX_UI_SETTLE_QUIET_MS, DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS,
} from "./ui-daemon.js";

export const limits = {
  maxNodes: { min: 1, default: DEFAULT_MAX_UI_NODES, max: 4096 },
  maxDimension: { min: 1, default: DEFAULT_SCREENSHOT_MAX_DIMENSION, max: 16_384 },
  settleTimeoutMs: { min: 0, default: DEFAULT_UI_SETTLE_TIMEOUT_MS, max: MAX_UI_SETTLE_TIMEOUT_MS },
  launchSettleTimeoutMs: DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS,
  quietMs: { min: MIN_UI_SETTLE_QUIET_MS, default: DEFAULT_UI_SETTLE_QUIET_MS, max: MAX_UI_SETTLE_QUIET_MS },
  timeoutMs: { min: 200, default: 3000, max: 10_000 },
  waitMs: { min: 0, max: 10_000 },
  maxBatchActions: 50,
} as const;

export function boundedInt(range: { min: number; max: number }) {
  return z.number().int().min(range.min).max(range.max);
}

export const snapshotFormat = z.enum(["compact", "full"]);

interface SnapshotOptions {
  format?: "compact" | "full" | undefined;
  delta?: boolean | undefined;
  sinceStateHash?: string | undefined;
  thenSnapshot?: boolean | undefined;
  settleTimeoutMs?: number | undefined;
}

export function snapshotIssue(kind: "snap" | "act" | "launch", options: SnapshotOptions): string | undefined {
  const { format, delta, sinceStateHash, thenSnapshot, settleTimeoutMs } = options;
  if (kind !== "snap" && !thenSnapshot &&
      [format, delta, sinceStateHash, settleTimeoutMs].some(value => value !== undefined)) {
    return "Snapshot options require thenSnapshot=true.";
  }
  if (kind === "launch" && (delta !== undefined || sinceStateHash !== undefined)) return "Launch cannot request deltas.";
  if (sinceStateHash !== undefined && (!delta || !sinceStateHash.trim())) return "sinceStateHash requires delta=true and a non-empty hash.";
  if (delta && format === "full") return "delta requires compact format.";
  if (delta && kind === "snap" && sinceStateHash === undefined) return "delta requires sinceStateHash.";
  return undefined;
}
