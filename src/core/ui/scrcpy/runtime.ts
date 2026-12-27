import {
  execFile,
  type ChildProcess,
  type ExecFileOptionsWithBufferEncoding,
} from "node:child_process";
import { PalmoError } from "../../types.js";
import type { ExecFileCallback } from "./types.js";

export const CLOSE_TIMEOUT_MS = 3_000;

export function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  if ("code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

export function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptionsWithBufferEncoding,
  callback: ExecFileCallback,
): ChildProcess {
  return execFile(file, [...args], options, callback);
}

export async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, ms);
  });
}

export function settleWithinTimeout(
  operation: () => Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolveDone) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolveDone(false);
      }
    }, Math.max(1, timeoutMs));
    timer.unref();

    const finish = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveDone(true);
      }
    };

    Promise.resolve()
      .then(() => operation())
      .then(finish, finish);
  });
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => PalmoError,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(onTimeout());
    }, Math.max(1, timeoutMs));
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
