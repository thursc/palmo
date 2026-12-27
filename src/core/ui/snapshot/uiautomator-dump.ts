import { randomBytes } from "node:crypto";

import { buildShellCommand } from "../../adb/escape.js";
import type { AdbTransport, ShellExecOptions } from "../../adb/transport.js";
import { assertUiAllowed, type UiAccessOptions, type UiWindowContext } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import type { CaptureUiSnapshotOptions } from "./options.js";
import {
  createRemoteXmlCleanup,
  firstNonEmptyLine,
  reportCleanupWarning,
} from "./remote-cleanup.js";
import { uiDumpError } from "./xml-tags.js";

const MAX_UI_XML_BYTES = 4 * 1024 * 1024;
const UIAUTOMATOR_ERROR_RE = /^ERROR:/im;

export interface UiXmlDump {
  readonly xml: string;
  readonly postFlightContext: UiWindowContext | undefined;
  readonly cleanupWarning: string | undefined;
}

async function runUiautomatorDump(
  transport: AdbTransport,
  serial: string,
  remotePath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<void> {
  const command = buildShellCommand(["uiautomator", "dump", remotePath]);
  const { stdout, stderr, exitCode, truncated } = await transport.shell(serial, command, shellOpts);
  if (
    (exitCode !== null && exitCode !== 0) ||
    truncated ||
    UIAUTOMATOR_ERROR_RE.test(stdout) ||
    UIAUTOMATOR_ERROR_RE.test(stderr)
  ) {
    const reason = firstNonEmptyLine(stderr) ?? firstNonEmptyLine(stdout) ?? "unknown error";
    throw uiDumpError(`uiautomator dump failed on device "${serial}": ${reason}`);
  }
}

async function readRemoteXml(
  transport: AdbTransport,
  serial: string,
  remotePath: string,
  shellOpts: ShellExecOptions | undefined,
): Promise<string> {
  const command = buildShellCommand(["cat", remotePath]);
  const { stdout, stderr, exitCode, truncated } = await transport.shell(serial, command, {
    ...shellOpts,
    maxOutputBytes: MAX_UI_XML_BYTES,
  });
  if (truncated) {
    throw new PalmoError({
      code: "UI_DUMP_FAILED",
      message: `uiautomator XML exceeded the ${MAX_UI_XML_BYTES}-byte safe buffer limit on device "${serial}".`,
      retryable: false,
    });
  }

  const failed = exitCode !== null && exitCode !== 0;
  if (failed || stdout.trim().length === 0) {
    // Never include stdout here: it may contain partial UI XML captured before post-flight guard.
    const reason = firstNonEmptyLine(stderr) ?? (failed ? `exit code ${exitCode}` : "empty output");
    throw uiDumpError(`Failed to read uiautomator XML from "${remotePath}": ${reason}`);
  }
  return stdout;
}

/** Dump the UI hierarchy through a temporary remote XML file, which is always removed. */
export async function dumpUiXml(
  transport: AdbTransport,
  serial: string,
  accessOptions: UiAccessOptions,
  options: Pick<CaptureUiSnapshotOptions, "timeoutMs" | "onCleanupWarning">,
): Promise<UiXmlDump> {
  const shellOpts: ShellExecOptions | undefined =
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;
  const remotePath = `/data/local/tmp/palmo-ui-${randomBytes(8).toString("hex")}.xml`;
  const startCleanup = createRemoteXmlCleanup(transport, serial, remotePath);
  let xml: string;
  let postFlightContext: UiWindowContext | undefined;
  let cleanupWarning: string | undefined;

  try {
    await runUiautomatorDump(transport, serial, remotePath, shellOpts);
    xml = await readRemoteXml(transport, serial, remotePath, shellOpts);

    // Post-flight TOCTOU guard in strict mode: discard captured XML if a sensitive screen opened mid-dump.
    // Start remote temp XML cleanup concurrently once cat has finished reading it.
    if (accessOptions.mode === "strict") {
      const postFlight = assertUiAllowed(transport, serial, accessOptions);
      const cleanup = startCleanup(true);
      try {
        postFlightContext = (await postFlight).windowContext;
      } finally {
        await cleanup;
      }
    }
  } finally {
    cleanupWarning = await startCleanup();
    if (cleanupWarning !== undefined) {
      reportCleanupWarning(cleanupWarning, options.onCleanupWarning);
    }
  }

  return { xml, postFlightContext, cleanupWarning };
}
