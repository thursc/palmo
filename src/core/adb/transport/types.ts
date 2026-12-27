import type {
  AdbServerClient,
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
  AdbSyncWriteOptions,
} from "@yume-chan/adb";

export type AdbDeviceState = "device" | "unauthorized" | "offline";

export interface AdbDeviceSummary {
  readonly serial: string;
  readonly state: AdbDeviceState;
  readonly product?: string;
  readonly model?: string;
  readonly device?: string;
  readonly transportId?: string;
}

export interface ShellExecOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly allowConcurrent?: boolean;
  /** Concurrent reads may borrow the persistent channel only while idle. */
  readonly preferPersistent?: boolean;
}

export interface ShellExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface ShellBinaryResult {
  readonly stdout: Uint8Array;
  readonly stderr?: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
}

export interface InstallApkOptions {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export interface AdbSyncLike {
  write(options: AdbSyncWriteOptions): Promise<void>;
  dispose(): Promise<void>;
}

export interface AdbTransport {
  listDevices(): Promise<readonly AdbDeviceSummary[]>;
  shell(
    serial: string,
    command: string | readonly string[],
    options?: ShellExecOptions,
  ): Promise<ShellExecResult>;
  shellBinary?(
    serial: string,
    command: string | readonly string[],
    options?: ShellExecOptions,
  ): Promise<ShellBinaryResult>;
  getDeviceProps(
    serial: string,
    keys: readonly string[],
    options?: { readonly allowConcurrent?: boolean },
  ): Promise<Record<string, string>>;
  enqueue<T>(serial: string, task: () => Promise<T>): Promise<T>;
  installApk?(
    serial: string,
    apkPath: string,
    options?: InstallApkOptions,
  ): Promise<ShellExecResult>;
  openAdbSession?(
    serial: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<AdbSessionLike>;
  close?(): Promise<void>;
}

export interface AdbSessionLike {
  readonly disconnected: Promise<void>;
  readonly subprocess: {
    readonly shellProtocol:
      | {
          readonly isSupported: boolean;
          spawn(
            command: string | readonly string[],
            signal?: AbortSignal,
          ): Promise<AdbShellProtocolProcess>;
        }
      | undefined;
    readonly noneProtocol: {
      spawn(
        command: string | readonly string[],
        signal?: AbortSignal,
      ): Promise<AdbNoneProtocolProcess>;
    };
  };
  sync?(): Promise<AdbSyncLike>;
  close(): Promise<void>;
}

export interface AdbServerClientLike {
  getDevices(
    includeStates?: readonly AdbServerClient.ConnectionState[],
  ): Promise<AdbServerClient.Device[]>;
  createAdb(device: AdbServerClient.DeviceSelector): Promise<AdbSessionLike>;
}

export interface TangoAdbTransportOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly host?: string;
  readonly port?: number;
  readonly adbPath?: string;
  readonly bootstrapTimeoutMs?: number;
  readonly listDevicesTimeoutMs?: number;
  readonly defaultShellTimeoutMs?: number;
  readonly persistentShell?: boolean;
  readonly defaultMaxOutputBytes?: number;
  readonly connector?: AdbServerClient.ServerConnector;
  readonly client?: AdbServerClientLike;
  readonly startServer?: (adbBin: string, timeoutMs: number) => Promise<void>;
}

export interface SerialQueueEnqueueOptions {
  readonly concurrent?: boolean;
}
