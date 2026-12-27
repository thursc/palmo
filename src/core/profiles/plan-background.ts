import { buildShellCommand } from "../adb/escape.js";
import { PalmoError } from "../types.js";
import type { PlanContext } from "./plan-types.js";
import { assertReadShellOk } from "./shell-output.js";
import { parseStandbyBucketOutput } from "./standby-bucket-state.js";

export async function planStandbyBucketRules(ctx: PlanContext): Promise<void> {
  const { transport, serial, profile, shellOpts, steps, skippedNoop } = ctx;
  for (const rule of profile.standbyBuckets) {
    const getCmd = buildShellCommand(["am", "get-standby-bucket", rule.packageName]);
    const getRes = await transport.shell(serial, getCmd, shellOpts);
    assertReadShellOk(getRes, `Reading standby bucket for "${rule.packageName}"`);
    const currentBucket = parseStandbyBucketOutput(getRes.stdout, rule.packageName);

    if (currentBucket === rule.bucket) {
      skippedNoop.push({
        kind: "standby_bucket",
        target: rule.packageName,
        reason: "already_set",
        current: currentBucket,
        desired: rule.bucket,
      });
      continue;
    }

    const command = buildShellCommand([
      "am",
      "set-standby-bucket",
      rule.packageName,
      rule.bucket,
    ]);
    steps.push({
      change: {
        kind: "standby_bucket",
        target: rule.packageName,
        current: currentBucket,
        desired: rule.bucket,
        command,
      },
      historyEntry: {
        type: "standby_bucket",
        pkg: rule.packageName,
        previousBucket: currentBucket,
      },
      driftMessage: `Standby bucket for "${rule.packageName}" is "${currentBucket}" (expected "${rule.bucket}").`,
    });
  }
}

export async function planBatteryWhitelist(ctx: PlanContext): Promise<void> {
  const { transport, serial, profile, shellOpts, steps, skippedNoop } = ctx;
  if (profile.batteryWhitelist.length === 0) {
    return;
  }

  const args = ["dumpsys", "deviceidle", "whitelist"];
  const res = await transport.shell(serial, buildShellCommand(args), shellOpts);
  assertReadShellOk(res, "Reading Doze whitelist");
  const whitelisted = new Set<string>();
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const pkg = /^(?:system-excidle|system|user),([^,\s]+),\d+$/.exec(line.trim())?.[1];
    if (!pkg) {
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: "Unexpected output from dumpsys deviceidle whitelist.",
        retryable: false,
      });
    }
    whitelisted.add(pkg);
  }
  for (const pkg of profile.batteryWhitelist) {
    const kind = "battery_whitelist";
    if (whitelisted.has(pkg)) {
      skippedNoop.push({ kind, target: pkg, reason: "already_set", current: "true", desired: "true" });
      continue;
    }
    steps.push({
      change: {
        kind, target: pkg, current: "false", desired: "true",
        command: buildShellCommand([...args, `+${pkg}`]),
      },
      historyEntry: { type: kind, pkg, previousWhitelisted: false },
      driftMessage: `Package "${pkg}" is missing from the Doze whitelist.`,
    });
  }
}
