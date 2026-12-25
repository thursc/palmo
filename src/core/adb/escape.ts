import { PalmoError } from "../types.js";

export type SettingNamespace = "system" | "secure" | "global";

const VALID_NAMESPACES: ReadonlySet<string> = new Set<SettingNamespace>([
  "system",
  "secure",
  "global",
]);

export const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
export const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const WHITESPACE_RE = /\s/;
const USSD_CODE_RE = /^[*#][0-9*#]+#$/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\/[^/?#\\]/i;
const MAX_PACKAGE_NAME_LENGTH = 255;
const MAX_URL_LENGTH = 4096;
const MAX_STORAGE_PATH_LENGTH = 1024;
const STORAGE_TRASH_BATCH_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export const STORAGE_ROOT = "/sdcard";
export const STORAGE_EMULATED_ROOT = "/storage/emulated/0";
export const STORAGE_TRASH_ROOT = "/sdcard/.palmo-trash";
export const STORAGE_MOVE_CONFIRMED_TOKEN = "PALMO_MOVED";
export const STORAGE_MOVE_ERR_SYMLINK = "PALMO_ERR_SYMLINK";
export const STORAGE_MOVE_ERR_MISSING_SRC = "PALMO_ERR_MISSING_SRC";
export const STORAGE_MOVE_ERR_EXISTS_DST = "PALMO_ERR_EXISTS_DST";

export interface StoragePathValidationOptions {
  readonly forMutation?: boolean;
}

export type StorageProbeKind = "dir" | "file" | "symlink" | "other" | "missing";

export type AtomicStorageMoveOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "symlink" | "missing_src" | "exists_dst" | "failed";
      readonly detail: string;
    };

export interface ValidatedStorageTrashItemPath {
  readonly trashPath: string;
  readonly batchId: string;
  readonly batchDir: string;
}

function hasControlOrLineSeparator(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

export function validatePackageName(packageName: string): string {
  if (
    packageName.length === 0 ||
    packageName.length > MAX_PACKAGE_NAME_LENGTH ||
    !PACKAGE_NAME_RE.test(packageName)
  ) {
    throw new PalmoError({
      code: "INVALID_PACKAGE_NAME",
      message: `Invalid Android package name: "${packageName}".`,
      retryable: false,
    });
  }
  return packageName;
}

export function validateSettingNamespace(namespace: string): SettingNamespace {
  if (!VALID_NAMESPACES.has(namespace)) {
    throw new PalmoError({
      code: "INVALID_SETTING_NAMESPACE",
      message: `Invalid Android setting namespace: "${namespace}". Expected "system", "secure", or "global".`,
      retryable: false,
    });
  }
  return namespace as SettingNamespace;
}

export function validateSettingKey(key: string): string {
  if (!SETTING_KEY_RE.test(key)) {
    throw new PalmoError({
      code: "INVALID_SETTING_KEY",
      message: `Invalid Android setting key: "${key}".`,
      retryable: false,
    });
  }
  return key;
}

export function validateSafeHttpUrl(rawUrl: string): string {
  if (rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: "URL must be a non-empty http:// or https:// address within 4096 characters.",
      retryable: false,
    });
  }

  if (hasControlOrLineSeparator(rawUrl) || WHITESPACE_RE.test(rawUrl)) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: "URL contains disallowed control or whitespace characters.",
      retryable: false,
    });
  }

  if (USSD_CODE_RE.test(rawUrl)) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: "USSD/dialer codes are not allowed. Only http:// and https:// URLs are permitted.",
      retryable: false,
    });
  }

  if (!HTTP_SCHEME_PREFIX_RE.test(rawUrl)) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Disallowed URL scheme in "${rawUrl}". Only http:// and https:// URLs are permitted.`,
      retryable: false,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Malformed URL: "${rawUrl}".`,
      retryable: false,
    });
  }

  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    throw new PalmoError({
      code: "UNSAFE_URL",
      message: `Only valid http:// and https:// URLs with a host are permitted: "${rawUrl}".`,
      retryable: false,
    });
  }

  return parsed.href;
}

