import { buildShellCommand, type SettingNamespace } from "../adb/escape.js";
import type { AdbTransport, ShellExecOptions } from "../adb/transport.js";
import { PalmoError } from "../types.js";
import { ANDROID_FAILURE_LINE_RE, assertReadShellOk, firstLine } from "./shell-output.js";

export const SETTING_NAMESPACES: readonly SettingNamespace[] = ["global", "secure", "system"];
const LIST_SETTING_KEY_RE = /^[A-Za-z0-9_.:/@#,][A-Za-z0-9_.:/@#,-]{0,511}$/;
const MAX_NULL_DISAMBIGUATION_LOOKUPS = 32;

/** One `settings list` snapshot plus the `settings get` values read against it. */
export interface SettingsListing {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly namespace: SettingNamespace;
  readonly listedSettings: ReadonlyMap<string, string>;
  readonly rawLines: readonly string[];
  readonly listLines: ReadonlySet<string>;
  readonly keyLineCounts: ReadonlyMap<string, number>;
  readonly cache: Map<string, string>;
  readonly shellOpts: ShellExecOptions | undefined;
}

export function parseSettingsListOutput(
  stdout: string,
  namespace: SettingNamespace,
): Map<string, string> {
  const result = new Map<string, string>();
  const normalized = stdout.replaceAll("\r\n", "\n");
  if (normalized.trim().length === 0) {
    return result;
  }

  const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  const lines = body.split("\n");
  let currentKey: string | null = null;

  for (const line of lines) {
    const eqIndex = line.indexOf("=");
    const candidateKey = eqIndex > 0 ? line.slice(0, eqIndex) : null;

    if (candidateKey !== null && LIST_SETTING_KEY_RE.test(candidateKey)) {
      const value = line.slice(eqIndex + 1);
      result.set(candidateKey, value);
      currentKey = candidateKey;
      continue;
    }

    if (currentKey !== null) {
      const prev = result.get(currentKey) ?? "";
      result.set(currentKey, `${prev}\n${line}`);
      continue;
    }

    if (line.trim().length === 0) {
      continue;
    }

    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Unexpected output from "settings list ${namespace}": ${firstLine(line)}`,
      retryable: false,
    });
  }

  return result;
}

export function parseSettingGetOutput(stdout: string): string {
  const normalized = stdout.replaceAll("\r\n", "\n");
  return normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
}

export async function listSettings(
  transport: AdbTransport,
  serial: string,
  namespace: SettingNamespace,
  shellOpts: ShellExecOptions | undefined,
): Promise<SettingsListing> {
  const listCmd = buildShellCommand(["settings", "list", namespace]);
  const listRes = await transport.shell(serial, listCmd, shellOpts);
  assertReadShellOk(listRes, `Listing Android ${namespace} settings`);
  const listedSettings = parseSettingsListOutput(listRes.stdout, namespace);
  const normalizedListBody = listRes.stdout.replaceAll("\r\n", "\n");
  const rawLines =
    normalizedListBody.trim().length === 0
      ? []
      : (normalizedListBody.endsWith("\n")
          ? normalizedListBody.slice(0, -1)
          : normalizedListBody
        ).split("\n");
  const listLines = new Set(rawLines);
  const keyLineCounts = new Map<string, number>();
  for (const line of rawLines) {
    const eqIndex = line.indexOf("=");
    if (eqIndex > 0) {
      const candidateKey = line.slice(0, eqIndex);
      if (LIST_SETTING_KEY_RE.test(candidateKey)) {
        keyLineCounts.set(candidateKey, (keyLineCounts.get(candidateKey) ?? 0) + 1);
      }
    }
  }
  return {
    transport,
    serial,
    namespace,
    listedSettings,
    rawLines,
    listLines,
    keyLineCounts,
    cache: new Map<string, string>(),
    shellOpts,
  };
}

async function readSettingRawCached(
  listing: SettingsListing,
  key: string,
): Promise<string> {
  const { transport, serial, namespace, listLines, cache, shellOpts } = listing;
  const cached = cache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const getCmd = buildShellCommand(["settings", "get", namespace, key]);
  const getRes = await transport.shell(serial, getCmd, shellOpts);
  assertReadShellOk(getRes, `Reading Android ${namespace} setting "${key}"`);
  const rawValue = parseSettingGetOutput(getRes.stdout);

  if (
    getRes.exitCode === null &&
    rawValue.length > 0 &&
    ANDROID_FAILURE_LINE_RE.test(rawValue) &&
    !listLines.has(`${key}=${firstLine(rawValue)}`)
  ) {
    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Reading Android ${namespace} setting "${key}" failed: ${firstLine(rawValue)}`,
      retryable: false,
    });
  }

  cache.set(key, rawValue);
  return rawValue;
}

