import { escapePosixArg } from "../../adb/escape.js";
import { type ShellExecResult } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import { hasDisallowedTypeChars, type UiAction } from "./types.js";

export const INPUT_FAILURE_RE =
  /^(?:Error|Exception|SecurityException|java\.lang\.[A-Za-z0-9_$.]+):/im;

export function encodeInputText(text: string): string {
  if (text.length === 0 || hasDisallowedTypeChars(text)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Input text must be non-empty and cannot contain NUL, CR, LF, or control characters.",
      retryable: false,
    });
  }
  if (text.includes("%s")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Input text cannot contain literal "%s" because Android input text interprets "%s" as a space.',
      retryable: false,
    });
  }
  return text.replaceAll(" ", "%s");
}

export function buildInputTextCommand(text: string): string {
  const encoded = encodeInputText(text);
  return `${escapePosixArg("input")} ${escapePosixArg("text")} ${escapePosixArg(encoded)}`;
}

function firstErrorLine(res: ShellExecResult): string {
  const combined = `${res.stderr}\n${res.stdout}`
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return combined ?? `exit code ${String(res.exitCode)}`;
}

export function assertInputCommandSucceeded(
  res: ShellExecResult,
  stepIndex: number,
  actionType: UiAction["type"],
  executedCount: number,
  redactOutput = false,
): void {
  if (
    (res.exitCode !== null && res.exitCode !== 0) ||
    res.truncated ||
    INPUT_FAILURE_RE.test(res.stderr) ||
    INPUT_FAILURE_RE.test(res.stdout)
  ) {
    const detail = redactOutput
      ? res.truncated
        ? `exit code ${String(res.exitCode)} (output truncated, input text redacted)`
        : `exit code ${String(res.exitCode)} (input text redacted)`
      : firstErrorLine(res);
    throw new PalmoError({
      code: "UI_ACTION_FAILED",
      message: `UI action step ${stepIndex + 1} (${actionType}) failed after ${executedCount} executed step(s): ${detail}`,
      retryable: false,
    });
  }
}
