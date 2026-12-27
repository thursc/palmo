import { PalmoError } from "../types.js";
import { scanSimpleShellArgv } from "./shell-argv.js";
import type { GuardMode } from "./types.js";

const DUMPSYS_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-t",
  "-T",
  "--priority",
  "--skip",
]);
const CMD_OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(["-u", "--user"]);
const BLOCKED_SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "ash",
  "dash",
  "zsh",
  "mksh",
  "ksh",
  "eval",
  "exec",
  "su",
  "env",
  "xargs",
  "nohup",
  "timeout",
  "time",
  "toybox",
  "busybox",
  "command",
  "source",
  ".",
  "setsid",
  "run-as",
]);
const ALLOWED_STRICT_COMMANDS: ReadonlySet<string> = new Set([
  "getprop",
  "dumpsys",
  "cmd",
  "pm",
  "am",
  "settings",
  "appops",
  "wm",
  "df",
  "uiautomator",
  "screencap",
  "input",
  "cat",
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const TRUSTED_SYSTEM_BIN_PREFIX = "/system/bin/";

function basenameCommand(token: string): string {
  const slashIndex = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  return (slashIndex >= 0 ? token.slice(slashIndex + 1) : token).toLowerCase();
}

function resolveTrustedStrictCommand(head: string): string | null {
  if (head.includes("\\")) {
    return null;
  }
  if (!head.includes("/")) {
    return head;
  }
  if (head.startsWith(TRUSTED_SYSTEM_BIN_PREFIX)) {
    const name = head.slice(TRUSTED_SYSTEM_BIN_PREFIX.length);
    if (name.length > 0 && !name.includes("/") && name !== "." && name !== "..") {
      return name;
    }
  }
  return null;
}

function parseServiceArgs(
  args: readonly string[],
  optionsWithValue: ReadonlySet<string>,
): { readonly serviceName: string | null; readonly listOnly: boolean } {
  let listOnly = false;
  let skipOptionValue = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (skipOptionValue) {
      skipOptionValue = false;
      continue;
    }
    if (arg === undefined) {
      continue;
    }
    if (arg === "--") {
      return { serviceName: args[i + 1]?.toLowerCase() ?? null, listOnly };
    }
    if (arg === "-l" || arg === "--help") {
      listOnly = true;
      continue;
    }
    if (optionsWithValue.has(arg)) {
      skipOptionValue = true;
      continue;
    }
    if (!arg.startsWith("-")) {
      return { serviceName: arg.toLowerCase(), listOnly };
    }
  }

  return { serviceName: null, listOnly };
}

function findBlockedServiceReason(serviceName: string | null): string | null {
  if (serviceName === "notification") {
    return "notification reading";
  }
  if (serviceName === "clipboard") {
    return "clipboard access";
  }
  return null;
}

function findBlockedPrivacyReasonInArgv(tokens: readonly string[]): string | null {
  for (const token of tokens) {
    if (/[\0\r\n]/.test(token)) {
      return "control or newline characters in command arguments";
    }
  }

  const head = tokens[0];
  if (head === undefined) {
    return "empty command";
  }
  if (ENV_ASSIGNMENT_RE.test(head)) {
    return "shell environment variable assignment";
  }

  const rawBase = basenameCommand(head);
  if (BLOCKED_SHELL_WRAPPERS.has(rawBase)) {
    return `shell/execution wrapper "${rawBase}"`;
  }

  const cmd = resolveTrustedStrictCommand(head);
  if (cmd === null) {
    return `untrusted executable path "${head}"`;
  }
  if (!ALLOWED_STRICT_COMMANDS.has(cmd)) {
    return `disallowed command "${cmd}"`;
  }

  const args = tokens.slice(1);

  if (cmd === "dumpsys") {
    const { serviceName, listOnly } = parseServiceArgs(args, DUMPSYS_OPTIONS_WITH_VALUE);
    if (serviceName === null && !listOnly) {
      return "unscoped dumpsys (includes notifications and clipboard)";
    }
    return findBlockedServiceReason(serviceName);
  }

  if (cmd === "cmd") {
    return findBlockedServiceReason(parseServiceArgs(args, CMD_OPTIONS_WITH_VALUE).serviceName);
  }

  if (cmd === "cat") {
    if (args.length !== 1 || args[0] !== "/proc/meminfo") {
      return "restricted file read via cat";
    }
    return null;
  }

  return null;
}

export function assertPrivacySafeCommand(
  command: string | readonly string[],
  mode: GuardMode,
): void {
  if (mode === "open") {
    return;
  }

  if (mode !== "strict") {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Unknown guard mode "${String(mode)}"; command blocked (fail-closed).`,
      retryable: false,
    });
  }

  let blockedReason: string | null;
  if (typeof command === "string") {
    const scanned = scanSimpleShellArgv(command);
    blockedReason = scanned.ok ? findBlockedPrivacyReasonInArgv(scanned.argv) : scanned.reason;
  } else {
    blockedReason = findBlockedPrivacyReasonInArgv(command);
  }

  if (blockedReason !== null) {
    throw new PalmoError({
      code: "POLICY_BLOCKED",
      message: `Command blocked in strict mode: ${blockedReason} is prohibited.`,
      retryable: false,
    });
  }
}
