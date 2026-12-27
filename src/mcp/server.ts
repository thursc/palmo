import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { getPackageVersion } from "../core/version.js";
import { PALMO_MCP_SERVER_NAME, type PalmoMcpServerDeps } from "./contract.js";
import { McpLifecycle } from "./lifecycle.js";
import { createToolRegistry } from "./registry.js";
import { McpResources } from "./resources.js";
import { registerAppTools } from "./tools/apps.js";
import { registerDebloatAndProfileTools } from "./tools/debloat-profiles.js";
import { registerDeviceTools } from "./tools/device.js";
import { registerStorageTool } from "./tools/storage.js";
import { registerUiTools } from "./tools/ui.js";
import { registerUndoTool } from "./tools/undo.js";

export {
  PALMO_MCP_SERVER_NAME,
  PALMO_MCP_TOOL_NAMES,
  type PalmoMcpServerDeps,
  type PalmoMcpToolName,
} from "./contract.js";
export { formatMcpErrorResult, toPalmoErrorEnvelope } from "./results.js";

export function createPalmoMcpServer(deps: PalmoMcpServerDeps = {}): McpServer {
  const version = deps.version ?? getPackageVersion();
  const mcpServer = new McpServer(
    {
      name: PALMO_MCP_SERVER_NAME,
      version,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  const resources = new McpResources(deps);
  const lifecycle = new McpLifecycle(resources);
  const registry = createToolRegistry(mcpServer, resources, lifecycle);

  // Registration order is the tools/list order.
  registerDeviceTools(registry.register, resources);
  registerAppTools(registry.register, resources);
  registerDebloatAndProfileTools(registry.register, resources);
  registerStorageTool(registry.register, resources);
  registerUndoTool(registry.register, resources);
  registerUiTools(registry.register, resources);

  registry.installCallHandler();
  lifecycle.installShutdownHooks(mcpServer);

  return mcpServer;
}
