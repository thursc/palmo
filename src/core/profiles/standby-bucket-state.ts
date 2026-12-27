import type { StandbyBucket } from "../history/history.js";
import { PalmoError } from "../types.js";
import { ANDROID_EXCEPTION_TOKEN_RE, ANDROID_FAILURE_LINE_RE, firstLine } from "./shell-output.js";

const STANDBY_BUCKET_NUMERIC_MAP: ReadonlyMap<string, StandbyBucket> = new Map([
  ["5", "active"],
  ["10", "active"],
  ["20", "working_set"],
  ["30", "frequent"],
  ["40", "rare"],
  ["45", "restricted"],
  ["50", "never"],
]);

const STANDBY_BUCKET_NAME_MAP: ReadonlyMap<string, StandbyBucket> = new Map([
  ["active", "active"],
  ["standby_bucket_active", "active"],
  ["working_set", "working_set"],
  ["working-set", "working_set"],
  ["standby_bucket_working_set", "working_set"],
  ["frequent", "frequent"],
  ["standby_bucket_frequent", "frequent"],
  ["rare", "rare"],
  ["standby_bucket_rare", "rare"],
  ["restricted", "restricted"],
  ["standby_bucket_restricted", "restricted"],
  ["never", "never"],
  ["standby_bucket_never", "never"],
  ["exempted", "exempted"],
  ["standby_bucket_exempted", "exempted"],
]);

export function parseStandbyBucketOutput(
  stdout: string,
  packageName: string,
): StandbyBucket {
  const normalized = stdout.replaceAll("\r\n", "\n").trim();
  if (normalized.length === 0) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Empty output from "am get-standby-bucket ${packageName}".`,
      retryable: false,
    });
  }

  if (ANDROID_FAILURE_LINE_RE.test(normalized) || ANDROID_EXCEPTION_TOKEN_RE.test(normalized)) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading standby bucket for "${packageName}" failed: ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const lines = normalized
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length !== 1) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unexpected output from "am get-standby-bucket ${packageName}": ${firstLine(normalized)}`,
      retryable: false,
    });
  }

  const line = lines[0] ?? "";
  let token = line;
  const colonIdx = line.indexOf(":");
  if (colonIdx > 0) {
    const prefix = line.slice(0, colonIdx).trim();
    if (prefix !== packageName) {
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: `Standby bucket output referenced "${prefix}" instead of "${packageName}".`,
        retryable: false,
      });
    }
    token = line.slice(colonIdx + 1).trim();
  }

  const byNum = STANDBY_BUCKET_NUMERIC_MAP.get(token);
  if (byNum !== undefined) {
    return byNum;
  }

  const byName = STANDBY_BUCKET_NAME_MAP.get(token.toLowerCase());
  if (byName !== undefined) {
    return byName;
  }

  throw new PalmoError({
    code: "ADB_COMMAND_FAILED",
    message: `Unable to parse standby bucket for "${packageName}": ${firstLine(normalized)}`,
    retryable: false,
  });
}
