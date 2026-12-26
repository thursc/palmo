import type { PalmoError } from "../../types.js";

export const CLOSE_TIMEOUT_MS = 2_000;

export function settleWithinTimeout(
  operation: () => Promise<unknown> | unknown,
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

export function withTimeout<T>(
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

  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}
