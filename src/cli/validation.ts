import { snapshotIssue } from "../core/ui/action-contract.js";
import type { CliCommand, ParsedCliArgs } from "./types.js";
import { invalidOption } from "./options.js";
import { scanArgs } from "./args.js";

const UI_COMMANDS: ReadonlySet<CliCommand> = new Set<CliCommand>([
  "snap",
  "screenshot",
  "act",
]);

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  if (argv.length === 0) {
    return { kind: "help", json: false };
  }

  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    return { kind: "help", json: false };
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return { kind: "version", json: false };
  }
  const {
    command, positionalArg, storageSubcommand, storagePositionals,
    storageIncludeAndroid, appFilter, applyFlag, dryRunFlag, scrcpyForceFlag,
    includeAdvanced, uiCompact, uiFormat, mcpSetup, configPath, delta, sinceStateHash,
    maxNodes, maxDimension, lockUi, allowUi, thenSnapshot, settleTimeoutMs, json,
    helpRequested, deviceSerial, appQuery, debloatAction, debloatPackages, uiMode,
    uiDriver, screenshotOut, actActionsJson, actActionsFile, actExpectedHash,
    storagePath, storageLimit, storageMinSizeMb,
  } = scanArgs(argv);

  if (helpRequested) {
    return { kind: "help", json };
  }

  if (command === undefined) {
    invalidOption(`Missing command in arguments: ${argv.join(" ")}. Run "palmo --help" for usage.`);
  }

  if (appFilter !== undefined && command !== "apps") {
    invalidOption('Options "--user", "--system", and "--disabled" are only valid for "palmo apps".');
  }

  if (appQuery !== undefined && command !== "apps" && command !== "launch") {
    invalidOption('Option "--query" is only valid for "palmo apps" and "palmo launch".');
  }

  if (command === "storage" && storageSubcommand === undefined) {
    invalidOption('Command "storage" requires a subcommand ("analyze", "list", "trash", or "move"). Run "palmo --help" for usage.');
  }

  const isStorageMutation =
    command === "storage" &&
    (storageSubcommand === "trash" || storageSubcommand === "move");
  const isStorageReadOnly =
    command === "storage" &&
    (storageSubcommand === "analyze" || storageSubcommand === "list");
  const hasDebloatOnlyFlags =
    includeAdvanced || debloatAction !== undefined || debloatPackages.length > 0;

  if (hasDebloatOnlyFlags && command !== "debloat") {
    invalidOption('Debloat options (--include-advanced, --action, --pkg) are only valid for "palmo debloat".');
  }

  if (applyFlag && command !== "debloat" && !isStorageMutation) {
    invalidOption('Option "--apply" is only valid for "palmo debloat", "palmo storage trash", and "palmo storage move".');
  }

  if (dryRunFlag && command !== "debloat" && command !== "apply" && !isStorageMutation) {
    invalidOption('Option "--dry-run" is only valid for "palmo debloat", "palmo apply", "palmo storage trash", and "palmo storage move".');
  }

  if (storagePath !== undefined && !isStorageReadOnly) {
    invalidOption('Option "--path" is only valid for "palmo storage analyze" and "palmo storage list".');
  }

  if (storageLimit !== undefined && !isStorageReadOnly) {
    invalidOption('Option "--limit" is only valid for "palmo storage analyze" and "palmo storage list".');
  }

  if (storageMinSizeMb !== undefined && !(command === "storage" && storageSubcommand === "analyze")) {
    invalidOption('Option "--min-size-mb" is only valid for "palmo storage analyze".');
  }

  if (storageIncludeAndroid && !(command === "storage" && storageSubcommand === "analyze")) {
    invalidOption('Option "--include-android" is only valid for "palmo storage analyze".');
  }

  if (scrcpyForceFlag && command !== "scrcpy") {
    invalidOption('Option "--force" is only valid for "palmo scrcpy sync".');
  }

  if (applyFlag && dryRunFlag) {
    invalidOption('Options "--apply" and "--dry-run" cannot be combined.');
  }

  const launchSnapshot = command === "launch" && thenSnapshot;
  if (uiMode !== undefined && !UI_COMMANDS.has(command) && !isStorageMutation && !launchSnapshot) {
    invalidOption('Option "--mode" requires snap, screenshot, act, launch --then-snapshot, storage trash or storage move.');
  }

  if ((lockUi || allowUi) && !UI_COMMANDS.has(command) && !launchSnapshot) {
    invalidOption('UI guard options require snap, screenshot, act or launch --then-snapshot.');
  }

  if (command === "storage") {
    if (isStorageReadOnly && storagePositionals.length > 0) {
      invalidOption(`Command "storage ${storageSubcommand}" does not accept positional arguments; use --path <path>.`);
    }
    if (storageSubcommand === "trash" && storagePositionals.length === 0) {
      invalidOption('Command "storage trash" requires at least one <path> argument. Usage: palmo storage trash <path...> [--dry-run | --apply].');
    }
    if (storageSubcommand === "move" && storagePositionals.length !== 2) {
      invalidOption('Command "storage move" requires exactly two arguments: <from> <to>. Usage: palmo storage move <from> <to> [--dry-run | --apply].');
    }
  }

  if (screenshotOut !== undefined && command !== "screenshot") {
    invalidOption('Option "--out" is only valid for "palmo screenshot".');
  }

  if (uiDriver !== undefined && command !== "act" && command !== "screenshot") {
    invalidOption('Option "--driver" is only valid for "palmo act" and "palmo screenshot".');
  }

  const wantsDelta = delta || uiFormat === "delta";
  const explicitFormat = wantsDelta || uiFormat !== undefined || sinceStateHash !== undefined;
  const hasSnapshotFormatFlag = explicitFormat || uiCompact;
  if ((hasSnapshotFormatFlag || maxNodes !== undefined) && command !== "snap" && command !== "act" && !launchSnapshot) {
    invalidOption("Snapshot options require snap, act or launch --then-snapshot.");
  }
  if (maxDimension !== undefined && command !== "screenshot") invalidOption("--max-dimension requires screenshot.");
  if (uiCompact && uiFormat === "full") invalidOption("Conflicting snapshot formats.");
  if (command === "snap" || command === "act" || command === "launch") {
    const issue = snapshotIssue(command, {
      format: uiCompact || uiFormat === "delta" ? "compact" : uiFormat,
      delta: wantsDelta || undefined, sinceStateHash, thenSnapshot, settleTimeoutMs,
    });
    if (issue) invalidOption(issue);
  }
  if ((thenSnapshot || settleTimeoutMs !== undefined) && command !== "act" && command !== "launch") {
    invalidOption("--then-snapshot and --settle-timeout-ms require launch or act.");
  }
  if (settleTimeoutMs !== undefined && !thenSnapshot) {
    invalidOption("--settle-timeout-ms requires --then-snapshot.");
  }
  const hasActOnlyFlags =
    actActionsJson !== undefined ||
    actActionsFile !== undefined ||
    actExpectedHash !== undefined;
  if (hasActOnlyFlags && command !== "act") {
    invalidOption('Action options (--actions, --actions-file, --expected-hash) are only valid for "palmo act".');
  }

  if (actActionsJson !== undefined && actActionsFile !== undefined) {
    invalidOption('Options "--actions" and "--actions-file" are mutually exclusive.');
  }

  if (command === "act" && actActionsJson === undefined && actActionsFile === undefined) {
    invalidOption('Command "act" requires "--actions <json|->" or "--actions-file <path>". Usage: palmo act --actions \'[{"type":"tap","ref":"e1"}]\'.');
  }

  if (mcpSetup && command !== "mcp") invalidOption("MCP setup flags require palmo mcp.");
  if (configPath !== undefined && !mcpSetup?.install) invalidOption("--config-path requires --install.");
  if (command === "doctor" && deviceSerial !== undefined) invalidOption("doctor checks all devices.");
  if (command === "mcp") {
    if (deviceSerial !== undefined) {
      invalidOption('Option "--device" is not applicable to "palmo mcp" (pass "device" per MCP tool call).');
    }
    if (json && !mcpSetup) {
      invalidOption('Option "--json" is not applicable to "palmo mcp" (MCP communicates over JSON-RPC stdio).');
    }
  }

  if (command === "uad") {
    if (deviceSerial !== undefined) {
      invalidOption('Option "--device" is not applicable to "palmo uad sync".');
    }
    if (positionalArg !== "sync") {
      invalidOption('Command "uad" requires subcommand "sync". Usage: palmo uad sync.');
    }
  }

  if (command === "scrcpy") {
    if (deviceSerial !== undefined) {
      invalidOption('Option "--device" is not applicable to "palmo scrcpy sync".');
    }
    if (positionalArg !== "sync") {
      invalidOption('Command "scrcpy" requires subcommand "sync". Usage: palmo scrcpy sync [--force].');
    }
  }

  if (command === "undo" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "undo" requires a history <id> argument. Usage: palmo undo <id>.');
  }

  if (command === "install" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "install" requires an <apk> path argument. Usage: palmo install <apk>.');
  }

  if (command === "launch" && (appQuery === undefined ? !positionalArg : positionalArg !== undefined)) {
    invalidOption("launch requires exactly one of <pkg> or --query <text>.");
  }

  if (command === "stop" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "stop" requires a <pkg> argument. Usage: palmo stop <pkg>.');
  }

  if (command === "open-url" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "open-url" requires a <url> argument. Usage: palmo open-url <url>.');
  }

  if (command === "apply" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "apply" requires a profile <file.yaml> argument. Usage: palmo apply <file.yaml> [--dry-run].');
  }

  if (command === "verify" && (positionalArg === undefined || positionalArg.length === 0)) {
    invalidOption('Command "verify" requires a profile <file.yaml> argument. Usage: palmo verify <file.yaml>.');
  }
  const parsedResult: { -readonly [K in keyof ParsedCliArgs]: ParsedCliArgs[K] } = {
    kind: "command", command, json: json || explicitFormat,
  };

  if (positionalArg !== undefined) {
    parsedResult.positionalArg = positionalArg;
  }
  if (command === "storage" && storageSubcommand !== undefined) {
    parsedResult.storageSubcommand = storageSubcommand;
    if (storagePositionals.length > 0) {
      parsedResult.storagePaths = storagePositionals;
    }
    if (storagePath !== undefined) {
      parsedResult.storagePath = storagePath;
    }
    if (storageLimit !== undefined) {
      parsedResult.storageLimit = storageLimit;
    }
    if (storageMinSizeMb !== undefined) {
      parsedResult.storageMinSizeMb = storageMinSizeMb;
    }
    if (storageIncludeAndroid) {
      parsedResult.storageIncludeAndroid = true;
    }
    if (isStorageMutation) {
      parsedResult.storageApply = applyFlag;
      parsedResult.storageMode = uiMode ?? "strict";
    }
  }
  if (deviceSerial !== undefined) {
    parsedResult.deviceSerial = deviceSerial;
  }
  if (appFilter !== undefined) {
    parsedResult.appFilter = appFilter;
  }
  if (appQuery !== undefined) {
    parsedResult.appQuery = appQuery;
  }
  if (command === "debloat") {
    parsedResult.debloatApply = applyFlag;
    parsedResult.debloatIncludeAdvanced = includeAdvanced;
    if (debloatAction !== undefined) {
      parsedResult.debloatAction = debloatAction;
    }
    if (debloatPackages.length > 0) {
      parsedResult.debloatPackages = debloatPackages;
    }
  }
  if (command === "apply") {
    parsedResult.profileDryRun = dryRunFlag;
  }
  if (command === "scrcpy") {
    parsedResult.scrcpyForce = scrcpyForceFlag;
  }
  if (UI_COMMANDS.has(command) || launchSnapshot) {
    parsedResult.uiMode = uiMode ?? "strict";
    parsedResult.lockUi = lockUi;
    parsedResult.allowUi = allowUi;
  }
  if ((command === "act" || command === "screenshot") && uiDriver !== undefined) {
    parsedResult.uiDriver = uiDriver;
  }
  if (uiCompact || uiFormat === "compact" || (launchSnapshot && !explicitFormat)) parsedResult.uiCompact = true;
  if (mcpSetup) parsedResult.mcpSetup = { ...mcpSetup, ...(configPath ? { configPath } : {}) };
  if (wantsDelta) parsedResult.delta = true;
  if (sinceStateHash !== undefined) parsedResult.sinceStateHash = sinceStateHash;
  if (maxNodes !== undefined) parsedResult.maxNodes = maxNodes;
  if (maxDimension !== undefined) parsedResult.maxDimension = maxDimension;
  if (command === "screenshot" && screenshotOut !== undefined) {
    parsedResult.screenshotOut = screenshotOut;
  }
  if (command === "act") {
    if (actActionsJson !== undefined) {
      parsedResult.actActionsJson = actActionsJson;
    }
    if (actActionsFile !== undefined) {
      parsedResult.actActionsFile = actActionsFile;
    }
    if (actExpectedHash !== undefined) {
      parsedResult.actExpectedHash = actExpectedHash;
    }
  }
  if (command === "act" || command === "launch") {
    parsedResult.thenSnapshot = thenSnapshot;
    if (settleTimeoutMs !== undefined) {
      parsedResult.settleTimeoutMs = settleTimeoutMs;
    }
  }
  return parsedResult;
}
