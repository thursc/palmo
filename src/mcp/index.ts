#!/usr/bin/env node

import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import {
  createPalmoMcpServer,
  toPalmoErrorEnvelope,
  type PalmoMcpServerDeps,
} from "./server.js";

export interface RunStdioMcpServerOptions extends PalmoMcpServerDeps {
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly registerSignals?: boolean;
}

function extractServerDeps(options: RunStdioMcpServerOptions): PalmoMcpServerDeps {
  const deps: {
    transport?: PalmoMcpServerDeps["transport"];
    createTransport?: PalmoMcpServerDeps["createTransport"];
    scrcpyManager?: PalmoMcpServerDeps["scrcpyManager"];
    createScrcpyManager?: PalmoMcpServerDeps["createScrcpyManager"];
    dataDir?: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    version?: string;
  } = {};

  if (options.transport !== undefined) {
    deps.transport = options.transport;
  }
  if (options.createTransport !== undefined) {
    deps.createTransport = options.createTransport;
  }
  if (options.scrcpyManager !== undefined) {
    deps.scrcpyManager = options.scrcpyManager;
  }
  if (options.createScrcpyManager !== undefined) {
    deps.createScrcpyManager = options.createScrcpyManager;
  }
  if (options.dataDir !== undefined) {
    deps.dataDir = options.dataDir;
  }
  if (options.env !== undefined) {
    deps.env = options.env;
  }
  if (options.fetchImpl !== undefined) {
    deps.fetchImpl = options.fetchImpl;
  }
  if (options.version !== undefined) {
    deps.version = options.version;
  }

  return deps as PalmoMcpServerDeps;
}

export async function runStdioMcpServer(
  options: RunStdioMcpServerOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const registerSignals = options.registerSignals ?? true;

  const mcpServer = createPalmoMcpServer(extractServerDeps(options));
  const stdioTransport = new StdioServerTransport(stdin, stdout);

  let resolveDone: (() => void) | undefined;
  const donePromise = new Promise<void>((resolvePromise) => {
    resolveDone = resolvePromise;
  });

  let shutdownPromise: Promise<void> | undefined;

  const handleShutdown = (): void => {
    void shutdown();
  };

  const cleanupListeners = (): void => {
    stdin.off("end", handleShutdown);
    stdin.off("close", handleShutdown);
    if (registerSignals) {
      process.off("SIGINT", handleShutdown);
      process.off("SIGTERM", handleShutdown);
    }
  };

  const shutdown = (): Promise<void> => {
    if (shutdownPromise !== undefined) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      cleanupListeners();
      try {
        await mcpServer.close().catch(() => undefined);
      } finally {
        resolveDone?.();
      }
    })();
    return shutdownPromise;
  };

  const previousOnClose = mcpServer.server.onclose;
  mcpServer.server.onclose = () => {
    previousOnClose?.();
    void shutdown();
  };

  stdin.once("end", handleShutdown);
  stdin.once("close", handleShutdown);
  if (registerSignals) {
    process.once("SIGINT", handleShutdown);
    process.once("SIGTERM", handleShutdown);
  }

  try {
    await mcpServer.connect(stdioTransport);
  } catch (error) {
    cleanupListeners();
    await mcpServer.close().catch(() => undefined);
    throw error;
  }

  if (stdin.readableEnded || stdin.destroyed) {
    await shutdown();
    return;
  }

  await donePromise;
}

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

if (isExecutedDirectly()) {
  void runStdioMcpServer().catch((error: unknown) => {
    const envelope = toPalmoErrorEnvelope(error);
    process.stderr.write(`Error [${envelope.code}]: ${envelope.message}\n`);
    process.exitCode = 1;
  });
}
