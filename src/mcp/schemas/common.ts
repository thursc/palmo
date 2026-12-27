import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const NonEmptyStringSchema = z
  .string()
  .min(1, "Value must be a non-empty string.")
  .refine((value) => value.trim().length > 0, "Value cannot be blank whitespace.");

export const OptionalNonEmptyStringSchema = NonEmptyStringSchema.optional();

export const GuardModeSchema = z.enum(["strict", "open"]);

export const TARGET_DEVICE_DESCRIPTION =
  "Serial; skip device_list for one device or PALMO_DEVICE.";

export const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/** Hints for tools that change device state but destroy nothing. */
export const MUTATING_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

export const DeviceListInputSchema = z
  .object({
    device: OptionalNonEmptyStringSchema.describe(
      "Filter by serial; omit for all.",
    ),
  })
  .strict();

function targetDeviceInputSchema() {
  return z
    .object({
      device: OptionalNonEmptyStringSchema.describe(TARGET_DEVICE_DESCRIPTION),
    })
    .strict();
}

export const DeviceInfoInputSchema = targetDeviceInputSchema();

export const DeviceDiagInputSchema = targetDeviceInputSchema();
