import type { AdbTransport } from "../../adb/transport.js";
import { assertUiAllowed, type UiAccessOptions, type UiWindowContext } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import { resolveUiDaemonMode, type UiDaemonManager } from "../ui-daemon.js";
import { captureThroughCache, resolveCaptureContext } from "./capture-context.js";
import { daemonSnapshot } from "./daemon-snapshot.js";
import {
  resolveUiAccessOptions,
  validateMaxNodes,
  validateOptionalTimeout,
  type CaptureUiSnapshotOptions,
  type UiSnapshotWithContext,
} from "./options.js";
import type { UiSnapshot } from "./types.js";
import { dumpUiXml } from "./uiautomator-dump.js";
import { parseUiHierarchyXml } from "./xml-parser.js";

type DaemonTree = Awaited<ReturnType<UiDaemonManager["captureTree"]>>;

/** Read the tree from the resident daemon; `undefined` means the caller must use uiautomator. */
async function readDaemonTree(
  transport: AdbTransport,
  serial: string,
  options: CaptureUiSnapshotOptions,
): Promise<DaemonTree | undefined> {
  const env = options.env ?? options.guardOptions?.env;
  if (
    options.uiDaemonManager === undefined ||
    resolveUiDaemonMode(env, options.uiDaemonMode) === "off"
  ) {
    return undefined;
  }
  try {
    // Do NOT pass the user's useful-element maxNodes limit as the daemon's
    // raw node traversal cap; the daemon uses its internal safety ceiling
    // and TypeScript applies maxNodes after filtering useful elements.
    return await options.uiDaemonManager.captureTree(transport, serial, {
      includeInvisible: false,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(env !== undefined ? { env } : {}),
    });
  } catch (error) {
    if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
      throw error;
    }
    return undefined;
  }
}

async function captureFromDaemonTree(
  transport: AdbTransport,
  serial: string,
  tree: DaemonTree,
  maxNodes: number,
  accessOptions: UiAccessOptions,
  preFlightContext: UiWindowContext | undefined,
): Promise<UiSnapshotWithContext> {
  // Post-flight TOCTOU guard in strict mode: discard tree if a sensitive screen opened mid-read.
  const postFlight =
    accessOptions.mode === "strict"
      ? await assertUiAllowed(transport, serial, accessOptions)
      : undefined;
  return {
    snapshot: daemonSnapshot(serial, tree, maxNodes),
    ...resolveCaptureContext(accessOptions.mode, preFlightContext, postFlight?.windowContext),
  };
}

/**
 * Internal helper for callers that already hold `transport.enqueue(serial, ...)`
 * and also need the strict-mode window context verified during capture.
 */
export async function captureUiSnapshotWithContextInQueue(
  transport: AdbTransport,
  serial: string,
  options: CaptureUiSnapshotOptions = {},
): Promise<UiSnapshotWithContext> {
  const maxNodes = validateMaxNodes(options.maxNodes);
  validateOptionalTimeout(options.timeoutMs);

  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);

  // Pre-flight guard before dumping UI hierarchy.
  const { windowContext: preFlightContext } = await assertUiAllowed(
    transport,
    serial,
    accessOptions,
  );

  // Fast path: resident DEX UiAutomation daemon (falls back cleanly to uiautomator dump).
  const tree = await readDaemonTree(transport, serial, options);
  if (tree !== undefined) {
    return captureFromDaemonTree(
      transport,
      serial,
      tree,
      maxNodes,
      accessOptions,
      preFlightContext,
    );
  }

  const dump = await dumpUiXml(transport, serial, accessOptions, options);
  const parsed = parseUiHierarchyXml(dump.xml, { maxNodes });
  const warning =
    dump.cleanupWarning !== undefined ? { cleanupWarning: dump.cleanupWarning } : {};
  return {
    snapshot: {
      serial,
      stateHash: parsed.stateHash,
      capturedAt: new Date().toISOString(),
      rotation: parsed.rotation,
      totalNodes: parsed.totalNodes,
      elementCount: parsed.elementCount,
      truncated: parsed.truncated,
      elements: parsed.elements,
      ...warning,
    },
    ...resolveCaptureContext(accessOptions.mode, preFlightContext, dump.postFlightContext),
    ...warning,
  };
}

export async function captureUiSnapshot(
  transport: AdbTransport,
  serial?: string,
  options: CaptureUiSnapshotOptions = {},
): Promise<UiSnapshot> {
  return captureThroughCache(transport, serial, options, (deviceSerial) =>
    captureUiSnapshotWithContextInQueue(transport, deviceSerial, options),
  );
}
