export type {
  GuardMode,
  OemProtectedPolicy,
  ParsedActivitiesDump,
  ParsedWindowEntry,
  ParsedWindowsDump,
  ProtectedPackageOptions,
  SensitiveAppsPolicy,
  SensitivePackageOptions,
  UiAccessOptions,
  UiAccessResult,
  UiGuardBlockReason,
  UiVisibleWindowContext,
  UiWindowContext,
} from "./types.js";
export { isForceStrictEnabled, isForceStrictEnforced } from "./force-strict.js";
export {
  assertMutablePackage,
  isProtectedPackage,
  isSensitivePackage,
  loadOemProtectedPolicy,
  loadSensitiveAppsPolicy,
  matchesPackagePattern,
} from "./policies.js";
export { parseActivitiesDump } from "./activities-dump.js";
export { parseWindowsDump } from "./windows-dump.js";
export { buildUiWindowContext } from "./window-context.js";
export {
  areUiWindowContextsEquivalent,
  isGuardedCrossPackageTransitionAllowed,
  isSamePackageUiTransitionAllowed,
} from "./transitions.js";
export { assertUiAllowed, checkUiAccess } from "./access.js";
export { assertPrivacySafeCommand } from "./command-privacy.js";
