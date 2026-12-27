import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import { runDebloat } from "../../core/apps/debloat.js";
import { loadUadCatalog, syncUadCatalog } from "../../core/apps/uad.js";
import { applyProfile, loadProfile, verifyProfile } from "../../core/profiles/profiles.js";
import type { RegisterPalmoTool } from "../contract.js";
import { assertDisallowedFields, buildHistoryStore, omitUndefined } from "../helpers.js";
import { invalidatingSnapshots, type McpResources } from "../resources.js";
import { formatJsonResult } from "../results.js";
import { DebloatInputSchema, ProfileApplyInputSchema } from "../schemas/apps-profiles.js";

type DebloatArgs = z.infer<typeof DebloatInputSchema>;
type ProfileApplyArgs = z.infer<typeof ProfileApplyInputSchema>;

async function syncCatalog(
  resources: McpResources,
  args: DebloatArgs,
): Promise<CallToolResult> {
  assertDisallowedFields('debloat action="sync"', {
    device: args.device,
    includeAdvanced: args.includeAdvanced,
    mode: args.mode,
    packages: args.packages,
  });
  const { dataDir, env, fetchImpl } = resources.deps;
  const result = await syncUadCatalog(dataDir, omitUndefined({ fetchImpl, env }));
  return formatJsonResult(result);
}

async function executeDebloat(
  resources: McpResources,
  args: DebloatArgs,
): Promise<CallToolResult> {
  if (args.action === "sync") {
    return syncCatalog(resources, args);
  }

  const { deps } = resources;
  const catalog = await loadUadCatalog(deps.dataDir, deps.env);
  const store = buildHistoryStore(deps);
  const dryRun = args.action !== "apply";
  const debloatOpts = omitUndefined({
    serial: args.device,
    dryRun,
    includeAdvanced: args.includeAdvanced === true,
    action: args.mode,
    packages: args.packages,
    env: deps.env,
  });

  const run = async () =>
    runDebloat(resources.getTransport(), catalog, store, debloatOpts);
  const result = dryRun
    ? await run()
    : await invalidatingSnapshots(resources, args.device, run);
  return formatJsonResult(result);
}

async function executeProfile(
  resources: McpResources,
  args: ProfileApplyArgs,
): Promise<CallToolResult> {
  const profile = await loadProfile(args.profilePath);
  const { deps } = resources;
  const target = { serial: args.device, env: deps.env };

  if (args.action === "verify") {
    const result = await verifyProfile(
      resources.getTransport(),
      profile,
      omitUndefined(target),
    );
    return formatJsonResult(result);
  }

  const store = buildHistoryStore(deps);
  const dryRun = args.action !== "apply";
  const applyOpts = omitUndefined({ ...target, dryRun });
  const run = async () =>
    applyProfile(resources.getTransport(), profile, store, applyOpts);
  const result = dryRun
    ? await run()
    : await invalidatingSnapshots(resources, args.device, run);
  return formatJsonResult(result);
}

export function registerDebloatAndProfileTools(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  register({
    name: "debloat",
    description:
      "Sync UAD-ng or preview/apply reversible debloat with anti-bootloop checks (Recommended by default).",
    schema: DebloatInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    execute: async (args) => executeDebloat(resources, args),
  });

  register({
    name: "profile_apply",
    description:
      "Manage profiles idempotently. Set guardMode in YAML only; supports appops, standbyBuckets and batteryWhitelist (Doze).",
    schema: ProfileApplyInputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    execute: async (args) => executeProfile(resources, args),
  });
}
