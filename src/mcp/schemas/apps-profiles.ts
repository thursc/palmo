import { z } from "zod";

import { APP_LIST_FILTERS } from "../../core/apps/apps.js";
import { DEBLOAT_ACTIONS } from "../../core/apps/debloat.js";
import { boundedInt, limits, snapshotFormat } from "../../core/ui/action-contract.js";
import {
  GuardModeSchema,
  NonEmptyStringSchema,
  OptionalNonEmptyStringSchema,
  TARGET_DEVICE_DESCRIPTION,
} from "./common.js";

const MAX_DEBLOAT_PACKAGES = 500;

export const AppManageInputSchema = z
  .object({
    action: z
      .enum(["list", "install", "launch", "stop", "open-url"])
      .describe("App operation."),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    filter: z
      .enum(APP_LIST_FILTERS)
      .optional()
      .describe("List filter."),
    query: OptionalNonEmptyStringSchema.describe(
      "List: package substring (case-insensitive). Launch: fuzzy name/package; ambiguity fails.",
    ),
    apkPath: OptionalNonEmptyStringSchema.describe(
      "Install: local APK.",
    ),
    packageName: OptionalNonEmptyStringSchema.describe(
      "Required for stop or launch without query.",
    ),
    url: OptionalNonEmptyStringSchema.describe(
      "Open-url: HTTP(S) only.",
    ),
    thenSnapshot: z
      .boolean()
      .optional()
      .describe(
        "Launch: wait for focus and return UI.",
      ),
    format: snapshotFormat.optional().describe(
      "Launch snapshot (default compact).",
    ),
    settleTimeoutMs: boundedInt(limits.settleTimeoutMs).optional()
      .describe(
        `Launch settle budget: ${limits.launchSettleTimeoutMs} ms; 0 skips.`,
      ),
    guardMode: GuardModeSchema.optional().describe(
      "Launch UI: strict by default; PALMO_FORCE_STRICT blocks open.",
    ),
  })
  .strict();

export const DebloatInputSchema = z
  .object({
    action: z
      .enum(["sync", "dry-run", "apply"])
      .default("dry-run")
      .describe(
        "Sync updates local catalog; apply records undo.",
      ),
    device: OptionalNonEmptyStringSchema.describe(
      `${TARGET_DEVICE_DESCRIPTION} Omit for sync.`,
    ),
    includeAdvanced: z
      .boolean()
      .optional()
      .describe("Also include Advanced."),
    mode: z
      .enum(DEBLOAT_ACTIONS)
      .optional()
      .describe(
        "Suspend if disable is blocked; uninstall only system APKs for user 0 (-k).",
      ),
    packages: z
      .array(NonEmptyStringSchema)
      .min(1, "packages must contain at least one package name when provided.")
      .max(MAX_DEBLOAT_PACKAGES, `packages can contain at most ${MAX_DEBLOAT_PACKAGES} items.`)
      .optional()
      .describe("Restrict to these packages."),
  })
  .strict();

export const ProfileApplyInputSchema = z
  .object({
    action: z
      .enum(["dry-run", "apply", "verify"])
      .default("dry-run")
      .describe(
        "Preview diff, apply with undo or verify compliance.",
      ),
    profilePath: NonEmptyStringSchema.describe(
      "YAML profile path.",
    ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
  })
  .strict();

export const UndoInputSchema = z
  .object({
    historyId: NonEmptyStringSchema.describe(
      "ID from debloat, profile_apply or storage_manage.",
    ),
    device: OptionalNonEmptyStringSchema.describe(
      `${TARGET_DEVICE_DESCRIPTION} Must match history.`,
    ),
  })
  .strict();
