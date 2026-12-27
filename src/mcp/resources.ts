import {
  resolveDefaultDeviceSerial,
  TangoAdbTransport,
  type AdbTransport,
} from "../core/adb/transport.js";
import { ScrcpySessionManager } from "../core/ui/scrcpy.js";
import { UiSnapshotCache } from "../core/ui/snapshot.js";
import { UiDaemonManager } from "../core/ui/ui-daemon.js";
import type { PalmoMcpServerDeps } from "./contract.js";
import { omitUndefined } from "./helpers.js";
import { serverClosedError } from "./results.js";

export type ResourceCloser = () => unknown;

/** Lazily created device resources owned by one server instance. */
export class McpResources {
  readonly deps: PalmoMcpServerDeps;
  readonly snapshotCache: UiSnapshotCache;
  private closed = false;
  private transport: AdbTransport | undefined;
  private scrcpyManager: ScrcpySessionManager | undefined;
  private uiDaemonManager: UiDaemonManager | undefined;

  constructor(deps: PalmoMcpServerDeps) {
    this.deps = deps;
    this.transport = deps.transport;
    this.scrcpyManager = deps.scrcpyManager;
    this.uiDaemonManager = deps.uiDaemonManager;
    this.snapshotCache = deps.snapshotCache ?? new UiSnapshotCache();
  }

  isClosed(): boolean {
    return this.closed;
  }

  markClosed(): void {
    this.closed = true;
    this.snapshotCache.close();
  }

  invalidateSnapshotCache(serial?: string): void {
    const trimmed = serial?.trim();
    const target =
      trimmed !== undefined && trimmed.length > 0
        ? trimmed
        : resolveDefaultDeviceSerial(this.deps.env);
    if (target !== undefined) {
      this.snapshotCache.invalidate(target);
    } else {
      this.snapshotCache.clear();
    }
  }

  getTransport(): AdbTransport {
    this.assertOpen();
    this.transport ??=
      this.deps.createTransport !== undefined
        ? this.deps.createTransport()
        : new TangoAdbTransport();
    return this.transport;
  }

  getScrcpyManager(): ScrcpySessionManager {
    this.assertOpen();
    this.scrcpyManager ??=
      this.deps.createScrcpyManager !== undefined
        ? this.deps.createScrcpyManager()
        : new ScrcpySessionManager(this.managerOptions());
    return this.scrcpyManager;
  }

  getUiDaemonManager(): UiDaemonManager {
    this.assertOpen();
    this.uiDaemonManager ??=
      this.deps.createUiDaemonManager !== undefined
        ? this.deps.createUiDaemonManager()
        : new UiDaemonManager(this.managerOptions());
    return this.uiDaemonManager;
  }

  detachUiDaemonCloser(): ResourceCloser | undefined {
    const manager = this.uiDaemonManager;
    this.uiDaemonManager = undefined;
    return manager !== undefined ? () => manager.closeAll() : undefined;
  }

  detachScrcpyCloser(): ResourceCloser | undefined {
    const manager = this.scrcpyManager;
    this.scrcpyManager = undefined;
    return manager !== undefined ? () => manager.closeAll() : undefined;
  }

  detachTransportCloser(): ResourceCloser | undefined {
    const transport = this.transport;
    this.transport = undefined;
    const closeHandle = transport?.close?.bind(transport);
    return closeHandle !== undefined ? () => closeHandle() : undefined;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw serverClosedError();
    }
  }

  private managerOptions(): { dataDir?: string; env?: NodeJS.ProcessEnv } {
    return omitUndefined({ dataDir: this.deps.dataDir, env: this.deps.env });
  }
}

/** Runs a mutating operation and drops cached UI state for the affected device. */
export async function invalidatingSnapshots<TResult extends { readonly serial: string }>(
  resources: McpResources,
  device: string | undefined,
  operation: () => Promise<TResult>,
): Promise<TResult> {
  try {
    const result = await operation();
    resources.snapshotCache.invalidate(result.serial);
    return result;
  } catch (error) {
    resources.invalidateSnapshotCache(device);
    throw error;
  }
}
