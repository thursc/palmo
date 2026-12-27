import type { AdbTransport } from "../../adb/transport.js";
import { PalmoError } from "../../types.js";
import {
  DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS,
  type ControlDisplayHint,
  type ScrcpyScreenSize,
  type TangoScrcpySessionInit,
} from "./types.js";

const DISPLAY_ROTATION_RE =
  /\b(?:mCurrentRotation|curRotation|displayRotation|mRotation)\s*=\s*(?:ROTATION_)?(0|1|2|3|90|180|270)\b/;

function normalizeDisplayRotation(rotation: number): number | null {
  if (!Number.isInteger(rotation)) {
    return null;
  }
  switch (rotation) {
    case 0:
      return 0;
    case 1:
    case 90:
      return 90;
    case 2:
    case 180:
      return 180;
    case 3:
    case 270:
      return 270;
    default:
      return null;
  }
}

export class ControlDisplay {
  readonly #naturalSize: ScrcpyScreenSize;
  readonly #defaultControlTimeoutMs: number;
  readonly #assertOpen: () => void;
  readonly serial: string;
  readonly #controlDisplayCacheTtlMs: number;
  readonly #now: () => number;
  #controlDisplayCachedAtMs: number | null = null;
  #controlDisplayRotation: number | null = null;
  #controlDisplayRefreshPromise: Promise<void> | null = null;
  #screenWidth: number;
  #screenHeight: number;

