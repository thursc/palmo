import { PalmoError } from "../types.js";

export type SettingNamespace = "system" | "secure" | "global";

const VALID_NAMESPACES: ReadonlySet<string> = new Set<SettingNamespace>([
  "system",
  "secure",
  "global",
]);

const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const SETTING_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const WHITESPACE_RE = /\s/;
const USSD_CODE_RE = /^[*#][0-9*#]+#$/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\/[^/?#\\]/i;
const MAX_PACKAGE_NAME_LENGTH = 255;
const MAX_URL_LENGTH = 4096;

function hasControlOrLineSeparator(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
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
