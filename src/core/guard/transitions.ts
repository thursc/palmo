import type { UiVisibleWindowContext, UiWindowContext } from "./types.js";
import { visibleWindowDetailKey } from "./window-context.js";
import { expandComponentClassName } from "./window-identity.js";

function stringArraysEqual(a: readonly (string | null)[], b: readonly (string | null)[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function visibleWindowDetailsEqual(
  a: readonly UiVisibleWindowContext[],
  b: readonly UiVisibleWindowContext[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (
      left === undefined ||
      right === undefined ||
      left.identity !== right.identity ||
      left.packageName !== right.packageName ||
      left.explicitPackageName !== right.explicitPackageName ||
      left.isSystemBar !== right.isSystemBar
    ) {
      return false;
    }
  }
  return true;
}

export function areUiWindowContextsEquivalent(
  base: UiWindowContext,
  current: UiWindowContext,
): boolean {
  if (
    base.hasConflictingRotations ||
    current.hasConflictingRotations ||
    base.hasUnresolvedCurrentFocus ||
    current.hasUnresolvedCurrentFocus ||
    base.hasUnresolvedFocusedApp ||
    current.hasUnresolvedFocusedApp
  ) {
    return false;
  }
  return (
    stringArraysEqual(base.activityComponents, current.activityComponents) &&
    stringArraysEqual(base.focusedAppComponents, current.focusedAppComponents) &&
    stringArraysEqual(base.currentFocusWindows, current.currentFocusWindows) &&
    stringArraysEqual(base.visibleWindows, current.visibleWindows) &&
    stringArraysEqual(base.resumedPackages, current.resumedPackages) &&
    stringArraysEqual(base.currentFocusPackages, current.currentFocusPackages) &&
    visibleWindowDetailsEqual(base.visibleWindowDetails, current.visibleWindowDetails) &&
    stringArraysEqual(base.displayRotations, current.displayRotations)
  );
}

export function isGuardedCrossPackageTransitionAllowed(
  base: UiWindowContext,
  current: UiWindowContext,
  expectedPackage?: string,
): boolean {
  const newPkg = current.resumedPackages[0];
  if (
    !newPkg ||
    base.resumedPackages[0] === newPkg ||
    (expectedPackage !== undefined && newPkg !== expectedPackage) ||
    !stringArraysEqual(base.displayRotations, current.displayRotations) ||
    !isSamePackageUiTransitionAllowed(base, base) ||
    !isSamePackageUiTransitionAllowed(current, current)
  ) {
    return false;
  }
  const baseVisibleSet = new Set(base.visibleWindowDetails.map(visibleWindowDetailKey));
  return current.visibleWindowDetails.every(
    (win) =>
      win.isSystemBar ||
      win.explicitPackageName === newPkg ||
      baseVisibleSet.has(visibleWindowDetailKey(win)),
  );
}

export function isSamePackageUiTransitionAllowed(
  base: UiWindowContext,
  current: UiWindowContext,
): boolean {
  if (
    base.hasConflictingRotations ||
    current.hasConflictingRotations ||
    base.hasUnresolvedCurrentFocus ||
    current.hasUnresolvedCurrentFocus ||
    base.hasUnresolvedFocusedApp ||
    current.hasUnresolvedFocusedApp ||
    !stringArraysEqual(base.displayRotations, current.displayRotations)
  ) {
    return false;
  }

  if (base.resumedPackages.length !== 1 || current.resumedPackages.length !== 1) {
    return false;
  }
  const allowedPkg = base.resumedPackages[0];
  if (allowedPkg === undefined || current.resumedPackages[0] !== allowedPkg) {
    return false;
  }

  if (base.focusedAppComponents.length === 0 || current.focusedAppComponents.length === 0) {
    return false;
  }
  for (const comp of [...base.focusedAppComponents, ...current.focusedAppComponents]) {
    const expanded = expandComponentClassName(comp);
    if (expanded === null || expanded.packageName !== allowedPkg) {
      return false;
    }
  }

  if (
    base.currentFocusWindows.length === 0 ||
    current.currentFocusWindows.length === 0 ||
    base.currentFocusPackages.length !== base.currentFocusWindows.length ||
    current.currentFocusPackages.length !== current.currentFocusWindows.length
  ) {
    return false;
  }
  for (const focusPkg of base.currentFocusPackages) {
    if (focusPkg !== allowedPkg) {
      return false;
    }
  }
  for (const focusPkg of current.currentFocusPackages) {
    if (focusPkg !== allowedPkg) {
      return false;
    }
  }

  const baseActivitySet = new Set(base.activityComponents);
  for (const comp of current.activityComponents) {
    if (baseActivitySet.has(comp)) {
      continue;
    }
    const expanded = expandComponentClassName(comp);
    if (expanded === null || expanded.packageName !== allowedPkg) {
      return false;
    }
  }

  const baseVisibleSet = new Set(base.visibleWindowDetails.map(visibleWindowDetailKey));
  for (const win of current.visibleWindowDetails) {
    if (baseVisibleSet.has(visibleWindowDetailKey(win))) {
      continue;
    }
    if (win.explicitPackageName === allowedPkg || win.isSystemBar) {
      continue;
    }
    return false;
  }

  return true;
}
