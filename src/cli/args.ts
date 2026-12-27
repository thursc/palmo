import type { AppListFilter } from "../core/apps/apps.js";
import { parseClient } from "../core/mcp-install/installer.js";
import type { CliCommand, StorageSubcommand, ParsedCliArgs } from "./types.js";
import { invalidOption, readValueOption, type ValueOptions } from "./options.js";

const SUPPORTED_COMMANDS: ReadonlySet<string> = new Set<CliCommand>([
  "devices",
  "info",
  "diag",
  "undo",
  "apps",
  "install",
  "launch",
  "stop",
  "open-url",
  "uad",
  "scrcpy",
  "debloat",
  "apply",
  "verify",
  "storage",
  "snap",
  "screenshot",
  "act",
  "doctor",
  "mcp",
]);

const STORAGE_SUBCOMMANDS: ReadonlySet<string> = new Set<StorageSubcommand>([
  "analyze",
  "list",
  "trash",
  "move",
]);
const COMMANDS_WITH_POSITIONAL: ReadonlySet<CliCommand> = new Set<CliCommand>([
  "undo",
  "install",
  "launch",
  "stop",
  "open-url",
  "uad",
  "scrcpy",
  "apply",
  "verify",
]);

const BOOLEAN_FLAGS = {
  "--json": "json",
  "--apply": "applyFlag",
  "--dry-run": "dryRunFlag",
  "--include-advanced": "includeAdvanced",
  "--lock-ui": "lockUi",
  "--allow-ui": "allowUi",
  "--delta": "delta",
  "--then-snapshot": "thenSnapshot",
  "--compact": "uiCompact",
  "--force": "scrcpyForceFlag",
  "--include-android": "storageIncludeAndroid",
} as const;

export function scanArgs(argv: readonly string[]) {
  const flags = {
    json: false,
    applyFlag: false,
    dryRunFlag: false,
    includeAdvanced: false,
    lockUi: false,
    allowUi: false,
    delta: false,
    thenSnapshot: false,
    uiCompact: false,
    scrcpyForceFlag: false,
    storageIncludeAndroid: false,
  };
  const values: ValueOptions = { debloatPackages: [] };
  let command: CliCommand | undefined;
  let positionalArg: string | undefined;
  let storageSubcommand: StorageSubcommand | undefined;
  const storagePositionals: string[] = [];
  let appFilter: AppListFilter | undefined;
  let mcpSetup: ParsedCliArgs["mcpSetup"];
  let configPath: string | undefined;
  let helpRequested = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) {
      continue;
    }

    if (Object.hasOwn(BOOLEAN_FLAGS, arg)) {
      flags[BOOLEAN_FLAGS[arg as keyof typeof BOOLEAN_FLAGS]] = true;
      continue;
    }

    const flag = arg.split("=", 1)[0];
    if (flag === "--install" || flag === "--print-config" || flag === "--config-path") {
      const value = arg === flag ? argv[++i] : arg.slice(flag.length + 1);
      if (!value?.trim() || value.startsWith("-")) invalidOption(flag + " requires a value.");
      if (flag === "--config-path") {
        if (configPath !== undefined) invalidOption("Duplicate --config-path.");
        configPath = value;
      } else {
        if (mcpSetup) invalidOption("Choose exactly one of --install or --print-config.");
        mcpSetup = { client: parseClient(value), install: flag === "--install" };
      }
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      helpRequested = true;
      continue;
    }

    if (arg === "--version" || arg === "-v") {
      invalidOption(`Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`);
    }

    const consumed = readValueOption(argv, i, arg, flag, values);
    if (consumed !== undefined) {
      i = consumed;
      continue;
    }
    if (arg === "--user" || arg === "--system" || arg === "--disabled") {
      const nextFilter: AppListFilter =
        arg === "--user" ? "user" : arg === "--system" ? "system" : "disabled";
      if (appFilter !== undefined) {
        invalidOption('Options "--user", "--system", and "--disabled" are mutually exclusive.');
      }
      appFilter = nextFilter;
      continue;
    }

    if (arg.startsWith("-")) {
      invalidOption(`Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`);
    }

    if (command === undefined && SUPPORTED_COMMANDS.has(arg)) {
      command = arg as CliCommand;
      continue;
    }

    if (command === "storage") {
      if (storageSubcommand === undefined) {
        if (!STORAGE_SUBCOMMANDS.has(arg)) {
          invalidOption(`Unknown storage subcommand "${arg}". Expected "analyze", "list", "trash", or "move".`);
        }
        storageSubcommand = arg as StorageSubcommand;
        continue;
      }
      storagePositionals.push(arg);
      continue;
    }

    if (
      command !== undefined &&
      COMMANDS_WITH_POSITIONAL.has(command) &&
      positionalArg === undefined
    ) {
      positionalArg = arg;
      continue;
    }

    invalidOption(`Unsupported arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`);
  }

  return {
    ...values,
    ...flags,
    command, positionalArg, storageSubcommand, storagePositionals,
    appFilter,
    mcpSetup, configPath,
    helpRequested,
  };
}
