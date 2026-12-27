import { undoHistory } from "../../core/history/history.js";
import type { RegisterPalmoTool } from "../contract.js";
import { buildHistoryStore } from "../helpers.js";
import { invalidatingSnapshots, type McpResources } from "../resources.js";
import { formatJsonResult } from "../results.js";
import { UndoInputSchema } from "../schemas/apps-profiles.js";
import { MUTATING_ANNOTATIONS } from "../schemas/common.js";

export function registerUndoTool(
  register: RegisterPalmoTool,
  resources: McpResources,
): void {
  register({
    name: "undo",
    description:
      "Undo history in reverse: packages, settings, appops, standby buckets, batteryWhitelist (Doze), trash/move.",
    schema: UndoInputSchema,
    annotations: MUTATING_ANNOTATIONS,
    execute: async (args) => {
      const store = buildHistoryStore(resources.deps);
      const result = await invalidatingSnapshots(resources, args.device, async () =>
        undoHistory(
          resources.getTransport(),
          store,
          args.historyId,
          args.device,
          resources.deps.env,
        ));
      return formatJsonResult(result);
    },
  });
}
