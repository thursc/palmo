import { PalmoError } from "../../types.js";
import type { ShellBinaryResult, AdbSessionLike } from "./types.js";
import { isServerUnavailableError } from "./errors.js";
import {
  type OutputBudget,
  readStreamWithLimit,
  readBinaryStreamWithLimit,
  waitOrAbort,
} from "./streams.js";
import type { AdbSessions } from "./sessions.js";

export async function execShellBinaryAttempt(
  sessions: AdbSessions,
  serial: string,
  commandString: string,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<ShellBinaryResult> {
  const abortController = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    if (!budget.truncated) {
      timedOut = true;
      abortController.abort(new Error("Shell binary command timed out"));
    }
  }, timeoutMs);

  const budget: OutputBudget = {
    remaining: maxOutputBytes,
    truncated: false,
    onLimitReached: () => {
      clearTimeout(timer);
      abortController.abort(new Error("Shell binary output exceeded maxOutputBytes"));
    },
  };

  let adb: AdbSessionLike | undefined;

  try {
    adb = await sessions.getOrCreateSession(serial, abortController.signal, timeoutMs);
    sessions.assertActiveSession(serial, adb);

    const shellProtocol = adb.subprocess.shellProtocol;
    if (shellProtocol?.isSupported) {
      // shell,v2,raw preserves raw binary stdout without PTY CRLF translation.
      const spawnPromise = shellProtocol.spawn([commandString], abortController.signal);
      void spawnPromise.then(
        (lateProc) => {
          if (abortController.signal.aborted) {
            void Promise.resolve(lateProc.kill()).catch(() => undefined);
          }
        },
        () => undefined,
      );

      const spawned = await waitOrAbort(spawnPromise, abortController.signal);
      if (!spawned.settled) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }

      const proc = spawned.value;
      const onAbort = (): void => {
        void Promise.resolve(proc.kill()).catch(() => undefined);
      };
      abortController.signal.addEventListener("abort", onAbort, { once: true });
      void proc.exited.catch(() => undefined);

      const stdoutPromise = readBinaryStreamWithLimit(
        proc.stdout,
        budget,
        abortController.signal,
      );
      const stderrPromise = readStreamWithLimit(
        proc.stderr,
        budget,
        abortController.signal,
      );
      const exitPromise = waitOrAbort(proc.exited, abortController.signal);
      void stdoutPromise.catch(() => undefined);
      void stderrPromise.catch(() => undefined);
      void exitPromise.catch(() => undefined);

      try {
        const [stdout, stderr, exitResult] = await Promise.all([
          stdoutPromise,
          stderrPromise,
          exitPromise,
        ]);

        if (timedOut) {
          throw new PalmoError({
            code: "SHELL_TIMEOUT",
            message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
            retryable: true,
          });
        }

        return {
          stdout,
          stderr,
          exitCode: exitResult.settled ? exitResult.value : null,
          truncated: budget.truncated,
        };
      } catch (error) {
        if (!abortController.signal.aborted) {
          abortController.abort(error);
        }
        void Promise.resolve(proc.kill()).catch(() => undefined);
        await Promise.allSettled([stdoutPromise, stderrPromise, exitPromise]);
        throw error;
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
      }
    }

    // noneProtocol uses ADB `exec:` (exec-out), preserving raw binary bytes without PTY CRLF translation.
    const spawnPromise = adb.subprocess.noneProtocol.spawn(
      [commandString],
      abortController.signal,
    );
    void spawnPromise.then(
      (lateProc) => {
        if (abortController.signal.aborted) {
          void Promise.resolve(lateProc.kill()).catch(() => undefined);
        }
      },
      () => undefined,
    );

    const spawned = await waitOrAbort(spawnPromise, abortController.signal);
    if (!spawned.settled) {
      throw new PalmoError({
        code: "SHELL_TIMEOUT",
        message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
        retryable: true,
      });
    }

    const proc = spawned.value;
    const onAbort = (): void => {
      void Promise.resolve(proc.kill()).catch(() => undefined);
    };
    abortController.signal.addEventListener("abort", onAbort, { once: true });
    void proc.exited.catch(() => undefined);

    const stdoutPromise = readBinaryStreamWithLimit(
      proc.output,
      budget,
      abortController.signal,
    );
    const exitPromise = waitOrAbort(proc.exited, abortController.signal);
    void stdoutPromise.catch(() => undefined);
    void exitPromise.catch(() => undefined);

    try {
      const [stdout] = await Promise.all([stdoutPromise, exitPromise]);

      if (timedOut) {
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
          retryable: true,
        });
      }

      return {
        stdout,
        stderr: "",
        exitCode: null,
        truncated: budget.truncated,
      };
    } catch (error) {
      if (!abortController.signal.aborted) {
        abortController.abort(error);
      }
      void Promise.resolve(proc.kill()).catch(() => undefined);
      await Promise.allSettled([stdoutPromise, exitPromise]);
      throw error;
    } finally {
      abortController.signal.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    if (adb !== undefined && isServerUnavailableError(error)) {
      await sessions.evictSession(serial, adb);
    }
    if (timedOut) {
      throw new PalmoError({
        code: "SHELL_TIMEOUT",
        message: `Shell command timed out after ${timeoutMs}ms on device "${serial}".`,
        retryable: true,
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
