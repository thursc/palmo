import type { ShellExecResult } from "../adb/transport.js";
import type { InternalPlannedStep } from "./plan-types.js";
import {
  ANDROID_EXCEPTION_TOKEN_RE,
  ANDROID_FAILURE_LINE_RE,
  escapeRegExp,
  firstLine,
} from "./shell-output.js";

const SIGNAL_OR_CRASH_LINE_RE = /^(?:Killed|Aborted|Segmentation fault|Terminated)\b/im;

export function getMutationFailureDetail(
  step: InternalPlannedStep,
  res: ShellExecResult,
): string | null {
  if (res.truncated) {
    return "command output exceeded the safe buffer limit.";
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    return firstLine(res.stderr) || firstLine(res.stdout) || `exit code ${res.exitCode}`;
  }

  const trimmedStderr = res.stderr.trim();
  if (trimmedStderr.length > 0) {
    return firstLine(trimmedStderr);
  }

  const trimmedStdout = res.stdout.trim();
  if (
    trimmedStdout.length > 0 &&
    (ANDROID_FAILURE_LINE_RE.test(trimmedStdout) ||
      ANDROID_EXCEPTION_TOKEN_RE.test(trimmedStdout))
  ) {
    return firstLine(trimmedStdout);
  }

  switch (step.change.kind) {
    case "package_uninstall_system": {
      if (trimmedStdout !== "Success") {
        return firstLine(res.stdout) || "pm uninstall did not confirm Success.";
      }
      return null;
    }
    case "package_disable": {
      const pkg = step.packageName ?? step.change.target;
      const expected = new RegExp(
        `^Package ${escapeRegExp(pkg)} new state:\\s*disabled(?:-user)?$`,
        "i",
      );
      if (!expected.test(trimmedStdout)) {
        return (
          firstLine(res.stdout) ||
          `pm disable-user did not confirm disabled state for "${pkg}".`
        );
      }
      return null;
    }
    case "battery_whitelist":
      if (trimmedStdout === `Added: ${step.change.target}`) return null;
      return firstLine(trimmedStdout) ||
        `deviceidle did not confirm adding "${step.change.target}" to the whitelist.`;
    case "setting_put":
    case "appop_set":
    case "standby_bucket": {
      if (trimmedStdout.length > 0) {
        return firstLine(trimmedStdout);
      }
      return null;
    }
  }
}

function hasNonErrorStdoutLine(stdout: string): boolean {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !ANDROID_FAILURE_LINE_RE.test(trimmed) && !ANDROID_EXCEPTION_TOKEN_RE.test(trimmed);
}

function hasPositiveMutationSignal(step: InternalPlannedStep, stdout: string): boolean {
  const target = escapeRegExp(step.change.target);
  switch (step.change.kind) {
    case "package_uninstall_system":
      return /^\s*Success\s*$/im.test(stdout);
    case "package_disable":
      return new RegExp(
        `^\\s*(?:Package\\s+${target}\\s+)?new state:\\s*disabled(?:-user)?\\b`,
        "im",
      ).test(stdout);
    case "battery_whitelist":
      return new RegExp(`^\\s*Added:\\s*${target}\\s*$`, "im").test(stdout);
    case "setting_put": {
      // `settings put` is silent on standard AOSP success, so empty stdout or a
      // recognized Android failure line does not prove mutation. Treat explicit
      // confirmation lines or unrecognized non-error stdout as ambiguous so undo
      // history is preserved on OEM wrappers or contradictory post-write exits.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|New value:\\s*${desired}\\s*$|Updated\\b|Inserted\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
    case "appop_set": {
      // `cmd appops set` is silent on standard AOSP success. Preserve undo history
      // when stdout contains an explicit mode confirmation or unrecognized non-error
      // output alongside a non-zero exit code.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|(?:New\\s+)?mode\\s*[:=]\\s*${desired}\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
    case "standby_bucket": {
      // `am set-standby-bucket` is silent on standard AOSP success. Preserve undo
      // history when stdout confirms the bucket or contains unrecognized non-error
      // output alongside a non-zero exit code.
      const desired = escapeRegExp(step.change.desired);
      return (
        new RegExp(
          `^\\s*(?:Success\\b|(?:Standby\\s+bucket\\s+set\\s+to|new\\s+standby\\s+bucket\\s*[:=])\\s*${desired}\\b)`,
          "im",
        ).test(stdout) || hasNonErrorStdoutLine(stdout)
      );
    }
  }
}

/** A non-zero exit proves nothing if the process was killed or stdout confirmed the change. */
export function isProvenNoEffectFailure(step: InternalPlannedStep, res: ShellExecResult): boolean {
  return (
    !res.truncated &&
    res.exitCode !== null &&
    res.exitCode > 0 &&
    res.exitCode < 128 &&
    !SIGNAL_OR_CRASH_LINE_RE.test(res.stdout) &&
    !SIGNAL_OR_CRASH_LINE_RE.test(res.stderr) &&
    !hasPositiveMutationSignal(step, res.stdout)
  );
}
