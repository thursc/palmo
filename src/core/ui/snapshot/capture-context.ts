import { resolveDevice, type AdbTransport } from "../../adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  type GuardMode,
  type UiWindowContext,
} from "../../guard/guard.js";
import {
  resolveUiAccessOptions,
  validateMaxNodes,
  validateOptionalTimeout,
  type CaptureUiSnapshotOptions,
  type UiSnapshotWithContext,
} from "./options.js";
import type { UiSnapshot } from "./types.js";

/** Window context a capture is attributed to, and whether it moved between the two guard checks. */
export function resolveCaptureContext(
  mode: GuardMode,
  preFlight: UiWindowContext | undefined,
  postFlight: UiWindowContext | undefined,
): Pick<UiSnapshotWithContext, "windowContext" | "contextChangedDuringCapture"> {
  const windowContext = postFlight ?? preFlight;
  return {
    ...(windowContext !== undefined ? { windowContext } : {}),
    contextChangedDuringCapture:
      mode === "strict" &&
      preFlight !== undefined &&
      postFlight !== undefined &&
      !areUiWindowContextsEquivalent(preFlight, postFlight),
  };
}

/**
 * Run `capture` in the device queue and cache its snapshot, but only when it was taken in strict
 * mode under one stable, known window context. Any other outcome invalidates the cached entry.
 */
export async function captureThroughCache(
  transport: AdbTransport,
  serial: string | undefined,
  options: CaptureUiSnapshotOptions,
  capture: (
    serial: string,
  ) => Promise<UiSnapshotWithContext & { readonly settleAbortedByError?: boolean }>,
): Promise<UiSnapshot> {
  const maxNodes = validateMaxNodes(options.maxNodes);
  validateOptionalTimeout(options.timeoutMs);

  const { mode } = resolveUiAccessOptions(options.guardOptions, options.env);
  const cache = options.snapshotCache;
  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);
  return transport.enqueue(device.serial, async () => {
    try {
      const captured = await capture(device.serial);
      const { snapshot, windowContext } = captured;
      if (
        captured.settleAbortedByError !== true &&
        !captured.contextChangedDuringCapture &&
        mode === "strict" &&
        windowContext !== undefined
      ) {
        cache?.set(device.serial, { snapshot, windowContext, maxNodes, guardMode: mode });
      } else {
        cache?.invalidate(device.serial);
      }
      return snapshot;
    } catch (error) {
      cache?.invalidate(device.serial);
      throw error;
    }
  });
}
