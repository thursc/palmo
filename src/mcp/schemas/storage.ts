import { z } from "zod";

import { MAX_STORAGE_LIST_LIMIT, MAX_STORAGE_TRASH_PATHS } from "../../core/storage/storage.js";
import {
  GuardModeSchema,
  NonEmptyStringSchema,
  OptionalNonEmptyStringSchema,
  TARGET_DEVICE_DESCRIPTION,
} from "./common.js";

export const StorageManageInputSchema = z
  .object({
    action: z
      .enum(["analyze", "list", "trash", "move"])
      .describe(
        "Analyze usage, list metadata, quarantine or rename.",
      ),
    device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    path: OptionalNonEmptyStringSchema.describe(
      "Analyze/list root (default /sdcard).",
    ),
    paths: z
      .array(NonEmptyStringSchema)
      .min(1, "paths must contain at least one /sdcard path when provided.")
      .max(
        MAX_STORAGE_TRASH_PATHS,
        `paths can contain at most ${MAX_STORAGE_TRASH_PATHS} items.`,
      )
      .optional()
      .describe("Trash targets."),
    from: OptionalNonEmptyStringSchema.describe(
      "Move source.",
    ),
    to: OptionalNonEmptyStringSchema.describe(
      "Move destination.",
    ),
    dryRun: z
      .boolean()
      .optional()
      .describe(
        "Preview trash/move (default true).",
      ),
    guardMode: GuardModeSchema.optional().describe(
      "Strict protects DCIM, Android data/obb and WhatsApp backups; PALMO_FORCE_STRICT blocks open.",
    ),
    limit: z
      .number()
      .int()
      .min(1, "limit must be an integer >= 1.")
      .max(
        MAX_STORAGE_LIST_LIMIT,
        `limit must be at most ${MAX_STORAGE_LIST_LIMIT}.`,
      )
      .optional()
      .describe(
        "Entry cap: analyze 20, list 50 by default.",
      ),
    minSizeMb: z
      .number()
      .finite("minSizeMb must be a finite number.")
      .min(0, "minSizeMb must be >= 0.")
      .optional()
      .describe(
        "Analyze largestFiles threshold (default 10 MB).",
      ),
    includeAndroid: z
      .boolean()
      .optional()
      .describe(
        "Analyze Android/data and obb too (slower).",
      ),
  })
  .strict();

export type StorageManageArgs = z.infer<typeof StorageManageInputSchema>;
