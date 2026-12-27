

export const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

type StreamChunkResult =
  | { readonly done: true; readonly value?: Uint8Array | undefined }
  | { readonly done: false; readonly value: Uint8Array };

export interface ByteReadableStreamLike {
  getReader(): {
    read(): Promise<StreamChunkResult>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}

export interface OutputBudget {
  remaining: number;
  truncated: boolean;
  onLimitReached(): void;
}

type ReadStepOutcome =
  | { readonly kind: "aborted" }
  | { readonly kind: "data"; readonly result: StreamChunkResult }
  | { readonly kind: "error"; readonly error: unknown };

export async function readStreamWithLimit(
  stream: ByteReadableStreamLike,
  budget: OutputBudget,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const chunks: string[] = [];

  // Single abort listener per stream read keeps memory O(1) across any number of chunks.
  let abortCurrentRead: (() => void) | null = null;
  const onAbort = (): void => {
    abortCurrentRead?.();
    abortCurrentRead = null;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        break;
      }

      const next = await new Promise<ReadStepOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ReadStepOutcome): void => {
          if (settled) {
            return;
          }
          settled = true;
          abortCurrentRead = null;
          resolve(outcome);
        };

        abortCurrentRead = () => finish({ kind: "aborted" });

        reader.read().then(
          (result) => finish({ kind: "data", result }),
          (error: unknown) => finish({ kind: "error", error }),
        );
      });

      if (next.kind === "aborted") {
        await reader.cancel().catch(() => undefined);
        break;
      }

      if (next.kind === "error") {
        if (signal.aborted) {
          break;
        }
        throw next.error;
      }

      const { done, value } = next.result;
      if (done) {
        break;
      }

      if (value.byteLength === 0) {
        continue;
      }

      if (value.byteLength <= budget.remaining) {
        budget.remaining -= value.byteLength;
        chunks.push(decoder.decode(value, { stream: true }));
      } else {
        if (budget.remaining > 0) {
          chunks.push(decoder.decode(value.subarray(0, budget.remaining), { stream: true }));
          budget.remaining = 0;
        }
        budget.truncated = true;
        budget.onLimitReached();
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    abortCurrentRead = null;
    signal.removeEventListener("abort", onAbort);
    const tail = decoder.decode();
    if (tail.length > 0) {
      chunks.push(tail);
    }
    reader.releaseLock();
  }

  return chunks.join("");
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 0 || totalBytes === 0) {
    return new Uint8Array(0);
  }
  const first = chunks[0];
  if (chunks.length === 1 && first !== undefined && first.byteLength === totalBytes) {
    return first;
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBinaryStreamWithLimit(
  stream: ByteReadableStreamLike,
  budget: OutputBudget,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  // Single abort listener per stream read keeps memory O(1) across any number of chunks.
  let abortCurrentRead: (() => void) | null = null;
  const onAbort = (): void => {
    abortCurrentRead?.();
    abortCurrentRead = null;
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        break;
      }

      const next = await new Promise<ReadStepOutcome>((resolve) => {
        let settled = false;
        const finish = (outcome: ReadStepOutcome): void => {
          if (settled) {
            return;
          }
          settled = true;
          abortCurrentRead = null;
          resolve(outcome);
        };

        abortCurrentRead = () => finish({ kind: "aborted" });

        reader.read().then(
          (result) => finish({ kind: "data", result }),
          (error: unknown) => finish({ kind: "error", error }),
        );
      });

      if (next.kind === "aborted") {
        await reader.cancel().catch(() => undefined);
        break;
      }

      if (next.kind === "error") {
        if (signal.aborted) {
          break;
        }
        throw next.error;
      }

      const { done, value } = next.result;
      if (done) {
        break;
      }

      if (value.byteLength === 0) {
        continue;
      }

      if (value.byteLength <= budget.remaining) {
        const copy = value.slice();
        budget.remaining -= copy.byteLength;
        totalBytes += copy.byteLength;
        chunks.push(copy);
      } else {
        if (budget.remaining > 0) {
          const slice = value.slice(0, budget.remaining);
          totalBytes += slice.byteLength;
          chunks.push(slice);
          budget.remaining = 0;
        }
        budget.truncated = true;
        budget.onLimitReached();
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    abortCurrentRead = null;
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  return concatUint8Arrays(chunks, totalBytes);
}

export function waitOrAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<{ readonly settled: true; readonly value: T } | { readonly settled: false }> {
  if (signal.aborted) {
    return Promise.resolve({ settled: false });
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ settled: false });
    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ settled: true, value });
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ settled: false });
        } else {
          reject(error);
        }
      },
    );
  });
}

export function settleWithinTimeout(
  operation: () => Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, Math.max(1, timeoutMs));

    const finish = (): void => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    };

    Promise.resolve()
      .then(() => operation())
      .then(finish, finish);
  });
}
