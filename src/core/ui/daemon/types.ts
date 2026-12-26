import type { AdbTransport } from "../../adb/transport.js";
import type { UiDaemonSession } from "./session.js";

export const UI_DAEMON_REMOTE_PATH = "/data/local/tmp/palmo-ui-daemon.dex";
export const UI_DAEMON_MAIN_CLASS = "dev.palmo.UiDaemon";
export const DEFAULT_UI_DAEMON_TIMEOUT_MS = 3_000;
export const DEFAULT_UI_DAEMON_PUSH_TIMEOUT_MS = 10_000;
export const DEFAULT_UI_DAEMON_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_UI_SETTLE_TIMEOUT_MS = 2_500;
export const DEFAULT_LAUNCH_SETTLE_TIMEOUT_MS = 5_000;
export const DEFAULT_UI_SETTLE_QUIET_MS = 180;
export const MIN_UI_SETTLE_QUIET_MS = 50;
export const MAX_UI_SETTLE_QUIET_MS = 1_000;
export const MAX_UI_SETTLE_TIMEOUT_MS = 10_000;
export const MAX_UI_DAEMON_DEX_BYTES = 4 * 1024 * 1024;
export const MAX_UI_DAEMON_LINE_BYTES = 4 * 1024 * 1024;
export const UI_DAEMON_MODES = ["auto", "on", "off"] as const;

export type UiDaemonMode = (typeof UI_DAEMON_MODES)[number];

export interface UiDaemonNode {
  readonly class: string;
  readonly text: string;
  readonly contentDesc: string;
  readonly errorText?: string;
  readonly paneTitle?: string;
  readonly heading?: boolean;
  readonly resourceId: string;
  readonly package?: string;
  readonly bounds: readonly [number, number, number, number];
  readonly clickable: boolean;
  readonly longClickable?: boolean;
  readonly scrollable: boolean;
  readonly editable?: boolean;
  readonly focused: boolean;
  readonly enabled: boolean;
  readonly selected?: boolean;
  readonly password: boolean;
  readonly checkable: boolean;
  readonly checked: boolean;
  readonly visible?: boolean;
}

export interface UiDaemonPingResponse {
  readonly ok: true;
  readonly op: "ping";
  readonly id?: number;
  readonly protocolVersion?: number;
  readonly supportsSmartSettle?: boolean;
  readonly sdkInt?: number;
  readonly events?: boolean;
  readonly clearCacheMode?: string;
  readonly elapsedMs: number;
}

export interface UiDaemonWindowResponse {
  readonly ok: true;
  readonly op: "window";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly elapsedMs: number;
}

export interface UiDaemonMetrics {
  readonly interactiveNodes?: number;
  readonly textNodes?: number;
  readonly loadingIndicators?: number;
}

export const SETTLE_REASONS = [
  "settled", "package_mismatch", "loading_timeout", "empty_timeout", "events_disabled", "timeout",
] as const;

export interface UiDaemonTreeResponse extends UiDaemonMetrics {
  readonly ok: true;
  readonly op: "tree";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly truncated?: boolean;
  readonly elapsedMs: number;
  readonly nodes: readonly UiDaemonNode[];
}

export interface UiDaemonWaitSettleResponse extends UiDaemonMetrics {
  readonly settleReason?: (typeof SETTLE_REASONS)[number];
  readonly ok: true;
  readonly op: "wait_settle";
  readonly id?: number;
  readonly package: string;
  readonly activity: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly truncated?: boolean;
  readonly settled?: boolean;
  readonly timedOut?: boolean;
  readonly eventsEnabled?: boolean;
  readonly elapsedMs: number;
  readonly nodes: readonly UiDaemonNode[];
}

export type UiDaemonTreeLike = UiDaemonTreeResponse | UiDaemonWaitSettleResponse;

export interface UiDaemonProcessLike {
  readonly stdin: {
    write(chunk: Uint8Array): Promise<void>;
    close(): Promise<void>;
  };
  readonly stdout: {
    getReader(): {
      read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
      cancel(reason?: unknown): Promise<void>;
      releaseLock(): void;
    };
  };
  readonly stderr?: {
    getReader(): {
      read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
      cancel(reason?: unknown): Promise<void>;
      releaseLock(): void;
    };
  };
  readonly exited: Promise<number | null>;
  kill(): Promise<void> | void;
  closeAdb?: () => Promise<void>;
}

export interface UiDaemonSessionInit {
  readonly serial: string;
  readonly process: UiDaemonProcessLike;
  readonly defaultTimeoutMs?: number;
  readonly maxLineBytes?: number;
}

export interface UiDaemonSessionFactoryOptions {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly remotePath: string;
  readonly command: string;
  readonly timeoutMs: number;
}

export type UiDaemonSessionFactory = (
  options: UiDaemonSessionFactoryOptions,
) => Promise<UiDaemonSession>;

export interface UiDaemonManagerOptions {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly mode?: UiDaemonMode;
  readonly dexPath?: string;
  readonly expectedSha256?: string;
  readonly dataDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultTimeoutMs?: number;
  readonly pushTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly sessionFactory?: UiDaemonSessionFactory;
  readonly pushDex?: (
    transport: AdbTransport,
    serial: string,
    localPath: string,
    sha256: string,
    remotePath: string,
    timeoutMs: number,
  ) => Promise<void>;
}

export interface VerifiedUiDaemonDex {
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly expectedSha256: string | null;
}
