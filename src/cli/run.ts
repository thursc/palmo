import { TangoAdbTransport, type AdbTransport } from "../core/adb/transport.js";
import { syncUadCatalog, type SyncUadCatalogOptions } from "../core/apps/uad.js";
import {
  ScrcpySessionManager,
  syncScrcpyServer,
  type SyncScrcpyServerOptions,
} from "../core/ui/scrcpy.js";
import { UiSnapshotCache } from "../core/ui/snapshot.js";
import { installMcp, printConfig } from "../core/mcp-install/installer.js";
import { UiDaemonManager } from "../core/ui/ui-daemon.js";
import { getPackageVersion } from "../core/version.js";
import { runStdioMcpServer, type RunStdioMcpServerOptions } from "../mcp/index.js";
import {
  type CliResult,
  type CliDependencies,
  type ParsedCliArgs,
  type CommandContext,
} from "./types.js";
import { formatHelpText } from "./help.js";
import { formatErrorResult, formatUadSyncText, formatScrcpySyncText } from "./output.js";
import { handleDebloat, handleApply, handleVerify, handleUndo } from "./profile-commands.js";
import { handleStorage } from "./storage-command.js";
import { parseCliArgs } from "./validation.js";
import { handleAct, handleSnap, handleScreenshot } from "./ui-commands.js";
import {
  handleDoctor,
  handleDevices,
  handleInfo,
  handleDiag,
  handleApps,
  handleInstall,
  handleLaunch,
  handleStop,
  handleOpenUrl,
} from "./device-commands.js";

