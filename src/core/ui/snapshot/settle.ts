import type { AdbTransport } from "../../adb/transport.js";
import type { UiWindowContext } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import { captureThroughCache } from "./capture-context.js";
import { captureUiSnapshotWithContextInQueue } from "./capture.js";
import {
  settleWithDaemon,
  type DaemonSettleOutcome,
  type SettleRequest,
} from "./daemon-settle.js";
import {
  resolveUiAccessOptions,
  validateMaxNodes,
  validateOptionalTimeout,
  type CaptureSettledUiSnapshotOptions,
  type SettledUiSnapshotWithContext,
  type UiSnapshotWithContext,
} from "./options.js";
import { assessUiReadiness } from "./readiness.js";
import type { UiSnapshot } from "./types.js";

function resolveSettleRequest(
  transport: AdbTransport,
  serial: string,
  options: CaptureSettledUiSnapshotOptions,
): SettleRequest {
  const maxNodes = validateMaxNodes(options.maxNodes);
  validateOptionalTimeout(options.timeoutMs);

  const settleTimeoutMs = options.settleTimeoutMs ?? 0;
  if (!Number.isInteger(settleTimeoutMs) || settleTimeoutMs < 0 || settleTimeoutMs > 10_000) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid settleTimeoutMs value: ${String(options.settleTimeoutMs)}. Expected an integer between 0 and 10000.`,
      retryable: false,
    });
  }

  return {
    transport,
    serial,
    options,
    accessOptions: resolveUiAccessOptions(options.guardOptions, options.env),
    env: options.env ?? options.guardOptions?.env,
    maxNodes,
    settleTimeoutMs,
    waitForReady: options.waitForReady ?? settleTimeoutMs > 0,
    expectedPackage: options.expectedPackage?.trim() || undefined,
    startMs: Date.now(),
  };
}

function doesWindowContextMatchPackage(
  windowContext: UiWindowContext | undefined,
  expectedPackage: string,
): boolean {
  if (windowContext === undefined) {
    // In open mode windowContext is omitted; rely on stateHash settling only.
    return true;
  }
  return (
    windowContext.resumedPackages.includes(expectedPackage) ||
    windowContext.currentFocusPackages.includes(expectedPackage)
  );
}

function isSettled(
  previous: UiSnapshotWithContext,
  next: UiSnapshotWithContext,
  { expectedPackage, waitForReady }: SettleRequest,
): boolean {
  return (
    (expectedPackage === undefined ||
      doesWindowContextMatchPackage(next.windowContext, expectedPackage)) &&
    (!waitForReady || assessUiReadiness(next.snapshot).ready) &&
    !next.contextChangedDuringCapture &&
    !previous.contextChangedDuringCapture &&
    next.snapshot.stateHash === previous.snapshot.stateHash
  );
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Recapture with growing delays until two consecutive captures agree or the budget runs out. */
async function pollUntilSettled(
  request: SettleRequest,
  first: UiSnapshotWithContext,
  daemon: DaemonSettleOutcome | undefined,
): Promise<{ readonly capture: UiSnapshotWithContext; readonly abortedByError: boolean }> {
  const { transport, serial, options, settleTimeoutMs, waitForReady, startMs } = request;
  const sleep = options.sleep ?? defaultSleep;
  let capture = first;
  // Injected sleeps may advance virtual time faster than the wall clock.
  let virtualElapsedMs = daemon?.elapsedMs ?? 0;
  let nextDelayMs = waitForReady && !assessUiReadiness(first.snapshot).ready ? 120 : 100;

  while (true) {
    const remainingMs = settleTimeoutMs - Math.max(Date.now() - startMs, virtualElapsedMs);
    const delayMs = Math.min(nextDelayMs, remainingMs);
    // Every sleep must be followed by a fresh guard, even if the timer fires late.
    if (remainingMs <= 0 || (daemon !== undefined && delayMs >= remainingMs)) {
      return { capture, abortedByError: false };
    }
    await sleep(delayMs);
    virtualElapsedMs += delayMs;
    nextDelayMs = Math.min(200, nextDelayMs + 50);

    const previous = capture;
    try {
      capture = await captureUiSnapshotWithContextInQueue(transport, serial, options);
    } catch (error) {
      if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
        throw error;
      }
      return { capture: previous, abortedByError: true };
    }
    if (isSettled(previous, capture, request)) {
      return { capture, abortedByError: false };
    }
  }
}

/**
 * Capture a UI snapshot after waiting for UI settling inside an active `transport.enqueue`.
 * Prefers `UiDaemon` event-driven `wait_settle` when available, falling back cleanly
 * to adaptive polling. Enforces pre- and post-flight `strict` privacy guards on both paths.
 */
export async function captureSettledUiSnapshotInQueue(
  transport: AdbTransport,
  serial: string,
  options: CaptureSettledUiSnapshotOptions = {},
): Promise<SettledUiSnapshotWithContext> {
  const request = resolveSettleRequest(transport, serial, options);
  const shouldSettle = request.settleTimeoutMs > 0;

  // Fast path: event-driven wait_settle on resident UiDaemon.
  const daemon = shouldSettle ? await settleWithDaemon(request) : undefined;
  if (daemon?.done) {
    return daemon.capture;
  }

  const first =
    daemon?.capture ?? (await captureUiSnapshotWithContextInQueue(transport, serial, options));
  const { capture, abortedByError } = shouldSettle
    ? await pollUntilSettled(request, first, daemon)
    : { capture: first, abortedByError: false };

  return {
    ...capture,
    settleAbortedByError: abortedByError,
    usedDaemonWaitSettle: daemon !== undefined,
  };
}

export async function captureSettledUiSnapshot(
  transport: AdbTransport,
  serial?: string,
  options: CaptureSettledUiSnapshotOptions = {},
): Promise<UiSnapshot> {
  return captureThroughCache(transport, serial, options, (deviceSerial) =>
    captureSettledUiSnapshotInQueue(transport, deviceSerial, options),
  );
}
