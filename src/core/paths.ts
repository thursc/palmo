import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { PalmoError } from "./types.js";

export const SCRCPY_SERVER_VERSION = "3.3.4";
export const SCRCPY_SERVER_FILENAME = `scrcpy-server-v${SCRCPY_SERVER_VERSION}`;
export const UI_DAEMON_FILENAME = "palmo-ui-daemon.dex";
export const UI_DAEMON_SHA256_FILENAME = `${UI_DAEMON_FILENAME}.sha256`;

export interface ResolveDataDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
}

const DEFAULT_POLICIES_DIR = fileURLToPath(new URL("../../policies", import.meta.url));

function readNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolvePalmoDataDir(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveDataDirOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const override = readNonEmptyEnv(env, "PALMO_DATA_DIR");
  if (override !== undefined) {
    if (override.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_PATH",
        message: "PALMO_DATA_DIR cannot contain NUL bytes.",
        retryable: false,
      });
    }
    return pathApi.resolve(override);
  }

  if (platform === "win32") {
    const localAppData = readNonEmptyEnv(env, "LOCALAPPDATA");
    if (localAppData !== undefined) {
      if (localAppData.includes("\0")) {
        throw new PalmoError({
          code: "INVALID_PATH",
          message: "LOCALAPPDATA cannot contain NUL bytes.",
          retryable: false,
        });
      }
      return path.win32.join(localAppData, "palmo");
    }

    const userHome = options.homeDir ?? readNonEmptyEnv(env, "USERPROFILE") ?? homedir();
    if (userHome.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_PATH",
        message: "USERPROFILE/homeDir cannot contain NUL bytes.",
        retryable: false,
      });
    }
    return path.win32.join(userHome, "AppData", "Local", "palmo");
  }

  const posixHome = options.homeDir ?? readNonEmptyEnv(env, "HOME") ?? homedir();
  if (posixHome.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_PATH",
      message: "HOME cannot contain NUL bytes.",
      retryable: false,
    });
  }
  return path.posix.join(posixHome, ".local", "share", "palmo");
}

export function resolveScrcpyServerCachePath(
  dataDirOrEnv?: string | NodeJS.ProcessEnv,
  options: ResolveDataDirOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (typeof dataDirOrEnv === "string") {
    const trimmed = dataDirOrEnv.trim();
    if (trimmed.length === 0 || dataDirOrEnv.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_PATH",
        message: "Data directory path must be a non-empty path without NUL bytes.",
        retryable: false,
      });
    }
    return pathApi.join(pathApi.resolve(trimmed), "bin", SCRCPY_SERVER_FILENAME);
  }

  const resolvedDataDir = resolvePalmoDataDir(dataDirOrEnv, options);
  return pathApi.join(resolvedDataDir, "bin", SCRCPY_SERVER_FILENAME);
}

export function resolveUiDaemonCachePath(
  dataDirOrEnv?: string | NodeJS.ProcessEnv,
  options: ResolveDataDirOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  if (typeof dataDirOrEnv === "string") {
    const trimmed = dataDirOrEnv.trim();
    if (trimmed.length === 0 || dataDirOrEnv.includes("\0")) {
      throw new PalmoError({
        code: "INVALID_PATH",
        message: "Data directory path must be a non-empty path without NUL bytes.",
        retryable: false,
      });
    }
    return pathApi.join(pathApi.resolve(trimmed), "bin", UI_DAEMON_FILENAME);
  }

  const resolvedDataDir = resolvePalmoDataDir(dataDirOrEnv, options);
  return pathApi.join(resolvedDataDir, "bin", UI_DAEMON_FILENAME);
}

export function getDefaultPolicyPath(filename: string): string {
  if (
    filename.length === 0 ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    filename.includes("\0")
  ) {
    throw new PalmoError({
      code: "INVALID_PATH",
      message: `Invalid policy filename: "${filename}".`,
      retryable: false,
    });
  }
  return path.join(DEFAULT_POLICIES_DIR, filename);
}