export async function runCli(
  argv: readonly string[],
  deps: CliDependencies = {},
): Promise<CliResult> {
  const jsonRequested = argv.includes("--json");

  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (error) {
    return formatErrorResult(error, jsonRequested);
  }

  if (parsed.kind === "help") {
    return {
      exitCode: 0,
      stdout: formatHelpText(),
      stderr: "",
    };
  }

  if (parsed.kind === "version") {
    return {
      exitCode: 0,
      stdout: `${getPackageVersion()}\n`,
      stderr: "",
    };
  }

  if (parsed.mcpSetup) {
    const { client, install, configPath } = parsed.mcpSetup;
    try {
      const result = install ? await installMcp(client, configPath) : { client, config: printConfig(client) };
      let output: string;
      if (parsed.json) {
        output = JSON.stringify(result);
      } else if ("config" in result) {
        output = result.config;
      } else {
        output = (result.changed ? "Installed " : "Already configured ") + result.path;
        if (result.backup) output += "\nBackup: " + result.backup;
      }
      return { exitCode: 0, stdout: output + "\n", stderr: "" };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  if (parsed.command === "mcp") {
    try {
      const runner = deps.runMcpServer ?? runStdioMcpServer;
      const mcpOpts: {
        createTransport?: () => AdbTransport;
        createScrcpyManager?: () => ScrcpySessionManager;
        createUiDaemonManager?: () => UiDaemonManager;
        snapshotCache?: UiSnapshotCache;
        dataDir?: string;
        env?: NodeJS.ProcessEnv;
        fetchImpl?: typeof fetch;
      } = {};
      if (deps.createTransport !== undefined) {
        mcpOpts.createTransport = deps.createTransport;
      }
      if (deps.createScrcpyManager !== undefined) {
        mcpOpts.createScrcpyManager = deps.createScrcpyManager;
      }
      if (deps.createUiDaemonManager !== undefined) mcpOpts.createUiDaemonManager = deps.createUiDaemonManager;
      if (deps.snapshotCache !== undefined) mcpOpts.snapshotCache = deps.snapshotCache;
      if (deps.dataDir !== undefined) {
        mcpOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        mcpOpts.env = deps.env;
      }
      if (deps.fetchImpl !== undefined) {
        mcpOpts.fetchImpl = deps.fetchImpl;
      }
      await runner(mcpOpts as RunStdioMcpServerOptions);
      return {
        exitCode: 0,
        stdout: "",
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, false);
    }
  }

  if (parsed.command === "uad") {
    try {
      const syncOpts: { fetchImpl?: typeof fetch; env?: NodeJS.ProcessEnv } = {};
      if (deps.fetchImpl !== undefined) {
        syncOpts.fetchImpl = deps.fetchImpl;
      }
      if (deps.env !== undefined) {
        syncOpts.env = deps.env;
      }
      const result = await syncUadCatalog(deps.dataDir, syncOpts as SyncUadCatalogOptions);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatUadSyncText(result),
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  if (parsed.command === "scrcpy") {
    try {
      const syncOpts: {
        dataDir?: string;
        env?: NodeJS.ProcessEnv;
        force?: boolean;
        fetchImpl?: typeof fetch;
        expectedSha256?: string;
      } = {};
      if (deps.dataDir !== undefined) {
        syncOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        syncOpts.env = deps.env;
      }
      if (parsed.scrcpyForce === true) {
        syncOpts.force = true;
      }
      if (deps.fetchImpl !== undefined) {
        syncOpts.fetchImpl = deps.fetchImpl;
      }
      if (deps.scrcpyExpectedSha256 !== undefined) {
        syncOpts.expectedSha256 = deps.scrcpyExpectedSha256;
      }
      const result = await syncScrcpyServer(syncOpts as SyncScrcpyServerOptions);
      return {
        exitCode: 0,
        stdout: parsed.json
          ? `${JSON.stringify(result, null, 2)}\n`
          : formatScrcpySyncText(result),
        stderr: "",
      };
    } catch (error) {
      return formatErrorResult(error, parsed.json);
    }
  }

  const createTransport = deps.createTransport ?? (() => new TangoAdbTransport());
  const createScrcpyManager =
    deps.createScrcpyManager ??
    (() => {
      const managerOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        managerOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        managerOpts.env = deps.env;
      }
      return new ScrcpySessionManager(managerOpts);
    });
  const createUiDaemonManager =
    deps.createUiDaemonManager ??
    (() => {
      const daemonOpts: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
      if (deps.dataDir !== undefined) {
        daemonOpts.dataDir = deps.dataDir;
      }
      if (deps.env !== undefined) {
        daemonOpts.env = deps.env;
      }
      return new UiDaemonManager(daemonOpts);
    });
  let transport: AdbTransport | undefined;
  let scrcpyManager: ScrcpySessionManager | undefined;
  let uiDaemonManager: UiDaemonManager | undefined;
  const snapshotCache = deps.snapshotCache ?? new UiSnapshotCache();
  const context: CommandContext = {
    parsed, deps, snapshotCache,
    createTransport: () => (transport = createTransport()),
    createScrcpyManager: () => (scrcpyManager = createScrcpyManager()),
    createUiDaemonManager: () => (uiDaemonManager = createUiDaemonManager()),
  };

  try {
    switch (parsed.command) {
      case "debloat":
        return await handleDebloat(context);
      case "apply":
        return await handleApply(context);
      case "verify":
        return await handleVerify(context);
      case "act":
        return await handleAct(context);
      case "doctor":
        return await handleDoctor(context);
      case "devices":
        return await handleDevices(context);
      case "info":
        return await handleInfo(context);
      case "diag":
        return await handleDiag(context);
      case "apps":
        return await handleApps(context);
      case "install":
        return await handleInstall(context);
      case "launch":
        return await handleLaunch(context);
      case "stop":
        return await handleStop(context);
      case "open-url":
        return await handleOpenUrl(context);
      case "storage":
        return await handleStorage(context);
      case "snap":
        return await handleSnap(context);
      case "screenshot":
        return await handleScreenshot(context);
      default:
        return await handleUndo(context);
    }
  } catch (error) {
    return formatErrorResult(error, parsed.json);
  } finally {
    await uiDaemonManager?.closeAll().catch(() => undefined);
    await scrcpyManager?.closeAll().catch(() => undefined);
    await transport?.close?.().catch(() => undefined);
  }
}
