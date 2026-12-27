import { buildShellCommand } from "../adb/escape.js";
import type { HistoryEntry } from "../history/history.js";
import type { PlanContext } from "./plan-types.js";
import { listSettings, readCurrentSetting, SETTING_NAMESPACES } from "./settings-state.js";

export async function planSettingRules(ctx: PlanContext): Promise<void> {
  const { transport, serial, profile, shellOpts, steps, skippedNoop } = ctx;
  for (const namespace of SETTING_NAMESPACES) {
    const entries = Object.entries(profile.settings[namespace]);
    if (entries.length === 0) {
      continue;
    }

    const listing = await listSettings(transport, serial, namespace, shellOpts);

    for (const [key, desiredValue] of entries) {
      const target = `${namespace}:${key}`;
      const currentValue = await readCurrentSetting(listing, key);
      const existed = currentValue !== null;

      if (existed && currentValue === desiredValue) {
        skippedNoop.push({
          kind: "setting_put",
          target,
          reason: "already_set",
          current: currentValue,
          desired: desiredValue,
        });
        continue;
      }

      const command = buildShellCommand(["settings", "put", namespace, key, desiredValue]);
      const historyEntry: HistoryEntry = existed
        ? {
            type: "setting_put",
            namespace,
            key,
            existed: true,
            previousValue: currentValue,
          }
        : {
            type: "setting_put",
            namespace,
            key,
            existed: false,
            previousValue: null,
          };

      steps.push({
        change: {
          kind: "setting_put",
          target,
          current: currentValue,
          desired: desiredValue,
          command,
        },
        historyEntry,
        driftMessage: existed
          ? `Setting ${target} is "${currentValue}" (expected "${desiredValue}").`
          : `Setting ${target} is unset (expected "${desiredValue}").`,
      });
    }
  }
}
