import type { GuardMode } from "../../core/guard/guard.js";
import type { UiGuardOptions } from "../../core/ui/snapshot.js";
import { omitUndefined } from "../helpers.js";

export function buildUiGuardOptions(
  args: {
    readonly guardMode: GuardMode;
    readonly lockUiByDefault?: boolean | undefined;
    readonly allowUi?: boolean | undefined;
  },
  env?: NodeJS.ProcessEnv,
): UiGuardOptions {
  return omitUndefined({
    mode: args.guardMode,
    lockUiByDefault: args.lockUiByDefault,
    allowUi: args.allowUi,
    env,
  });
}
