import {
  runDebloat,
  type DebloatAction,
  type DebloatResult,
  type RunDebloatOptions,
} from "../core/apps/debloat.js";
import { loadUadCatalog } from "../core/apps/uad.js";
import { HistoryStore, undoHistory, type UndoResult } from "../core/history/history.js";
import {
  applyProfile,
  loadProfile,
  verifyProfile,
  type ApplyProfileOptions,
  type ApplyProfileResult,
  type VerifyProfileOptions,
  type VerifyProfileResult,
} from "../core/profiles/profiles.js";
import type { CliResult, CommandContext } from "./types.js";

function formatDebloatText(result: DebloatResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no changes applied; pass --apply to execute)"
    : result.historyId !== null
      ? `APPLIED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to revert)`
      : "APPLIED (no changes needed)";

  const lines: string[] = [
    `Debloat:   ${modeLabel}`,
    `Device:    ${result.serial} (oem=${result.oem})`,
    `Action:    ${result.action} (includeAdvanced=${String(result.includeAdvanced)})`,
    `Summary:   planned=${result.planned.length}, applied=${result.applied.length}, blocked=${result.blocked.length}, skipped=${result.skipped.length}`,
  ];

  if (result.dryRun && result.planned.length > 0) {
    lines.push("Planned:");
    for (const item of result.planned) {
      lines.push(`  - [${item.tier}] ${item.packageName} (${item.action})`);
    }
  }

  if (!result.dryRun && result.applied.length > 0) {
    lines.push("Applied:");
    for (const item of result.applied) {
      lines.push(`  - [${item.tier}] ${item.packageName} -> ${item.command}`);
    }
  }

  if (result.blocked.length > 0) {
    lines.push("Blocked:");
    for (const item of result.blocked) {
      lines.push(`  - [${item.reason}] ${item.packageName} (tier=${item.tier})`);
    }
  }

  if (result.skipped.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skipped) {
      lines.push(`  - [${item.reason}] ${item.packageName} (tier=${item.tier})`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatUndoText(result: UndoResult): string {
  const lines: string[] = [
    `Undone:   ${result.id} (serial=${result.serial}, source=${result.source})`,
    `UndoneAt: ${result.undoneAt}`,
    `Steps:    ${result.revertedCount} reverted, ${result.skippedCount} skipped`,
  ];

  for (const step of result.steps) {
    if (step.status === "skipped") {
      lines.push(`  - [skipped] ${step.entry.type}`);
    } else {
      lines.push(`  - [reverted] ${step.command ?? step.entry.type}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatApplyProfileText(result: ApplyProfileResult): string {
  const modeLabel = result.dryRun
    ? "DRY-RUN (no changes applied)"
    : result.historyId !== null
      ? `APPLIED (historyId=${result.historyId}; run "palmo undo ${result.historyId}" to revert)`
      : "APPLIED (already compliant; no changes needed)";

  const lines: string[] = [
    `Profile:   ${result.profileName} (guardMode=${result.guardMode})`,
    `Mode:      ${modeLabel}`,
    `Device:    ${result.serial}`,
    `Summary:   planned=${result.planned.length}, applied=${result.applied.length}, skippedNoop=${result.skippedNoop.length}`,
  ];

  if (result.dryRun && result.planned.length > 0) {
    lines.push("Planned:");
    for (const item of result.planned) {
      const currentLabel = item.current === null ? "unset" : JSON.stringify(item.current);
      lines.push(
        `  - [${item.kind}] ${item.target}: ${currentLabel} -> ${JSON.stringify(item.desired)}`,
      );
    }
  }

  if (!result.dryRun && result.applied.length > 0) {
    lines.push("Applied:");
    for (const item of result.applied) {
      lines.push(`  - [${item.kind}] ${item.target} -> ${item.command}`);
    }
  }

  if (result.skippedNoop.length > 0) {
    lines.push("Skipped:");
    for (const item of result.skippedNoop) {
      lines.push(`  - [${item.reason}] ${item.target}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

function formatVerifyProfileText(result: VerifyProfileResult): string {
  const statusLabel = result.compliant
    ? "COMPLIANT (0 drifts)"
    : `DRIFT (${result.driftCount} drift${result.driftCount === 1 ? "" : "s"})`;

  const lines: string[] = [
    `Profile:   ${result.profileName} (guardMode=${result.guardMode})`,
    `Device:    ${result.serial}`,
    `Status:    ${statusLabel}`,
  ];

  if (result.drifts.length > 0) {
    lines.push("Drifts:");
    for (const drift of result.drifts) {
      lines.push(`  - [${drift.kind}] ${drift.target}: ${drift.message}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export async function handleDebloat({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const catalog = await loadUadCatalog(deps.dataDir, deps.env);
  const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
  if (deps.dataDir !== undefined) {
    storeOptions.dataDir = deps.dataDir;
  }
  if (deps.env !== undefined) {
    storeOptions.env = deps.env;
  }
  const store = new HistoryStore(storeOptions);

  const debloatOptions: {
    serial?: string;
    dryRun: boolean;
    includeAdvanced: boolean;
    action?: DebloatAction;
    packages?: readonly string[];
    env?: NodeJS.ProcessEnv;
  } = {
    dryRun: parsed.debloatApply !== true,
    includeAdvanced: parsed.debloatIncludeAdvanced === true,
  };
  if (parsed.deviceSerial !== undefined) {
    debloatOptions.serial = parsed.deviceSerial;
  }
  if (parsed.debloatAction !== undefined) {
    debloatOptions.action = parsed.debloatAction;
  }
  if (parsed.debloatPackages !== undefined) {
    debloatOptions.packages = parsed.debloatPackages;
  }
  if (deps.env !== undefined) {
    debloatOptions.env = deps.env;
  }

  const transport = createTransport();
  const result = await runDebloat(
    transport,
    catalog,
    store,
    debloatOptions as RunDebloatOptions,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatDebloatText(result),
    stderr: "",
  };
}

export async function handleApply({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const profile = await loadProfile(parsed.positionalArg ?? "");
  const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
  if (deps.dataDir !== undefined) {
    storeOptions.dataDir = deps.dataDir;
  }
  if (deps.env !== undefined) {
    storeOptions.env = deps.env;
  }
  const store = new HistoryStore(storeOptions);

  const applyOptions: { serial?: string; dryRun: boolean; env?: NodeJS.ProcessEnv } = {
    dryRun: parsed.profileDryRun === true,
  };
  if (parsed.deviceSerial !== undefined) {
    applyOptions.serial = parsed.deviceSerial;
  }
  if (deps.env !== undefined) {
    applyOptions.env = deps.env;
  }

  const transport = createTransport();
  const result = await applyProfile(
    transport,
    profile,
    store,
    applyOptions as ApplyProfileOptions,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatApplyProfileText(result),
    stderr: "",
  };
}

export async function handleVerify({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const profile = await loadProfile(parsed.positionalArg ?? "");
  const verifyOptions: { serial?: string; env?: NodeJS.ProcessEnv } = {};
  if (parsed.deviceSerial !== undefined) {
    verifyOptions.serial = parsed.deviceSerial;
  }
  if (deps.env !== undefined) {
    verifyOptions.env = deps.env;
  }

  const transport = createTransport();
  const result = await verifyProfile(
    transport,
    profile,
    verifyOptions as VerifyProfileOptions,
  );
  return {
    exitCode: result.compliant ? 0 : 1,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatVerifyProfileText(result),
    stderr: "",
  };
}

export async function handleUndo({
  parsed, deps, createTransport,
}: CommandContext): Promise<CliResult> {
  const transport = createTransport();
  const storeOptions: { dataDir?: string; env?: NodeJS.ProcessEnv } = {};
  if (deps.dataDir !== undefined) {
    storeOptions.dataDir = deps.dataDir;
  }
  if (deps.env !== undefined) {
    storeOptions.env = deps.env;
  }
  const store = new HistoryStore(storeOptions);
  const result = await undoHistory(
    transport,
    store,
    parsed.positionalArg ?? "",
    parsed.deviceSerial,
    deps.env,
  );
  return {
    exitCode: 0,
    stdout: parsed.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatUndoText(result),
    stderr: "",
  };
}
