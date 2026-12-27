import { randomBytes } from "node:crypto";

import type { AdbTransport, ShellExecResult } from "../adb/transport.js";
import { parseActivitiesDump } from "./activities-dump.js";
import type { ParsedActivitiesDump, ParsedWindowsDump } from "./types.js";
import { parseWindowsDump } from "./windows-dump.js";

interface CaptureFailure {
  readonly ok: false;
  readonly message: string;
}

interface FramedSections {
  readonly ok: true;
  readonly activities: string;
  readonly windows: string;
}

export interface CapturedUiState {
  readonly ok: true;
  readonly parsedActivities: ParsedActivitiesDump;
  readonly parsedWindows: ParsedWindowsDump;
}

interface MarkerCode {
  readonly found: boolean;
  readonly code: string | null;
}

function failed(message: string): CaptureFailure {
  return { ok: false, message };
}

function extractMarkerCode(stdout: string, marker: string): MarkerCode {
  const needle = "\n" + marker + "=";
  const start = stdout.indexOf(needle);
  if (start < 0) {
    return { found: false, code: null };
  }
  const valStart = start + needle.length;
  const end = stdout.indexOf("__\n", valStart);
  if (end < 0) {
    return { found: true, code: null };
  }
  return { found: true, code: stdout.slice(valStart, end) };
}

function hasNonZeroCode(info: MarkerCode): info is { found: true; code: string } {
  return info.found && info.code !== null && /^\d+$/.test(info.code) && info.code !== "0";
}

function splitFramedSections(
  result: ShellExecResult,
  act: string,
  win: string,
): FramedSections | CaptureFailure {
  // Require unique marker prefixes even inside window titles, and only accept exact zero statuses.
  const stdout = result.stdout.replaceAll("\r\n", "\n");
  const actFirst = stdout.indexOf(act);
  const actLast = stdout.lastIndexOf(act);
  const winFirst = stdout.indexOf(win);
  const winLast = stdout.lastIndexOf(win);
  const actEnd = "\n" + act + "=0__\n";
  const winEnd = "\n" + win + "=0__\n";
  const a = stdout.indexOf(actEnd);
  const w = stdout.indexOf(winEnd);
  const actInfo = extractMarkerCode(stdout, act);
  const winInfo = extractMarkerCode(stdout, win);

  if (actFirst >= 0 && actFirst !== actLast) {
    return failed(
      "Invalid dumpsys activity activities response: duplicate framing marker (fail-closed).",
    );
  }
  if (winFirst >= 0 && winFirst !== winLast) {
    return failed(
      "Invalid dumpsys window windows response: duplicate framing marker (fail-closed).",
    );
  }
  if (result.truncated) {
    if (a < 0 && hasNonZeroCode(actInfo)) {
      return failed(
        `Failed to read complete activity state from dumpsys activity activities (exit code ${actInfo.code}; output truncated, fail-closed).`,
      );
    }
    if (a >= 0 && w < 0 && hasNonZeroCode(winInfo)) {
      return failed(
        `Failed to read complete window state from dumpsys window windows (exit code ${winInfo.code}; output truncated, fail-closed).`,
      );
    }
    const subcommand =
      a < 0
        ? "dumpsys activity activities"
        : w < 0
          ? "dumpsys window windows"
          : "dumpsys activity activities / dumpsys window windows";
    return failed(
      `Failed to read complete state from ${subcommand}: output truncated (fail-closed).`,
    );
  }
  if (a < 0) {
    const detail = hasNonZeroCode(actInfo)
      ? `exit code ${actInfo.code}`
      : "missing or invalid framing marker";
    return failed(
      `Failed to read complete activity state from dumpsys activity activities (${detail}, fail-closed).`,
    );
  }
  if (w < 0) {
    const detail = hasNonZeroCode(winInfo)
      ? `exit code ${winInfo.code}`
      : "missing or invalid framing marker";
    return failed(
      `Failed to read complete window state from dumpsys window windows (${detail}, fail-closed).`,
    );
  }
  if (w < a + actEnd.length) {
    return failed(
      "Invalid dumpsys activity activities / dumpsys window windows response: out-of-order framing markers (fail-closed).",
    );
  }
  if (stdout.slice(w + winEnd.length).trim() !== "") {
    return failed(
      "Invalid dumpsys window windows response: unexpected trailing output after framing marker (fail-closed).",
    );
  }
  if (result.exitCode !== null && result.exitCode !== 0) {
    return failed(
      `Failed to execute dumpsys activity activities / dumpsys window windows (exit code ${result.exitCode}, fail-closed).`,
    );
  }

  return {
    ok: true,
    activities: stdout.slice(0, a),
    windows: stdout.slice(a + actEnd.length, w),
  };
}

export async function captureUiState(
  transport: AdbTransport,
  serial: string,
  timeoutMs: number | undefined,
): Promise<CapturedUiState | CaptureFailure> {
  const nonce = randomBytes(8).toString("hex");
  const act = "__PALMO_ACT_RC_" + nonce;
  const win = "__PALMO_WIN_RC_" + nonce;
  const command = [
    "dumpsys activity activities",
    "printf '\\n" + act + "=%d__\\n' \"$?\"",
    "dumpsys window windows",
    "printf '\\n" + win + "=%d__\\n' \"$?\"",
  ].join("; ");
  let result: ShellExecResult;
  try {
    result = await transport.shell(serial, command, {
      // Allow XML cleanup to overlap without sharing an in-flight shell frame.
      allowConcurrent: true,
      preferPersistent: true,
      maxOutputBytes: 8 * 1024 * 1024,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("Failed to inspect active UI state (fail-closed): " + detail);
  }

  const sections = splitFramedSections(result, act, win);
  if (!sections.ok) {
    return sections;
  }
  const parsedActivities = parseActivitiesDump(sections.activities);
  const parsedWindows = parseWindowsDump(sections.windows);

  if (!parsedActivities.recognized || !parsedWindows.recognized) {
    const missing =
      !parsedActivities.recognized && !parsedWindows.recognized
        ? "dumpsys activity activities and dumpsys window windows"
        : !parsedActivities.recognized
          ? "dumpsys activity activities"
          : "dumpsys window windows";
    return failed(`Could not parse ${missing} output in strict mode (fail-closed).`);
  }

  return { ok: true, parsedActivities, parsedWindows };
}
