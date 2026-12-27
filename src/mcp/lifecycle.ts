import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { McpResources, ResourceCloser } from "./resources.js";
import { formatMcpErrorResult, serverClosedError, toPalmoErrorEnvelope } from "./results.js";

const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;

function reportTransportCloseFailure(error: unknown): void {
  const envelope = toPalmoErrorEnvelope(error);
  process.stderr.write(`Warning [TRANSPORT_CLOSE_FAILED]: ${envelope.message}\n`);
}

async function runCloser(closer: ResourceCloser): Promise<void> {
  await Promise.resolve()
    .then(closer)
    .catch(reportTransportCloseFailure);
}

// Resolves true if the drain timed out while calls were still pending.
function drainCalls(pending: readonly Promise<unknown>[]): Promise<boolean> {
  return new Promise<boolean>((resolveDrain) => {
    let settled = false;
    const settle = (timedOut: boolean): void => {
      if (!settled) {
        settled = true;
        resolveDrain(timedOut);
      }
    };
    const timer = setTimeout(() => settle(true), SHUTDOWN_DRAIN_TIMEOUT_MS);
    timer.unref();

    void Promise.allSettled(pending).then(() => {
      clearTimeout(timer);
      settle(false);
    });
  });
}

/** Tracks in-flight tool calls and closes server resources exactly once. */
export class McpLifecycle {
  private readonly resources: McpResources;
  private readonly inFlightCalls = new Set<Promise<unknown>>();
  private drainPromise: Promise<boolean> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(resources: McpResources) {
    this.resources = resources;
  }

  async trackToolExecution(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
    if (this.resources.isClosed()) {
      return formatMcpErrorResult(serverClosedError());
    }

    const execution = run();
    const tracked: Promise<unknown> = execution
      .catch(() => undefined)
      .finally(() => {
        this.inFlightCalls.delete(tracked);
      });
    this.inFlightCalls.add(tracked);
    return execution;
  }

  installShutdownHooks(mcpServer: McpServer): void {
    const originalClose = mcpServer.close.bind(mcpServer);
    mcpServer.close = async (): Promise<void> => {
      this.resources.markClosed();
      try {
        await this.waitForInFlightCalls();
        await originalClose();
      } finally {
        await this.closeResources();
      }
    };

    mcpServer.server.onclose = () => {
      this.resources.markClosed();
      void this.closeResources();
    };
  }

  private waitForInFlightCalls(): Promise<boolean> {
    this.drainPromise ??=
      this.inFlightCalls.size === 0
        ? Promise.resolve(false)
        : drainCalls([...this.inFlightCalls]);
    return this.drainPromise;
  }

  private closeResources(): Promise<void> {
    this.closePromise ??= this.drainAndClose();
    return this.closePromise;
  }

  private async drainAndClose(): Promise<void> {
    const pendingBeforeDrain = [...this.inFlightCalls];
    const timedOut = await this.waitForInFlightCalls();
    this.resources.snapshotCache.close();

    const detachers = [
      () => this.resources.detachUiDaemonCloser(),
      () => this.resources.detachScrcpyCloser(),
      () => this.resources.detachTransportCloser(),
    ];
    const closers: ResourceCloser[] = [];
    for (const detach of detachers) {
      const closer = detach();
      if (closer !== undefined) {
        closers.push(closer);
        await runCloser(closer);
      }
    }

    // If any call timed out during drain and finishes later, close once more
    // so any late scrcpy, UI daemon, or ADB session opened during shutdown cannot leak.
    if (timedOut && pendingBeforeDrain.length > 0) {
      void this.closeAgainAfter(pendingBeforeDrain, closers);
    }
  }

  private async closeAgainAfter(
    pending: readonly Promise<unknown>[],
    closers: readonly ResourceCloser[],
  ): Promise<void> {
    await Promise.allSettled(pending);
    this.resources.snapshotCache.close();
    for (const closer of closers) {
      await runCloser(closer);
    }
  }
}
