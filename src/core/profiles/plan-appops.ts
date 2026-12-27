import { buildShellCommand } from "../adb/escape.js";
import {
  isRunAnyInBackgroundOp,
  normalizeAppopCommandName,
  resolveSafeAppopSetMode,
} from "../history/history.js";
import { PalmoError } from "../types.js";
import { parseDetailedAppopStateOutput } from "./appop-state.js";
import type { PlanContext } from "./plan-types.js";
import { assertReadShellOk } from "./shell-output.js";

export async function planAppopRules(ctx: PlanContext): Promise<void> {
  const { transport, serial, profile, options, shellOpts, steps, skippedNoop } = ctx;
  for (const rule of profile.appops) {
    const commandOp = normalizeAppopCommandName(rule.op);
    const getCmd = buildShellCommand(["cmd", "appops", "get", rule.packageName, commandOp]);
    const getRes = await transport.shell(serial, getCmd, shellOpts);
    assertReadShellOk(getRes, `Reading appop "${commandOp}" for "${rule.packageName}"`);
    const appopState = parseDetailedAppopStateOutput(getRes.stdout, commandOp, rule.packageName);
    const target = `${rule.packageName}:${rule.op}`;

    const isRunAnyBg = isRunAnyInBackgroundOp(rule.op);
    const desiredMode = resolveSafeAppopSetMode(rule.op, rule.mode);

    // Setting mode "default" clears the package-level override for normal appops;
    // for RUN_ANY_IN_BACKGROUND, "default" maps to "allow" (MODE_ALLOWED) because
    // AOSP AppStateTrackerImpl treats MODE_DEFAULT (3) != MODE_ALLOWED (0) as restricted.
    const alreadyCompliant =
      desiredMode === "default"
        ? appopState.packageMode === "default"
        : appopState.effectiveMode === desiredMode;
    const reportedCurrent =
      desiredMode === "default" ? appopState.packageMode : appopState.effectiveMode;

    if (alreadyCompliant) {
      skippedNoop.push({
        kind: "appop_set",
        target,
        reason: "already_set",
        current: reportedCurrent,
        desired: desiredMode,
      });
      continue;
    }

    const command = buildShellCommand([
      "cmd",
      "appops",
      "set",
      rule.packageName,
      commandOp,
      desiredMode,
    ]);

    const uidBlocksPackageSet =
      isRunAnyBg &&
      appopState.uidMode !== null &&
      appopState.uidMode !== "allow" &&
      !(appopState.uidMode === "default" && desiredMode !== "allow") &&
      appopState.uidMode !== desiredMode;

    if (uidBlocksPackageSet) {
      const uidBlockedMessage = `AppOp ${target} has UID-level mode "${appopState.uidMode}" (expected "${desiredMode}"); package-level "cmd appops set" cannot override a UID-level ${commandOp} restriction.`;
      if (options.enforcePolicy) {
        throw new PalmoError({
          code: "PROFILE_STEP_FAILED",
          message: uidBlockedMessage,
          retryable: false,
        });
      }
      steps.push({
        change: {
          kind: "appop_set",
          target,
          current: reportedCurrent,
          desired: desiredMode,
          command,
        },
        historyEntry: null,
        driftMessage: uidBlockedMessage,
      });
      continue;
    }

    const previousMode = resolveSafeAppopSetMode(rule.op, appopState.packageMode);
    steps.push({
      change: {
        kind: "appop_set",
        target,
        current: reportedCurrent,
        desired: desiredMode,
        command,
      },
      historyEntry: {
        type: "appop_set",
        pkg: rule.packageName,
        op: commandOp,
        previousMode,
      },
      driftMessage: `AppOp ${target} is "${reportedCurrent}" (expected "${desiredMode}").`,
    });
  }
}