async function resolveNullSettingExistence(
  listing: SettingsListing,
  key: string,
): Promise<boolean> {
  const { namespace, rawLines, keyLineCounts, cache } = listing;
  const needle = `${key}=null`;
  const nullLineIndices: number[] = [];
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    if (rawLines[idx] === needle) {
      nullLineIndices.push(idx);
    }
  }
  if (nullLineIndices.length === 0) {
    return false;
  }

  let lookups = 0;
  const originMemo = new Map<number, "real" | "swallowed">();

  const classifyLineOrigin = async (targetIdx: number): Promise<"real" | "swallowed"> => {
    const memoized = originMemo.get(targetIdx);
    if (memoized !== undefined) {
      return memoized;
    }

    if (targetIdx === 0) {
      originMemo.set(0, "real");
      return "real";
    }

    let lastUncoveredLine = -1;

    for (let j = targetIdx - 1; j >= 0; j -= 1) {
      const line = rawLines[j] ?? "";
      const eqIndex = line.indexOf("=");
      const candidateKey = eqIndex > 0 ? line.slice(0, eqIndex) : null;

      if (candidateKey === null || !LIST_SETTING_KEY_RE.test(candidateKey)) {
        lastUncoveredLine = Math.max(lastUncoveredLine, j);
        continue;
      }

      const rest = line.slice(eqIndex + 1);
      if (!cache.has(candidateKey)) {
        lookups += 1;
        if (lookups > MAX_NULL_DISAMBIGUATION_LOOKUPS) {
          throw new PalmoError({
            code: "ADB_COMMAND_FAILED",
            message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset (exceeded multiline disambiguation limit).`,
            retryable: false,
          });
        }
      }

      const candidateVal = await readSettingRawCached(listing, candidateKey);
      const valLines = candidateVal.split("\n");
      const matchesAtJ =
        valLines[0] === rest &&
        j + valLines.length <= rawLines.length &&
        valLines.every((vLine, offset) =>
          offset === 0 ? true : rawLines[j + offset] === vLine,
        );

      if (!matchesAtJ) {
        lastUncoveredLine = Math.max(lastUncoveredLine, j);
        continue;
      }

      if (candidateVal === "null") {
        // Could be a genuine single-line "x=null" or swallowed by an earlier multiline value.
        continue;
      }

      // Prove candidateKey at line j is a genuine top-level entry before trusting its span.
      const isUniqueKeyLine = (keyLineCounts.get(candidateKey) ?? 0) === 1;
      if (!isUniqueKeyLine && j > 0) {
        const candidateOrigin = await classifyLineOrigin(j);
        if (candidateOrigin === "swallowed") {
          lastUncoveredLine = Math.max(lastUncoveredLine, j);
          continue;
        }
      }

      if (j + valLines.length > targetIdx) {
        originMemo.set(targetIdx, "swallowed");
        return "swallowed";
      }

      if (j + valLines.length > lastUncoveredLine) {
        originMemo.set(targetIdx, "real");
        return "real";
      }

      // A proven real entry ended before an unexplained line; fail closed.
      throw new PalmoError({
        code: "ADB_COMMAND_FAILED",
        message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset.`,
        retryable: false,
      });
    }

    if (lastUncoveredLine === -1) {
      originMemo.set(targetIdx, "real");
      return "real";
    }

    throw new PalmoError({
      code: "ADB_COMMAND_FAILED",
      message: `Cannot reliably determine whether Android ${namespace} setting "${key}" exists with literal value "null" or is unset.`,
      retryable: false,
    });
  };

  for (const idx of nullLineIndices) {
    if ((await classifyLineOrigin(idx)) === "real") {
      return true;
    }
  }

  return false;
}

/** Returns the exact current value, or `null` when the setting is unset. */
export async function readCurrentSetting(
  listing: SettingsListing,
  key: string,
): Promise<string | null> {
  if (!listing.listedSettings.has(key)) {
    return null;
  }
  const rawValue = await readSettingRawCached(listing, key);
  if (rawValue === "null" && !(await resolveNullSettingExistence(listing, key))) {
    return null;
  }
  return rawValue;
}
