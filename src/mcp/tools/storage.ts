import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { GuardMode } from "../../core/guard/guard.js";
import {
  analyzeStorage,
  formatBoundedStorageAnalyzeResult,
  listStorage,
  moveStorage,
  trashStorage,
} from "../../core/storage/storage.js";
import type { RegisterPalmoTool } from "../contract.js";
import { assertDisallowedFields, buildHistoryStore, omitUndefined } from "../helpers.js";
import { invalidatingSnapshots, type McpResources } from "../resources.js";
import { formatJsonResult, invalidArgumentsError } from "../results.js";
import { StorageManageInputSchema, type StorageManageArgs } from "../schemas/storage.js";

async function analyzeAction(
  resources: McpResources,
  args: StorageManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('storage_manage action="analyze"', {
    paths: args.paths,
    from: args.from,
    to: args.to,
    dryRun: args.dryRun,
    guardMode: args.guardMode,
  });
  const analyzeOpts = omitUndefined({
    serial: args.device,
    path: args.path,
    limit: args.limit,
    minSizeMb: args.minSizeMb,
    includeAndroid: args.includeAndroid,
    env: resources.deps.env,
  });
  const result = await analyzeStorage(resources.getTransport(), analyzeOpts);
  return formatJsonResult(formatBoundedStorageAnalyzeResult(result));
}

async function listAction(
  resources: McpResources,
  args: StorageManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('storage_manage action="list"', {
    paths: args.paths,
    from: args.from,
    to: args.to,
    dryRun: args.dryRun,
    guardMode: args.guardMode,
    minSizeMb: args.minSizeMb,
    includeAndroid: args.includeAndroid,
  });
  const listOpts = omitUndefined({
    serial: args.device,
    path: args.path,
    limit: args.limit,
    env: resources.deps.env,
  });
  const result = await listStorage(resources.getTransport(), listOpts);
  return formatJsonResult(result);
}

/** Options shared by the reversible mutations: preview by default, strict guard. */
function mutationOptions(resources: McpResources, args: StorageManageArgs) {
  const guardMode: GuardMode = args.guardMode ?? "strict";
  return omitUndefined({
    serial: args.device,
    dryRun: args.dryRun ?? true,
    guardMode,
    env: resources.deps.env,
  });
}

async function runMutation<TResult extends { readonly serial: string }>(
  resources: McpResources,
  args: StorageManageArgs,
  operation: () => Promise<TResult>,
): Promise<CallToolResult> {
  const result = (args.dryRun ?? true)
    ? await operation()
    : await invalidatingSnapshots(resources, args.device, operation);
  return formatJsonResult(result);
}

async function trashAction(
  resources: McpResources,
  args: StorageManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('storage_manage action="trash"', {
    path: args.path,
    from: args.from,
    to: args.to,
    limit: args.limit,
    minSizeMb: args.minSizeMb,
    includeAndroid: args.includeAndroid,
  });
  const { paths } = args;
  if (paths === undefined) {
    throw invalidArgumentsError(
      'Parameter "paths" is required when storage_manage action="trash".',
    );
  }
  const store = buildHistoryStore(resources.deps);
  const trashOpts = { paths, ...mutationOptions(resources, args) };
  return runMutation(resources, args, async () =>
    trashStorage(resources.getTransport(), store, trashOpts));
}

async function moveAction(
  resources: McpResources,
  args: StorageManageArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('storage_manage action="move"', {
    path: args.path,
    paths: args.paths,
    limit: args.limit,
    minSizeMb: args.minSizeMb,
    includeAndroid: args.includeAndroid,
  });
  const { from, to } = args;
  if (from === undefined || to === undefined) {
    throw invalidArgumentsError(
      'Parameters "from" and "to" are required when storage_manage action="move".',
    );
  }
  const store = buildHistoryStore(resources.deps);
  const moveOpts = { from, to, ...mutationOptions(resources, args) };
  return runMutation(resources, args, async () =>
    moveStorage(resources.getTransport(), store, moveOpts));
}

const STORAGE_ACTIONS = {
  analyze: analyzeAction,
  list: listAction,
  trash: trashAction,
  move: moveAction,
} satisfies Record<StorageManageArgs["action"], unknown>;

export function registerStorageTool(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  register({
    name: "storage_manage",
    description:
      "Inspect /sdcard or trash/move reversibly with strict guards. Set dryRun=false to commit.",
    schema: StorageManageInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    execute: async (args) => STORAGE_ACTIONS[args.action](resources, args),
  });
}
