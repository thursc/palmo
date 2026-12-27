import type { AdbShellProtocolProcess } from "@yume-chan/adb";
import { PalmoError } from "../../types.js";
import type { ShellExecResult, AdbSessionLike, AdbServerClientLike } from "./types.js";
import { isServerUnavailableError } from "./errors.js";
import { type OutputBudget, readStreamWithLimit, waitOrAbort } from "./streams.js";
import { PersistentShell } from "./persistent-shell.js";

interface PendingAdbSession {
  readonly promise: Promise<AdbSessionLike>;
  readonly closedController: AbortController;
  waiters: number;
  abandoned: boolean;
}

export class AdbSessions {
  readonly #client: AdbServerClientLike;
  readonly #shells = new Map<AdbSessionLike, PersistentShell>();
  readonly #busyShells = new WeakSet<AdbSessionLike>();
  readonly #adbSessions = new Map<string, AdbSessionLike>();
  readonly #pendingSessions = new Map<string, PendingAdbSession>();

  constructor(client: AdbServerClientLike) {
    this.#client = client;
  }

  async close(): Promise<void> {
    for (const pending of this.#pendingSessions.values()) {
      pending.abandoned = true;
      pending.closedController.abort();
    }
    this.#pendingSessions.clear();
    const sessions = [...this.#adbSessions.values()];
    this.#adbSessions.clear();
    for (const shell of this.#shells.values()) shell.close();
    await Promise.allSettled(sessions.map((session) => session.close()));
  }

  #removePending(serial: string, pending: PendingAdbSession): void {
    if (this.#pendingSessions.get(serial) === pending) {
      this.#pendingSessions.delete(serial);
    }
  }

  async getOrCreateSession(
    serial: string,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<AdbSessionLike> {
    const cached = this.#adbSessions.get(serial);
    if (cached !== undefined) {
      return cached;
    }
    if (signal.aborted) {
      throw new PalmoError({
        code: "SHELL_TIMEOUT",
        message: `Shell command timed out after ${timeoutMs}ms while opening ADB session for device "${serial}".`,
        retryable: true,
      });
    }

    let pending = this.#pendingSessions.get(serial);
    if (pending === undefined) {
      const sessionPromise = this.#client.createAdb({ serial });
      const createdPending: PendingAdbSession = {
        promise: sessionPromise,
        closedController: new AbortController(),
        waiters: 1,
        abandoned: false,
      };
      this.#pendingSessions.set(serial, createdPending);
      void sessionPromise.then(
        (session) => {
          this.#removePending(serial, createdPending);
          if (createdPending.abandoned || createdPending.waiters <= 0) {
            void session.close().catch(() => undefined);
            return;
          }
          this.#adbSessions.set(serial, session);
          const disconnected = (): void => {
            this.#shells.get(session)?.close();
            if (this.#adbSessions.get(serial) === session) this.#adbSessions.delete(serial);
          };
          void session.disconnected.then(disconnected, disconnected);
        },
        () => {
          this.#removePending(serial, createdPending);
        },
      );
      pending = createdPending;
    } else {
      pending.waiters += 1;
    }

    const combinedSignal = AbortSignal.any([signal, pending.closedController.signal]);
    try {
      const created = await waitOrAbort(pending.promise, combinedSignal);
      if (pending.abandoned) {
        pending.waiters = Math.max(0, pending.waiters - 1);
        throw new PalmoError({
          code: "ADB_UNAVAILABLE",
          message: `ADB transport was closed while opening session for device "${serial}".`,
          retryable: false,
        });
      }
      if (!created.settled) {
        pending.waiters = Math.max(0, pending.waiters - 1);
        if (pending.waiters === 0) {
          pending.abandoned = true;
          this.#removePending(serial, pending);
        }
        throw new PalmoError({
          code: "SHELL_TIMEOUT",
          message: `Shell command timed out after ${timeoutMs}ms while opening ADB session for device "${serial}".`,
          retryable: true,
        });
      }
      this.assertActiveSession(serial, created.value);
      return created.value;
    } catch (error) {
      if (
        !(
          error instanceof PalmoError &&
          (error.code === "SHELL_TIMEOUT" || error.code === "ADB_UNAVAILABLE")
        )
      ) {
        pending.waiters = Math.max(0, pending.waiters - 1);
      }
      throw error;
    }
  }

  assertActiveSession(serial: string, session: AdbSessionLike): void {
    if (this.#adbSessions.get(serial) !== session) {
      throw new PalmoError({
        code: "ADB_UNAVAILABLE",
        message: `ADB transport was closed while opening session for device "${serial}".`,
        retryable: false,
      });
    }
  }

  async evictCached(serial: string): Promise<void> {
    const cached = this.#adbSessions.get(serial);
    if (cached !== undefined) {
      await this.evictSession(serial, cached);
    }
  }

  detach(serial: string, session: AdbSessionLike): void {
    if (this.#adbSessions.get(serial) === session) {
      this.#adbSessions.delete(serial);
    }
    this.#shells.get(session)?.close();
  }

  async evictSession(serial: string, session: AdbSessionLike): Promise<void> {
    this.detach(serial, session);
    await session.close().catch(() => undefined);
  }

  async #openShell(
    serial: string,
    adb: AdbSessionLike,
    protocol: NonNullable<AdbSessionLike["subprocess"]["shellProtocol"]>,
    signal: AbortSignal,
  ): Promise<PersistentShell | undefined> {
    const cached = this.#shells.get(adb);
    if (cached) return cached;

    let proc: AdbShellProtocolProcess | undefined;
    try {
      const pending = protocol.spawn(["sh"], signal);
      const spawned = await waitOrAbort(pending, signal);
      if (!spawned.settled) {
        void pending.then((late) => late.kill()).catch(() => undefined);
        return undefined;
      }
      proc = spawned.value;
      this.assertActiveSession(serial, adb);
      const shell = new PersistentShell(proc, () => this.#shells.delete(adb));
      this.#shells.set(adb, shell);
      return shell;
    } catch {
      // No user bytes written: a spawn failure or missing stdin permits one-shot.
      if (proc) void Promise.allSettled([proc.exited, proc.kill()]);
      return undefined;
    }
  }

  async execShellAttempt(
    serial: string,
    commandString: string,
    timeoutMs: number,
    maxOutputBytes: number,
    persistent: boolean,
  ): Promise<ShellExecResult> {
    const abortController = new AbortController();
    let timedOut = false;

    const timer = setTimeout(() => {
      if (!budget.truncated) {
        timedOut = true;
        abortController.abort(new Error("Shell command timed out"));
      }
    }, timeoutMs);

    const budget: OutputBudget = {
      remaining: maxOutputBytes,
      truncated: false,
      onLimitReached: () => {
        clearTimeout(timer);
        abortController.abort(new Error("Shell output exceeded maxOutputBytes"));
      },
    };

    let adb: AdbSessionLike | undefined;

    try {
      adb = await this.getOrCreateSession(serial, abortController.signal, timeoutMs);
      this.assertActiveSession(serial, adb);

      const shellProtocol = adb.subprocess.shellProtocol;
      const supported = shellProtocol?.isSupported;
      if (supported && persistent && !this.#busyShells.has(adb)) {
        // Reserve before the first await, including cold channel creation.
        this.#busyShells.add(adb);
        try {
          const channel = await this.#openShell(serial, adb, shellProtocol, abortController.signal);
          const result = await channel?.run(commandString, maxOutputBytes, abortController.signal);
          if (result) return result;
        } finally {
          this.#busyShells.delete(adb);
        }
        this.assertActiveSession(serial, adb);
        abortController.signal.throwIfAborted();
      }
      if (supported) {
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

        // Prevent unhandled rejection if the socket closes during abort/truncation.
        void proc.exited.catch(() => undefined);

        try {
          const [stdout, stderr, exitResult] = await Promise.all([
            readStreamWithLimit(proc.stdout, budget, abortController.signal),
            readStreamWithLimit(proc.stderr, budget, abortController.signal),
            waitOrAbort(proc.exited, abortController.signal),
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
        } finally {
          abortController.signal.removeEventListener("abort", onAbort);
        }
      }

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

      try {
        const [stdout] = await Promise.all([
          readStreamWithLimit(proc.output, budget, abortController.signal),
          waitOrAbort(proc.exited, abortController.signal),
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
          stderr: "",
          exitCode: null,
          truncated: budget.truncated,
        };
      } finally {
        abortController.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      if (adb !== undefined && isServerUnavailableError(error)) {
        await this.evictSession(serial, adb);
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
}
