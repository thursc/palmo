import type { GuardMode } from "../core/guard/guard.js";
import type { RunUiActionsResult } from "../core/ui/actions.js";
import type { ScreenshotResult } from "../core/ui/screenshot.js";
import {
  formatUiSnapshotWithDelta,
  UiSnapshotCache,
  formatCompactUiSnapshot,
  type UiGuardOptions,
  type UiSnapshot,
} from "../core/ui/snapshot.js";
import type { ParsedCliArgs } from "./types.js";

export function buildCliUiGuardOptions(
  parsed: ParsedCliArgs,
  env?: NodeJS.ProcessEnv,
): UiGuardOptions {
  const guardOptions: {
    mode: GuardMode;
    lockUiByDefault?: boolean;
    allowUi?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {
    mode: parsed.uiMode ?? "strict",
  };
  if (parsed.lockUi === true) {
    guardOptions.lockUiByDefault = true;
  }
  if (parsed.allowUi === true) {
    guardOptions.allowUi = true;
  }
  if (env !== undefined) {
    guardOptions.env = env;
  }
  return guardOptions;
}

export function formatCliSnapshot(snapshot: UiSnapshot, parsed: ParsedCliArgs, cache: UiSnapshotCache, base = parsed.sinceStateHash) {
  if (parsed.delta) {
    if (base === undefined) return { ...formatCompactUiSnapshot(snapshot), deltaFallback: "cache_miss" };
    return formatUiSnapshotWithDelta(snapshot, {
      cache,
      sinceStateHash: base,
      guardMode: parsed.uiMode ?? "strict",
      ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
    });
  }
  return parsed.uiCompact ? formatCompactUiSnapshot(snapshot) : snapshot;
}

export function formatUiSnapshotText(snapshot: UiSnapshot): string {
  const truncatedNote = snapshot.truncated ? ", truncated" : "";
  const lines: string[] = [
    `Snapshot: ${snapshot.serial}  hash=${snapshot.stateHash}  elements=${snapshot.elementCount} (total=${snapshot.totalNodes}${truncatedNote})`,
  ];

  for (const el of snapshot.elements) {
    const parts: string[] = [`  ${el.ref}`, `[${el.class || "Node"}]`];
    if (el.text.length > 0) {
      parts.push(JSON.stringify(el.text));
    }
    if (el.contentDesc.length > 0) {
      parts.push(`desc=${JSON.stringify(el.contentDesc)}`);
    }
    if (el.resourceId.length > 0) {
      parts.push(`id=${el.resourceId}`);
    }
    parts.push(`center=(${el.center.x},${el.center.y})`);

    const flags: string[] = [];
    if (el.clickable) flags.push("clickable");
    if (el.editable) flags.push("editable");
    if (el.scrollable) flags.push("scrollable");
    if (el.checkable) flags.push(el.checked ? "checked" : "checkable");
    if (el.focused) flags.push("focused");
    if (!el.enabled) flags.push("disabled");
    if (flags.length > 0) {
      parts.push(`flags=${flags.join(",")}`);
    }

    lines.push(parts.join("  "));
  }

  lines.push("");
  return lines.join("\n");
}

export function formatScreenshotText(result: ScreenshotResult): string {
  const dims = result.resized
    ? `${result.width}x${result.height} (resized from ${result.originalWidth}x${result.originalHeight})`
    : `${result.width}x${result.height}`;
  const outputDesc =
    result.outputPath ??
    "(in-memory; pass --out <file.png> to save or --json for base64)";

  return [
    `Screenshot: ${result.serial}  driver=${result.driver}  ${result.byteLength} bytes  ${dims}  sha256=${result.sha256.slice(0, 16)}`,
    `Output:     ${outputDesc}`,
    "",
  ].join("\n");
}

export function formatUiActionsText(result: RunUiActionsResult): string {
  const hashSuffix =
    result.initialStateHash !== null ? ` (initialHash=${result.initialStateHash})` : "";
  const lines: string[] = [
    `Actions:  ${result.executedCount} executed on ${result.serial} [driver=${result.driver}]${hashSuffix}`,
  ];

  for (const step of result.steps) {
    if (step.type === "wait" || step.type === "waitSettle") {
      lines.push(`  ${step.index + 1}. [${step.type}] ${String(step.waitMs ?? 0)}ms`);
    } else {
      const refPart = step.ref !== undefined ? ` ref=${step.ref}` : "";
      lines.push(`  ${step.index + 1}. [${step.type}]${refPart} -> ${step.command ?? ""}`);
    }
  }

  if (result.snapshot !== undefined) {
    lines.push("");
    lines.push(formatUiSnapshotText(result.snapshot).trimEnd());
  }

  lines.push("");
  return lines.join("\n");
}