  constructor(init: TangoScrcpySessionInit, controlTimeoutMs: number, assertOpen: () => void) {
    this.serial = init.serial;
    this.#assertOpen = assertOpen;
    this.#defaultControlTimeoutMs = controlTimeoutMs;
    this.#naturalSize = init.screenSize;
    const displayCacheTtlMs =
      init.controlDisplayCacheTtlMs ?? DEFAULT_CONTROL_DISPLAY_CACHE_TTL_MS;
    if (!Number.isFinite(displayCacheTtlMs) || displayCacheTtlMs < 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid controlDisplayCacheTtlMs value: ${String(displayCacheTtlMs)}.`,
        retryable: false,
      });
    }
    this.#controlDisplayCacheTtlMs = displayCacheTtlMs;
    this.#now = init.now ?? Date.now;
    this.#screenWidth = Math.min(65_535, Math.max(1, Math.round(init.screenSize.width)));
    this.#screenHeight = Math.min(65_535, Math.max(1, Math.round(init.screenSize.height)));
  }

  invalidateDisplayCache(): void {
    this.#controlDisplayCachedAtMs = null;
    this.#controlDisplayRotation = null;
  }

  #hasControlDisplayMismatch(
    points?: readonly { readonly x: number; readonly y: number }[],
    displayHint?: ControlDisplayHint,
  ): boolean {
    const hasOutOfBounds =
      points !== undefined &&
      points.some(
        (pt) =>
          pt.x < 0 ||
          pt.y < 0 ||
          pt.x > this.#screenWidth ||
          pt.y > this.#screenHeight,
      );
    if (hasOutOfBounds) {
      return true;
    }
    if (displayHint === undefined) {
      return false;
    }
    if (
      displayHint.width !== undefined &&
      (!Number.isFinite(displayHint.width) ||
        displayHint.width <= 0 ||
        Math.round(displayHint.width) !== this.#screenWidth)
    ) {
      return true;
    }
    if (
      displayHint.height !== undefined &&
      (!Number.isFinite(displayHint.height) ||
        displayHint.height <= 0 ||
        Math.round(displayHint.height) !== this.#screenHeight)
    ) {
      return true;
    }
    if (displayHint.rotation !== undefined) {
      const normalizedHint = normalizeDisplayRotation(displayHint.rotation);
      if (
        normalizedHint === null ||
        this.#controlDisplayRotation === null ||
        normalizedHint !== this.#controlDisplayRotation
      ) {
        return true;
      }
    }
    return false;
  }

  async ensureFresh(
    transport: AdbTransport,
    points?: readonly { readonly x: number; readonly y: number }[],
    displayHint?: ControlDisplayHint,
  ): Promise<void> {
    const initialMismatch = this.#hasControlDisplayMismatch(points, displayHint);

    if (
      !initialMismatch &&
      this.#controlDisplayCacheTtlMs > 0 &&
      this.#controlDisplayCachedAtMs !== null
    ) {
      const elapsed = this.#now() - this.#controlDisplayCachedAtMs;
      if (elapsed >= 0 && elapsed < this.#controlDisplayCacheTtlMs) {
        return;
      }
    }

    if (initialMismatch) {
      this.invalidateDisplayCache();
    }

    const inFlight = this.#controlDisplayRefreshPromise;
    if (inFlight !== null) {
      await inFlight;
      this.#assertOpen();
      if (!this.#hasControlDisplayMismatch(points, displayHint)) {
        return;
      }
      // Wait at most once for an in-flight refresh, then run at most one follow-up refresh.
      this.invalidateDisplayCache();
      const nextInFlight = this.#controlDisplayRefreshPromise;
      if (nextInFlight !== null && nextInFlight !== inFlight) {
        await nextInFlight;
        this.#assertOpen();
        return;
      }
    }

    const refresh = this.#refreshControlDisplay(transport);
    this.#controlDisplayRefreshPromise = refresh;
    try {
      await refresh;
    } finally {
      if (this.#controlDisplayRefreshPromise === refresh) {
        this.#controlDisplayRefreshPromise = null;
      }
    }
  }

  async #refreshControlDisplay(transport: AdbTransport): Promise<void> {
    let res;
    try {
      res = await transport.shell(this.serial, ["dumpsys", "window", "displays"], {
        timeoutMs: this.#defaultControlTimeoutMs,
      });
    } catch (error) {
      this.invalidateDisplayCache();
      throw error;
    }
    this.#assertOpen();
    if (res.truncated || (res.exitCode !== null && res.exitCode !== 0)) {
      this.invalidateDisplayCache();
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: "Failed to read current display dimensions via dumpsys window displays.",
        retryable: true,
      });
    }
    const sections = res.stdout.split(/^[ \t]*Display:/m);
    const primary = sections.length === 1 ? res.stdout :
      sections.slice(1).find(section => /^\s*mDisplayId=0\b/.test(section)) ?? "";
    const rotationMatch = DISPLAY_ROTATION_RE.exec(primary);
    const parsedRotation = rotationMatch
      ? normalizeDisplayRotation(Number(rotationMatch[1]))
      : null;
    const current = /\bcur=(\d+)x(\d+)\b/.exec(primary);
    if (current && Number(current[1]) > 0 && Number(current[2]) > 0) {
      this.updateScreenSize(Number(current[1]), Number(current[2]));
      this.#controlDisplayRotation = parsedRotation;
      this.#controlDisplayCachedAtMs = this.#now();
      return;
    }
    if (parsedRotation === null) {
      this.invalidateDisplayCache();
      throw new PalmoError({
        code: "SCRCPY_SESSION_ERROR",
        message: "Unable to determine size or rotation of display 0.",
        retryable: true,
      });
    }
    // Always rotate the original wm size, never the previous gesture's dimensions.
    const swap = parsedRotation === 90 || parsedRotation === 270;
    const { width, height } = this.#naturalSize;
    this.updateScreenSize(swap ? height : width, swap ? width : height);
    this.#controlDisplayRotation = parsedRotation;
    this.#controlDisplayCachedAtMs = this.#now();
  }

  updateScreenSize(width: number, height: number): void {
    if (width > 0 && height > 0) {
      this.#screenWidth = Math.min(65_535, Math.max(1, Math.round(width)));
      this.#screenHeight = Math.min(65_535, Math.max(1, Math.round(height)));
    }
  }

  clampPoint(
    x: number,
    y: number,
  ): {
    readonly px: number;
    readonly py: number;
    readonly width: number;
    readonly height: number;
  } {
    const width = this.#screenWidth;
    const height = this.#screenHeight;
    const px = Math.min(width, Math.max(0, Math.round(x)));
    const py = Math.min(height, Math.max(0, Math.round(y)));
    return { px, py, width, height };
  }
}
