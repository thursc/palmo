import { resolveDevice, type AdbTransport } from "../adb/transport.js";
import { parseProfile } from "./loader.js";
import { inspectProfileAgainstDevice } from "./planner.js";
import type {
  DeviceProfileInput,
  ProfileDrift,
  VerifyProfileOptions,
  VerifyProfileResult,
} from "./types.js";

export async function verifyProfile(
  transport: AdbTransport,
  profileInput: DeviceProfileInput,
  options: VerifyProfileOptions = {},
): Promise<VerifyProfileResult> {
  const profile = parseProfile(profileInput, profileInput?.name ?? "profile");
  const device = await resolveDevice(transport, options.serial, options.env);

  const inspection = await inspectProfileAgainstDevice(transport, device.serial, profile, {
    enforcePolicy: false,
    timeoutMs: options.timeoutMs,
  });

  const drifts: ProfileDrift[] = inspection.steps.map((step) => ({
    kind: step.change.kind,
    target: step.change.target,
    expected: step.change.desired,
    actual: step.change.current,
    message: step.driftMessage,
  }));

  return {
    serial: device.serial,
    profileName: profile.name,
    guardMode: profile.guardMode,
    compliant: drifts.length === 0,
    driftCount: drifts.length,
    drifts,
  };
}
