import { z } from "zod";

import {
  boundedInt,
  limits,
  snapshotFormat,
  snapshotIssue,
} from "../../core/ui/action-contract.js";
import { UiActionBatchSchema } from "../../core/ui/actions.js";
import { UI_DRIVERS } from "../../core/ui/scrcpy.js";
import {
  GuardModeSchema,
  OptionalNonEmptyStringSchema,
  TARGET_DEVICE_DESCRIPTION,
} from "./common.js";

const UiDriverSchema = z.enum(UI_DRIVERS);

function snapshotIssueRefinement(kind: Parameters<typeof snapshotIssue>[0]) {
  return (
    args: Parameters<typeof snapshotIssue>[1],
    ctx: z.RefinementCtx,
  ): void => {
    const message = snapshotIssue(kind, args);
    if (message) ctx.addIssue({ code: "custom", message });
  };
}

export const UiSnapshotInputSchema = z
  .object({
    delta: z.boolean().optional(),
    sinceStateHash: OptionalNonEmptyStringSchema.describe(
      "Diff cached hash or return compact with deltaFallback; requires delta=true.",
    ),
    mode: z
      .enum(["snapshot", "screenshot"])
      .default("snapshot")
      .describe(
        "Element refs e1..eN + stateHash or PNG.",
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    guardMode: GuardModeSchema.default("strict").describe(
      "Strict blocks sensitive apps, FLAG_SECURE and keyguard.",
    ),
    lockUiByDefault: z
      .boolean()
      .optional()
      .describe("Require allowUi in strict mode."),
    allowUi: z
      .boolean()
      .optional()
      .describe("Override lockUiByDefault."),
    maxNodes: boundedInt(limits.maxNodes).optional()
      .describe("Tree node cap (default 200)."),
    format: snapshotFormat.optional().describe(
      "Tree: compact lines (default) or full objects.",
    ),
    maxDimension: boundedInt(limits.maxDimension).optional()
      .describe(
        "PNG edge cap (default 1280 px; no upscale).",
      ),
    driver: UiDriverSchema.optional().describe(
      "PNG driver (auto prefers configured scrcpy+ffmpeg).",
    ),
  })
  .strict()
  .superRefine(snapshotIssueRefinement("snap"));

export const UiActInputSchema = z
  .object({
    sinceStateHash: OptionalNonEmptyStringSchema.describe("Base hash; requires delta=true."),
    delta: z.boolean().optional().describe(
      "Compact thenSnapshot diff vs expectedStateHash or last cached tree.",
    ),
    actions: UiActionBatchSchema.describe(
      "1-50 steps: tap, type (opt submit), swipe, key (HOME/BACK/ENTER), wait, tapText, typeInto, scrollToText, tapAndWaitChange, waitForText, waitSettle.",
    ),
    expectedStateHash: OptionalNonEmptyStringSchema.describe(
      "Abort on STALE_UI_STATE for sensitive actions.",
    ),
    thenSnapshot: z
      .boolean()
      .optional()
      .describe("Return tree after success."),
    settleTimeoutMs: boundedInt(limits.settleTimeoutMs).optional()
      .describe(
        `Snapshot auto-settle: ${limits.settleTimeoutMs.default} ms; 0 to skip.`,
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    guardMode: GuardModeSchema.default("strict").describe(
      "UI privacy guard.",
    ),
    lockUiByDefault: z
      .boolean()
      .optional()
      .describe("Require allowUi in strict mode."),
    allowUi: z
      .boolean()
      .optional()
      .describe("Override lockUiByDefault."),
    maxNodes: boundedInt(limits.maxNodes).optional()
      .describe(
        "Match ui_snapshot node cap for refs/hash (default 200).",
      ),
    format: snapshotFormat.optional().describe(
      "Returned tree (default compact).",
    ),
    driver: UiDriverSchema.optional().describe(
      "Input driver (auto prefers configured scrcpy).",
    ),
  })
  .strict()
  .superRefine(snapshotIssueRefinement("act"));

export type UiSnapshotArgs = z.infer<typeof UiSnapshotInputSchema>;
export type UiActArgs = z.infer<typeof UiActInputSchema>;
