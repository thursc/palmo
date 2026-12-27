import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import { PalmoError } from "../core/types.js";
import type { RegisteredPalmoTool, RegisterPalmoTool } from "./contract.js";
import type { McpLifecycle } from "./lifecycle.js";
import type { McpResources } from "./resources.js";
import {
  formatMcpErrorResult,
  formatZodIssues,
  invalidArgumentsError,
  serverClosedError,
} from "./results.js";

interface ToolEntry {
  readonly schema: z.ZodType<unknown>;
  readonly execute: (args: unknown) => Promise<CallToolResult>;
}

export interface ToolRegistry {
  readonly register: RegisterPalmoTool;
  /** Call after every tool is registered: replaces the SDK tools/call handler. */
  readonly installCallHandler: () => void;
}

export function createToolRegistry(
  mcpServer: McpServer,
  resources: McpResources,
  lifecycle: McpLifecycle,
): ToolRegistry {
  const entries = new Map<string, ToolEntry>();

  function register<TArgs>(tool: RegisteredPalmoTool<TArgs>): void {
    const safeExecute = async (args: TArgs): Promise<CallToolResult> => {
      try {
        return await tool.execute(args);
      } catch (error) {
        return formatMcpErrorResult(error);
      }
    };

    mcpServer.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
        annotations: tool.annotations,
      },
      async (args) => lifecycle.trackToolExecution(() => safeExecute(args as TArgs)),
    );

    entries.set(tool.name, {
      schema: tool.schema,
      execute: (args) => safeExecute(args as TArgs),
    });
  }

  // Enforce structured Palmo JSON error envelopes for every tools/call failure,
  // including unknown tools and Zod input validation failures.
  function installCallHandler(): void {
    mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      if (resources.isClosed()) {
        return formatMcpErrorResult(serverClosedError());
      }

      const toolName = request.params.name;
      const entry = entries.get(toolName);
      if (entry === undefined) {
        return formatMcpErrorResult(
          new PalmoError({
            code: "TOOL_NOT_FOUND",
            message: `Unknown Palmo MCP tool "${toolName}".`,
            retryable: false,
          }),
        );
      }

      const parsed = entry.schema.safeParse(request.params.arguments ?? {});
      if (!parsed.success) {
        const issues = formatZodIssues(parsed.error);
        return formatMcpErrorResult(
          invalidArgumentsError(`Invalid arguments for "${toolName}": ${issues}`),
        );
      }

      return lifecycle.trackToolExecution(() => entry.execute(parsed.data));
    });
  }

  return { register, installCallHandler };
}