export function escapePosixArg(value: string): string {
  if (value.includes("\0")) {
    throw new PalmoError({
      code: "INVALID_SHELL_ARGUMENT",
      message: "Shell arguments cannot contain NUL bytes.",
      retryable: false,
    });
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildShellCommand(argv: readonly string[]): string {
  const executable = argv[0];
  if (argv.length === 0 || executable === undefined || executable.trim().length === 0) {
    throw new PalmoError({
      code: "INVALID_SHELL_COMMAND",
      message: "Shell command argv must contain a non-empty executable.",
      retryable: false,
    });
  }

  return argv.map((arg) => escapePosixArg(arg)).join(" ");
}

/**
 * Comparison key for shared-storage paths. Android's f2fs/ext4 casefolding applies NFD plus
 * Unicode casefold and drops default-ignorable code points, so "DCI\u200bM" opens "DCIM".
 * Only for comparisons: never send the folded value to the device.
 */
export function foldStoragePath(storagePath: string): string {
  return storagePath
    .normalize("NFD")
    .replaceAll(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase()
    .replaceAll("\u017f", "s")
    .replaceAll("\u00df", "ss")
    .replaceAll("\u03c2", "\u03c3");
}

export function isStoragePathEqualOrUnder(storagePath: string, rootPath: string): boolean {
  const folded = foldStoragePath(storagePath);
  const foldedRoot = foldStoragePath(rootPath);
  return folded === foldedRoot || folded.startsWith(`${foldedRoot}/`);
}

export function storagePathsOverlap(a: string, b: string): boolean {
  return isStoragePathEqualOrUnder(a, b) || isStoragePathEqualOrUnder(b, a);
}

export function isStorageTrashPath(normalizedPath: string): boolean {
  return isStoragePathEqualOrUnder(normalizedPath, STORAGE_TRASH_ROOT);
}

export function normalizeStoragePath(rawPath: string): string {
  if (rawPath.length === 0 || rawPath.length > MAX_STORAGE_PATH_LENGTH) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Storage path must be a non-empty path within ${MAX_STORAGE_PATH_LENGTH} characters.`,
      retryable: false,
    });
  }

  if (hasControlOrLineSeparator(rawPath)) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: "Storage path contains disallowed control or newline characters.",
      retryable: false,
    });
  }

  if (rawPath.includes("\\")) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Storage path cannot contain backslashes: "${rawPath}".`,
      retryable: false,
    });
  }

  let remainder: string | null = null;
  if (rawPath === STORAGE_ROOT) {
    remainder = "";
  } else if (rawPath.startsWith(`${STORAGE_ROOT}/`)) {
    remainder = rawPath.slice(STORAGE_ROOT.length + 1);
  } else if (rawPath === STORAGE_EMULATED_ROOT) {
    remainder = "";
  } else if (rawPath.startsWith(`${STORAGE_EMULATED_ROOT}/`)) {
    remainder = rawPath.slice(STORAGE_EMULATED_ROOT.length + 1);
  }

  if (remainder === null) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Storage path "${rawPath}" is outside shared Android user storage (${STORAGE_ROOT} or ${STORAGE_EMULATED_ROOT}).`,
      retryable: false,
    });
  }

  const trimmedRemainder = remainder.replace(/\/+$/, "");
  if (trimmedRemainder.length === 0) {
    return STORAGE_ROOT;
  }

  const rawSegments = trimmedRemainder.split("/");
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment.length === 0) {
      continue;
    }
    const foldedSegment = foldStoragePath(segment);
    if (foldedSegment === "" || foldedSegment === "." || foldedSegment === "..") {
      throw new PalmoError({
        code: "INVALID_STORAGE_PATH",
        message: `Storage path "${rawPath}" cannot contain relative traversal segments ("." or "..").`,
        retryable: false,
      });
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    return STORAGE_ROOT;
  }

  const canonical = `${STORAGE_ROOT}/${cleanSegments.join("/")}`;
  if (canonical.length > MAX_STORAGE_PATH_LENGTH) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Storage path exceeds maximum length of ${MAX_STORAGE_PATH_LENGTH} characters.`,
      retryable: false,
    });
  }

  return canonical;
}

