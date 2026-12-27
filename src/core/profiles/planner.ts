import type { AdbTransport } from "../adb/transport.js";
import { planAppopRules } from "./plan-appops.js";
import { planBatteryWhitelist, planStandbyBucketRules } from "./plan-background.js";
import { planPackageRules } from "./plan-packages.js";
import { planSettingRules } from "./plan-settings.js";
import type { InspectProfileOptions, PlanContext, ProfileInspectionResult } from "./plan-types.js";
import { buildShellOptions } from "./shell-output.js";
import type { DeviceProfile } from "./types.js";

/** Read-only: compares the profile with the device and returns the steps needed to converge. */
export async function inspectProfileAgainstDevice(
  transport: AdbTransport,
  serial: string,
  profile: DeviceProfile,
  options: InspectProfileOptions,
): Promise<ProfileInspectionResult> {
  const ctx: PlanContext = {
    transport,
    serial,
    profile,
    options,
    shellOpts: buildShellOptions(options.timeoutMs),
    steps: [],
    skippedNoop: [],
  };

  const { oem, uadCatalog } = await planPackageRules(ctx);
  await planSettingRules(ctx);
  await planAppopRules(ctx);
  await planStandbyBucketRules(ctx);
  await planBatteryWhitelist(ctx);

  return { oem, uadCatalog, steps: ctx.steps, skippedNoop: ctx.skippedNoop };
}
