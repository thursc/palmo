import { createHash } from "node:crypto";
import { PalmoError } from "../../types.js";

const SYNC_BUFFER_SLAB_BYTES = 64 * 1024;

export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  // Prevent late unhandled rejections if abort wins the race.
  promise.catch(() => undefined);

  if (signal.aborted) {
    const reason =
      signal.reason instanceof Error
        ? signal.reason
        : new Error("scrcpy-server download timed out");
    throw reason;
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      const reason =
        signal.reason instanceof Error
          ? signal.reason
          : new Error("scrcpy-server download timed out");
      reject(reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export function cancelStreamBestEffort(
  cancelable: { cancel(reason?: unknown): Promise<void> } | null | undefined,
): void {
  if (cancelable === null || cancelable === undefined) {
    return;
  }
  try {
    void Promise.resolve(cancelable.cancel()).catch(() => undefined);
  } catch {
    // Ignore synchronous cancellation failures.
  }
}

function joinSlabs(slabs: Uint8Array[], totalBytes: number, currentSlabOffset: number): Uint8Array {
  if (totalBytes === 0) {
    throw new PalmoError({
      code: "SCRCPY_SYNC_FAILED",
      message: "Downloaded scrcpy-server payload is empty.",
      retryable: false,
    });
  }

  let bytes: Uint8Array;
  if (slabs.length === 1) {
    const single = slabs[0];
    if (single === undefined) {
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: "Downloaded scrcpy-server payload is empty.",
        retryable: false,
      });
    }
    bytes =
      currentSlabOffset === single.byteLength
        ? single
        : single.subarray(0, currentSlabOffset);
  } else {
    bytes = new Uint8Array(totalBytes);
    let dstOffset = 0;
    for (let i = 0; i < slabs.length; i += 1) {
      const slab = slabs[i];
      if (slab === undefined) {
        continue;
      }
      const validLen = i === slabs.length - 1 ? currentSlabOffset : slab.byteLength;
      bytes.set(slab.subarray(0, validLen), dstOffset);
      dstOffset += validLen;
    }
  }
  return bytes;
}

export async function readResponseBytesWithLimitAndSha256(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const contentLengthHeader = response.headers?.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const declaredBytes = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      cancelStreamBestEffort(response.body);
      throw new PalmoError({
        code: "SCRCPY_SYNC_FAILED",
        message: `scrcpy-server payload (${declaredBytes} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        retryable: false,
      });
    }
  }

  if (response.body !== null && response.body !== undefined) {
    const reader = response.body.getReader();
    const hash = createHash("sha256");
    const slabs: Uint8Array[] = [];
    let currentSlab: Uint8Array | undefined;
    let currentSlabOffset = 0;
    let totalBytes = 0;
    function append(value: Uint8Array): void {
      let srcOffset = 0;
      while (srcOffset < value.byteLength) {
        if (currentSlab === undefined || currentSlabOffset === currentSlab.byteLength) {
          const remainingBudget = maxBytes - totalBytes;
          const slabSize = Math.min(SYNC_BUFFER_SLAB_BYTES, remainingBudget);
          currentSlab = new Uint8Array(slabSize);
          currentSlabOffset = 0;
          slabs.push(currentSlab);
        }
        const copyLen = Math.min(
          value.byteLength - srcOffset,
          currentSlab.byteLength - currentSlabOffset,
        );
        currentSlab.set(
          value.subarray(srcOffset, srcOffset + copyLen),
          currentSlabOffset,
        );
        currentSlabOffset += copyLen;
        srcOffset += copyLen;
        totalBytes += copyLen;
      }
    }

    try {
      while (true) {
        const { done, value } = await raceWithAbort(reader.read(), signal);
        if (done) {
          break;
        }
        if (value === undefined || value.byteLength === 0) {
          continue;
        }
        if (totalBytes + value.byteLength > maxBytes) {
          cancelStreamBestEffort(reader);
          throw new PalmoError({
            code: "SCRCPY_SYNC_FAILED",
            message: `scrcpy-server payload exceeded maximum allowed size (${maxBytes} bytes).`,
            retryable: false,
          });
        }

        hash.update(value);
        append(value);
      }

      return {
        bytes: joinSlabs(slabs, totalBytes, currentSlabOffset),
        sha256: hash.digest("hex"),
      };
    } catch (error) {
      if (signal.aborted) {
        cancelStreamBestEffort(reader);
      }
      throw error;
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader is already canceling after abort/error.
      }
    }
  }

  const rawBuffer = await raceWithAbort(response.arrayBuffer(), signal);
  const bytes = new Uint8Array(rawBuffer);
  if (bytes.byteLength > maxBytes) {
    throw new PalmoError({
      code: "SCRCPY_SYNC_FAILED",
      message: `scrcpy-server payload exceeded maximum allowed size (${maxBytes} bytes).`,
      retryable: false,
    });
  }
  if (bytes.byteLength === 0) {
    throw new PalmoError({
      code: "SCRCPY_SYNC_FAILED",
      message: "Downloaded scrcpy-server payload is empty.",
      retryable: false,
    });
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}
