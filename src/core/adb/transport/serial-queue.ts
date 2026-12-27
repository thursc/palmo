import { AsyncLocalStorage } from "node:async_hooks";
import type { SerialQueueEnqueueOptions } from "./types.js";

interface SerialScope {
  tail: Promise<unknown>;
  serialTail: Promise<unknown>;
  closed: boolean;
  readonly parent: SerialScope | null;
}

/**
 * Per-serial sequential execution queue with scoped AsyncLocalStorage re-entrancy:
 * nested sequential calls do not deadlock, concurrent inner calls serialize strictly
 * by default (peak concurrency = 1) while explicit `{ concurrent: true }` read-only
 * calls run concurrently between sequential barriers, and escaped callbacks from
 * closed scopes fall back to the nearest open ancestor or root queue so they never
 * overlap a later turn.
 */
export class SerialQueue {
  readonly #rootScopes = new Map<string, SerialScope>();
  readonly #activeScopes = new AsyncLocalStorage<ReadonlyMap<string, SerialScope>>();

  enqueue<T>(
    serial: string,
    task: () => Promise<T>,
    options: SerialQueueEnqueueOptions = {},
  ): Promise<T> {
    const concurrent = options.concurrent === true;
    const active = this.#activeScopes.getStore();
    let candidate: SerialScope | null = active?.get(serial) ?? null;
    while (candidate !== null && candidate.closed) {
      candidate = candidate.parent;
    }

    if (candidate !== null) {
      return this.#runOnScope(serial, candidate, active, task, false, concurrent);
    }

    let rootScope = this.#rootScopes.get(serial);
    if (rootScope === undefined) {
      rootScope = {
        tail: Promise.resolve(),
        serialTail: Promise.resolve(),
        closed: false,
        parent: null,
      };
      this.#rootScopes.set(serial, rootScope);
    }

    return this.#runOnScope(serial, rootScope, active, task, true, concurrent);
  }

  #runOnScope<T>(
    serial: string,
    scope: SerialScope,
    active: ReadonlyMap<string, SerialScope> | undefined,
    task: () => Promise<T>,
    isRoot: boolean,
    concurrent: boolean,
  ): Promise<T> {
    const previous = concurrent ? scope.serialTail : scope.tail;
    const childScope: SerialScope = {
      tail: Promise.resolve(),
      serialTail: Promise.resolve(),
      closed: false,
      parent: isRoot ? null : scope,
    };
    const nextActive = new Map(active);
    nextActive.set(serial, childScope);

    const run = previous.then(() =>
      this.#activeScopes.run(nextActive, async () => {
        try {
          return await task();
        } finally {
          while (true) {
            const pending = childScope.tail;
            await pending;
            if (childScope.tail === pending) {
              childScope.closed = true;
              break;
            }
          }
        }
      }),
    );

    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    const nextTail = concurrent
      ? Promise.all([scope.tail, settled]).then(() => undefined)
      : settled;
    scope.tail = nextTail;
    if (!concurrent) {
      scope.serialTail = settled;
    }

    if (isRoot) {
      void nextTail.finally(() => {
        const current = this.#rootScopes.get(serial);
        if (current === scope && current.tail === nextTail) {
          this.#rootScopes.delete(serial);
        }
      });
    }

    return run;
  }
}
