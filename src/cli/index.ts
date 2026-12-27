#!/usr/bin/env node

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./run.js";

export { getPackageVersion as getCliVersion } from "../core/version.js";
export { formatHelpText } from "./help.js";
export type { CliResult, CliDependencies } from "./types.js";
export {
  MAX_ACT_ACTIONS_BYTES,
  readStdinUtf8,
  readActionsFileUtf8,
  type StdinLikeStream,
  type ActionsFileFsOps,
} from "./actions-input.js";
export { runCli };

function normalizePath(filePath: string): string {
  const real = realpathSync.native(filePath);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry.length === 0) {
    return false;
  }

  const resolvedEntry = resolve(entry);
  if (!existsSync(resolvedEntry)) {
    return false;
  }

  return normalizePath(fileURLToPath(import.meta.url)) === normalizePath(resolvedEntry);
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout.length > 0) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr.length > 0) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}

if (isExecutedDirectly()) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error [INTERNAL_ERROR]: ${message}\n`);
    process.exitCode = 1;
  });
}
