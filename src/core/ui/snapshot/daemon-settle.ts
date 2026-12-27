import type { AdbTransport } from "../../adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  assertUiAllowed,
  isGuardedCrossPackageTransitionAllowed,
  isSamePackageUiTransitionAllowed,
  type UiAccessOptions,
  type UiWindowContext,
} from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import { resolveUiDaemonMode, type UiDaemonManager } from "../ui-daemon.js";
import { resolveCaptureContext } from "./capture-context.js";
import { daemonSnapshot } from "./daemon-snapshot.js";
import type {
  CaptureSettledUiSnapshotOptions,
  SettledUiSnapshotWithContext,
} from "./options.js";
import { assessUiReadiness } from "./readiness.js";

type DaemonSettle = Awaited<ReturnType<UiDaemonManager["waitSettle"]>>;

/** One settle request with its options already validated and normalized. */
export interface SettleRequest {
  readonly transport: AdbTransport;
  readonly serial: string;
  readonly options: CaptureSettledUiSnapshotOptions;
  readonly accessOptions: UiAccessOptions;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly maxNodes: number;
  readonly settleTimeoutMs: number;
  readonly waitForReady: boolean;
  readonly expectedPackage: string | undefined;
  readonly startMs: number;
}

export interface DaemonSettleOutcome {
  readonly capture: SettledUiSnapshotWithContext;
  /** Time the daemon reports having spent, which may exceed the local wall clock. */
  readonly elapsedMs: number;
  /** `false` when the caller should keep polling from `capture`. */
  readonly done: boolean;
}

/** Turn a daemon failure into `undefined`, except for a privacy block, which must propagate. */
async function unlessPolicyBlocked<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
      throw error;
    }
    return undefined;
  }
}

async function resolveAvailableDaemon(
  request: SettleRequest,
): Promise<UiDaemonManager | undefined> {
  const manager = request.options.uiDaemonManager;
  if (
    manager === undefined ||
    resolveUiDaemonMode(request.env, request.options.uiDaemonMode) === "off"
  ) {
    return undefined;
  }
  const available =
    typeof manager.isAvailable === "function" ? await manager.isAvailable(request.env) : true;
  return available ? manager : undefined;
}

function waitForDaemonSettle(
  manager: UiDaemonManager,
  request: SettleRequest,
): Promise<DaemonSettle> {
  const { options, env, settleTimeoutMs, expectedPackage } = request;
  return manager.waitSettle(request.transport, request.serial, {
    timeoutMs: settleTimeoutMs,
    ...(request.waitForReady ? { waitLoading: true, minInteractiveNodes: 1 } : {}),
    includeInvisible: false,
    ...(options.quietMs !== undefined ? { quietMs: options.quietMs } : {}),
    ...(expectedPackage !== undefined ? { expectedPackage } : {}),
    ...(options.timeoutMs !== undefined
      ? { rpcTimeoutMs: Math.max(options.timeoutMs, settleTimeoutMs + 2_000) }
      : {}),
    ...(env !== undefined ? { env } : {}),
  });
}

function isConfirmableTransition(
  before: UiWindowContext,
  after: UiWindowContext,
  { accessOptions, expectedPackage }: SettleRequest,
): boolean {
  return (
    isSamePackageUiTransitionAllowed(before, after) ||
    (accessOptions.mode === "strict" &&
      expectedPackage !== undefined &&
      isGuardedCrossPackageTransitionAllowed(before, after, expectedPackage))
  );
}

/**
 * Recapture after an allowed transition; the tree captured across it is never reused.
 * `before` comes from the post-flight guard, which is also the pre-flight for this confirmation.
 * Returns `undefined` when the daemon failed or the budget ran out before the tree arrived.
 */
async function confirmTransition(
  manager: UiDaemonManager,
  request: SettleRequest,
  capture: SettledUiSnapshotWithContext,
  before: UiWindowContext,
  remainingMs: number,
): Promise<{ capture: SettledUiSnapshotWithContext; elapsedMs: number } | undefined> {
  const { transport, serial, options, env } = request;
  const startMs = Date.now();
  const tree = await unlessPolicyBlocked(() =>
    manager.captureTree(transport, serial, {
      includeInvisible: false,
      timeoutMs: Math.min(options.timeoutMs ?? remainingMs, remainingMs),
      ...(env !== undefined ? { env } : {}),
    }),
  );
  if (tree === undefined || Date.now() - startMs >= remainingMs) {
    return undefined;
  }

  // The access check has its own timeout. Its duration counts against further polling.
  const { windowContext: after } = await assertUiAllowed(transport, serial, request.accessOptions);
  const elapsedMs = Date.now() - startMs;
  if (after === undefined || !areUiWindowContextsEquivalent(before, after)) {
    return { capture, elapsedMs };
  }
  return {
    capture: {
      ...capture,
      snapshot: daemonSnapshot(serial, tree, request.maxNodes),
      windowContext: after,
      contextChangedDuringCapture: false,
    },
    elapsedMs,
  };
}

/**
 * Event-driven `wait_settle` on the resident daemon, between pre- and post-flight guards.
 * `undefined` means the daemon is unavailable or failed and the caller must poll instead.
 */
export async function settleWithDaemon(
  request: SettleRequest,
): Promise<DaemonSettleOutcome | undefined> {
  const { transport, serial, accessOptions } = request;
  const manager = await resolveAvailableDaemon(request);
  if (manager === undefined) {
    return undefined;
  }

  const { windowContext: before } = await assertUiAllowed(transport, serial, accessOptions);
  const settle = await unlessPolicyBlocked(() => waitForDaemonSettle(manager, request));
  if (settle === undefined) {
    return undefined;
  }

  // Post-flight TOCTOU guard in strict mode: discard tree if a sensitive screen opened while waiting.
  const postFlight =
    accessOptions.mode === "strict"
      ? await assertUiAllowed(transport, serial, accessOptions)
      : undefined;
  const after = postFlight?.windowContext;

  let capture: SettledUiSnapshotWithContext = {
    snapshot: daemonSnapshot(serial, settle, request.maxNodes),
    ...resolveCaptureContext(accessOptions.mode, before, after),
    settleAbortedByError: false,
    usedDaemonWaitSettle: true,
    daemonSettled: settle.settled === true && settle.timedOut !== true,
  };
  let elapsedMs = Math.max(0, settle.elapsedMs ?? 0);
  const remainingMs =
    request.settleTimeoutMs - Math.max(Date.now() - request.startMs, elapsedMs);
  if (settle.timedOut || remainingMs <= 0) {
    return { capture, elapsedMs, done: true };
  }

  if (
    capture.contextChangedDuringCapture &&
    before !== undefined &&
    after !== undefined &&
    isConfirmableTransition(before, after, request)
  ) {
    const confirmed = await confirmTransition(manager, request, capture, after, remainingMs);
    if (confirmed === undefined) {
      return { capture, elapsedMs, done: true };
    }
    capture = confirmed.capture;
    elapsedMs += confirmed.elapsedMs;
  }

  const done =
    capture.contextChangedDuringCapture ||
    !request.waitForReady ||
    assessUiReadiness(capture.snapshot).ready;
  return { capture, elapsedMs, done };
}