export function validateStoragePath(
  rawPath: string,
  options: StoragePathValidationOptions = {},
): string {
  const canonical = normalizeStoragePath(rawPath);

  if (options.forMutation === true) {
    if (canonical === STORAGE_ROOT) {
      throw new PalmoError({
        code: "INVALID_STORAGE_PATH",
        message: `Cannot trash or move the shared storage root "${STORAGE_ROOT}".`,
        retryable: false,
      });
    }
    if (isStorageTrashPath(canonical)) {
      throw new PalmoError({
        code: "INVALID_STORAGE_PATH",
        message: `Cannot trash or move paths inside quarantine directory "${STORAGE_TRASH_ROOT}": "${canonical}".`,
        retryable: false,
      });
    }
  }

  return canonical;
}

export function validateStorageTrashItemPath(
  rawPath: string,
  expectedHistoryId?: string,
): ValidatedStorageTrashItemPath {
  const canonical = normalizeStoragePath(rawPath);
  const prefix = `${STORAGE_TRASH_ROOT}/`;
  if (!canonical.startsWith(prefix)) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Trash item path "${rawPath}" must reside inside "${STORAGE_TRASH_ROOT}/<historyId>/<item>".`,
      retryable: false,
    });
  }

  const segments = canonical.slice(prefix.length).split("/");
  const batchId = segments[0];
  const itemName = segments[1];
  if (
    segments.length !== 2 ||
    batchId === undefined ||
    itemName === undefined ||
    !STORAGE_TRASH_BATCH_ID_RE.test(batchId) ||
    itemName.length === 0
  ) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Trash item path "${rawPath}" must match "${STORAGE_TRASH_ROOT}/<historyId>/<item>".`,
      retryable: false,
    });
  }

  if (expectedHistoryId !== undefined && batchId !== expectedHistoryId) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Trash item path "${rawPath}" belongs to batch "${batchId}", not "${expectedHistoryId}".`,
      retryable: false,
    });
  }

  return {
    trashPath: canonical,
    batchId,
    batchDir: `${STORAGE_TRASH_ROOT}/${batchId}`,
  };
}

export function getParentStoragePath(normalizedPath: string): string {
  const canonical = normalizeStoragePath(normalizedPath);
  if (canonical === STORAGE_ROOT) {
    return STORAGE_ROOT;
  }
  const lastSlash = canonical.lastIndexOf("/");
  if (lastSlash <= STORAGE_ROOT.length) {
    return STORAGE_ROOT;
  }
  return canonical.slice(0, lastSlash);
}

export function getStoragePathAncestors(normalizedPath: string): readonly string[] {
  const canonical = normalizeStoragePath(normalizedPath);
  if (canonical === STORAGE_ROOT) {
    return [];
  }
  const segments = canonical.slice(STORAGE_ROOT.length + 1).split("/");
  const ancestors: string[] = [];
  let current = STORAGE_ROOT;
  for (const segment of segments) {
    current = `${current}/${segment}`;
    ancestors.push(current);
  }
  return ancestors;
}

export function buildStorageProbeCommand(normalizedPath: string): string {
  const canonical = normalizeStoragePath(normalizedPath);
  const target = escapePosixArg(canonical);
  if (canonical === STORAGE_ROOT) {
    return `if [ -d ${target} ]; then echo dir; else echo missing; fi`;
  }
  const symlinkChecks = getStoragePathAncestors(canonical)
    .map((ancestor) => `[ -L ${escapePosixArg(ancestor)} ]`)
    .join(" || ");
  return `if ${symlinkChecks}; then echo symlink; elif [ -d ${target} ]; then echo dir; elif [ -f ${target} ]; then echo file; elif [ -e ${target} ]; then echo other; else echo missing; fi`;
}

export function parseStorageProbeKind(stdout: string): StorageProbeKind | null {
  const trimmed = stdout.trim();
  if (
    trimmed === "dir" ||
    trimmed === "file" ||
    trimmed === "symlink" ||
    trimmed === "other" ||
    trimmed === "missing"
  ) {
    return trimmed;
  }
  return null;
}

export function buildAtomicStorageMoveCommand(
  sourcePath: string,
  destPath: string,
): string {
  const src = normalizeStoragePath(sourcePath);
  const dst = normalizeStoragePath(destPath);
  const srcAncestors = getStoragePathAncestors(src);
  const dstAncestors = getStoragePathAncestors(dst);
  if (srcAncestors.length === 0 || dstAncestors.length === 0) {
    throw new PalmoError({
      code: "INVALID_STORAGE_PATH",
      message: `Cannot move shared storage root "${STORAGE_ROOT}".`,
      retryable: false,
    });
  }
  const srcEsc = escapePosixArg(src);
  const dstEsc = escapePosixArg(dst);
  const srcSymlinkChecks = srcAncestors
    .map((ancestor) => `[ -L ${escapePosixArg(ancestor)} ]`)
    .join(" || ");
  const dstSymlinkChecks = dstAncestors
    .map((ancestor) => `[ -L ${escapePosixArg(ancestor)} ]`)
    .join(" || ");
  return (
    `if ${srcSymlinkChecks}; then echo ${STORAGE_MOVE_ERR_SYMLINK}; exit 2; ` +
    `elif [ ! -e ${srcEsc} ]; then echo ${STORAGE_MOVE_ERR_MISSING_SRC}; exit 3; ` +
    `elif ${dstSymlinkChecks}; then echo ${STORAGE_MOVE_ERR_SYMLINK}; exit 2; ` +
    `elif [ -e ${dstEsc} ]; then echo ${STORAGE_MOVE_ERR_EXISTS_DST}; exit 4; ` +
    `else mv -n -T ${srcEsc} ${dstEsc} && ` +
    `if [ ! -e ${srcEsc} ] && [ -e ${dstEsc} ] && [ ! -L ${dstEsc} ]; then echo ${STORAGE_MOVE_CONFIRMED_TOKEN}; ` +
    `elif [ -e ${srcEsc} ] && [ -L ${dstEsc} ]; then echo ${STORAGE_MOVE_ERR_SYMLINK}; exit 2; ` +
    `elif [ -e ${srcEsc} ] && [ -e ${dstEsc} ]; then echo ${STORAGE_MOVE_ERR_EXISTS_DST}; exit 4; ` +
    `else exit 5; fi; fi`
  );
}

export function parseAtomicStorageMoveOutcome(res: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}): AtomicStorageMoveOutcome {
  if (res.truncated) {
    return {
      ok: false,
      kind: "failed",
      detail: "command output exceeded the safe buffer limit.",
    };
  }

  const trimmedStdout = res.stdout.trim();
  const trimmedStderr = res.stderr.trim();

  if (trimmedStdout === STORAGE_MOVE_ERR_SYMLINK) {
    return {
      ok: false,
      kind: "symlink",
      detail: "symlink detected during move.",
    };
  }
  if (trimmedStdout === STORAGE_MOVE_ERR_MISSING_SRC) {
    return {
      ok: false,
      kind: "missing_src",
      detail: "source path does not exist.",
    };
  }
  if (trimmedStdout === STORAGE_MOVE_ERR_EXISTS_DST) {
    return {
      ok: false,
      kind: "exists_dst",
      detail: "destination path already exists.",
    };
  }

  if (res.exitCode !== null && res.exitCode !== 0) {
    const first =
      trimmedStderr.split(/\r?\n/, 1)[0]?.trim() ||
      trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ||
      `exit code ${res.exitCode}`;
    return {
      ok: false,
      kind: "failed",
      detail: `exit code ${res.exitCode}: ${first}`,
    };
  }

  if (trimmedStderr.length > 0) {
    return {
      ok: false,
      kind: "failed",
      detail: trimmedStderr.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStderr,
    };
  }

  if (trimmedStdout !== STORAGE_MOVE_CONFIRMED_TOKEN) {
    const detail =
      trimmedStdout.length > 0
        ? trimmedStdout.split(/\r?\n/, 1)[0]?.trim() ?? trimmedStdout
        : `move did not emit ${STORAGE_MOVE_CONFIRMED_TOKEN} confirmation (exitCode=${String(res.exitCode)}).`;
    return {
      ok: false,
      kind: "failed",
      detail,
    };
  }

  return { ok: true };
}
