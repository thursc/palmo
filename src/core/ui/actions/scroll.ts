import { buildShellCommand } from "../../adb/escape.js";
import { PalmoError } from "../../types.js";
import type { ControlDisplayHint } from "../scrcpy.js";
import { type UiBounds, type UiElement, type UiSnapshot } from "../snapshot.js";
import { type UiAction } from "./types.js";
import { boundsArea } from "./targeting.js";
import { type BatchContext } from "./context.js";

function isStatusClock(el: UiElement): boolean {
  if (el.resourceId.startsWith("com.android.systemui:")) return true;
  // Some OEMs omit the clock's id. Only ignore a passive clock at the top edge,
  // never an interactive time picker or a list of timestamps further down.
  return el.bounds.top === 0 && !el.clickable && !el.editable && !el.scrollable &&
    /^\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?$/i.test(el.text || el.contentDesc);
}

export function viewportSignature(elements: readonly UiElement[]): string {
  return JSON.stringify(elements
    .filter(el => !isStatusClock(el))
    .map(el => [el.class, el.resourceId, el.text, el.contentDesc, el.bounds, el.selected, el.checked]));
}

export async function scrollGesture(
  ctx: BatchContext,
  snapshot: UiSnapshot,
  direction: Extract<UiAction, { type: "scrollToText" }>["direction"],
): Promise<{ coords: [number, number, number, number]; display?: ControlDisplayHint }> {
  const vertical = direction === "down" || direction === "up";
  let aligned: UiBounds | undefined;
  let largest: UiBounds | undefined;
  let width = 0;
  let height = 0;
  for (const { bounds, scrollable } of snapshot.elements) {
    width = Math.max(width, bounds.right);
    height = Math.max(height, bounds.bottom);
    if (!scrollable) continue;
    const visible = { ...bounds, left: Math.max(0, bounds.left), top: Math.max(0, bounds.top) };
    const w = visible.right - visible.left;
    const h = visible.bottom - visible.top;
    if (!largest || boundsArea(visible) > boundsArea(largest)) largest = visible;
    if (vertical ? w > h : h > w) continue;
    if (!aligned || boundsArea(visible) > boundsArea(aligned)) aligned = visible;
  }
  const container = aligned ?? largest;
  let display: ControlDisplayHint | undefined;
  if (!width || !height) {
    const result = await ctx.transport.shell(ctx.device.serial, buildShellCommand(["wm", "size"]), ctx.shellOpts);
    const size = /Override size:\s*(\d+)x(\d+)/.exec(result.stdout) ??
      /Physical size:\s*(\d+)x(\d+)/.exec(result.stdout);
    if (result.truncated || (result.exitCode !== null && result.exitCode !== 0) ||
        !size || !Number(size[1]) || !Number(size[2])) {
      throw new PalmoError({
        code: "UI_ACTION_FAILED", message: "Cannot determine display bounds for scrollToText.", retryable: true,
      });
    }
    const rotated = snapshot.rotation === 1 || snapshot.rotation === 3;
    width = Number(size[rotated ? 2 : 1]);
    height = Number(size[rotated ? 1 : 2]);
    if (snapshot.rotation !== null) display = { width, height, rotation: snapshot.rotation };
    // Reading display size introduces a gap after the snapshot's post-flight check.
    ctx.state.guardFresh = false;
  }
  const left = Math.max(0, container?.left ?? 0);
  const top = Math.max(0, container?.top ?? 0);
  const right = container?.right ?? width;
  const bottom = container?.bottom ?? height;
  const x = (fraction: number) => Math.round(left + (right - left) * fraction);
  const y = (fraction: number) => Math.round(top + (bottom - top) * fraction);
  const start = direction === "down" || direction === "right" ? 0.75 : 0.25;
  const coords: [number, number, number, number] = direction === "down" || direction === "up"
    ? [x(0.5), y(start), x(0.5), y(1 - start)]
    : [x(start), y(0.5), x(1 - start), y(0.5)];
  return display ? { coords, display } : { coords };
}
