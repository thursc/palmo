import type {
  ParsedActivitiesDump,
  ParsedWindowsDump,
  UiVisibleWindowContext,
  UiWindowContext,
} from "./types.js";
import {
  formatWindowIdentity,
  normalizeComponentKey,
  resolveCurrentFocusPackages,
} from "./window-identity.js";

export function visibleWindowDetailKey(win: UiVisibleWindowContext): string {
  return `${win.identity}\0${win.packageName ?? ""}\0${win.explicitPackageName ?? ""}\0${win.isSystemBar ? "1" : "0"}`;
}

export function buildUiWindowContext(
  activities: ParsedActivitiesDump,
  windows: ParsedWindowsDump,
): UiWindowContext {
  const activityComponents = [
    ...new Set(activities.visibleComponents.map(normalizeComponentKey)),
  ].sort();
  const focusedAppComponents = [
    ...new Set([
      ...activities.focusedAppComponents.map(normalizeComponentKey),
      ...windows.focusedAppComponents.map(normalizeComponentKey),
    ]),
  ].sort();
  const currentFocusWindows = [
    ...new Set([...activities.currentFocusWindows, ...windows.currentFocusWindows]),
  ].sort();
  const currentFocusPackages = resolveCurrentFocusPackages(currentFocusWindows, windows.windows);
  const resumedPackages = [...new Set(activities.resumedPackages)].sort();
  const displayRotations = [...activities.displayRotations, ...windows.displayRotations];
  const distinctRotationValues = new Set<number>([
    ...activities.rotationValues,
    ...windows.rotationValues,
  ]);
  const hasConflictingRotations = distinctRotationValues.size > 1;
  const hasUnresolvedCurrentFocus =
    activities.hasUnresolvedCurrentFocus || windows.hasUnresolvedCurrentFocus;
  const hasUnresolvedFocusedApp =
    activities.hasUnresolvedFocusedApp || windows.hasUnresolvedFocusedApp;

  const visibleWindowMap = new Map<string, UiVisibleWindowContext>();
  for (const win of windows.windows) {
    if (!win.visible || win.isInputMethod) {
      continue;
    }
    const detail: UiVisibleWindowContext = {
      identity: formatWindowIdentity(win.windowToken, win.title),
      packageName: win.packageName,
      explicitPackageName: win.explicitPackageName,
      isSystemBar: win.isSystemBar,
    };
    const dedupKey = visibleWindowDetailKey(detail);
    if (!visibleWindowMap.has(dedupKey)) {
      visibleWindowMap.set(dedupKey, detail);
    }
  }
  const visibleWindowDetails = [...visibleWindowMap.values()].sort((a, b) => {
    const idCmp = a.identity.localeCompare(b.identity);
    if (idCmp !== 0) {
      return idCmp;
    }
    const pkgCmp = (a.packageName ?? "").localeCompare(b.packageName ?? "");
    if (pkgCmp !== 0) {
      return pkgCmp;
    }
    const expPkgCmp = (a.explicitPackageName ?? "").localeCompare(b.explicitPackageName ?? "");
    if (expPkgCmp !== 0) {
      return expPkgCmp;
    }
    return Number(a.isSystemBar) - Number(b.isSystemBar);
  });
  const visibleWindows = [
    ...new Set(visibleWindowDetails.map((win) => win.identity)),
  ].sort();

  return {
    activityComponents,
    focusedAppComponents,
    currentFocusWindows,
    visibleWindows,
    resumedPackages,
    currentFocusPackages,
    visibleWindowDetails,
    displayRotations,
    hasConflictingRotations,
    hasUnresolvedCurrentFocus,
    hasUnresolvedFocusedApp,
  };
}
