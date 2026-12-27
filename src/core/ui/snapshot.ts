import { createHash, randomBytes } from "node:crypto";

import { buildShellCommand } from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
} from "../adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  assertUiAllowed,
  isForceStrictEnforced,
  isGuardedCrossPackageTransitionAllowed,
  isSamePackageUiTransitionAllowed,
  type GuardMode,
  type SensitiveAppsPolicy,
  type UiAccessOptions,
  type UiWindowContext,
} from "../guard/guard.js";
import { PalmoError } from "../types.js";
import {
  convertDaemonTreeToUiSnapshot,
  resolveUiDaemonMode,
  type UiDaemonManager,
  type UiDaemonMode,
} from "./ui-daemon.js";

export const DEFAULT_MAX_UI_NODES = 200;
export const DEFAULT_UI_SNAPSHOT_CACHE_TTL_MS = 15_000;
const DEFAULT_UI_SNAPSHOT_CACHE_MAX_ENTRIES = 16;
const UI_SNAPSHOT_HISTORY_PER_SERIAL = 4;
const MAX_UI_XML_BYTES = 4 * 1024 * 1024;
const DEFAULT_UI_CLEANUP_TIMEOUT_MS = 10_000;

const XML_ENTITY_RE = /&(?:#x([0-9a-fA-F]+)|#(\d+)|(amp|lt|gt|quot|apos));/g;
const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;
const EDITABLE_CLASS_RE =
  /(?:^|\.)(?:[A-Za-z0-9_$]*EditText|AutoCompleteTextView|MultiAutoCompleteTextView)$/;
const TAG_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const UIAUTOMATOR_ERROR_RE = /^ERROR:/im;

export interface UiGuardOptions {
  readonly mode?: GuardMode;
  readonly lockUiByDefault?: boolean;
  readonly allowUi?: boolean;
  readonly sensitivePolicy?: SensitiveAppsPolicy;
  readonly sensitivePolicyPath?: string;
  readonly extraSensitiveApps?: readonly string[];
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UiBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface UiPoint {
  readonly x: number;
  readonly y: number;
}

export interface UiElement {
  readonly ref: string;
  readonly class: string;
  readonly text: string;
  readonly contentDesc: string;
  readonly errorText?: string;
  readonly paneTitle?: string;
  readonly heading?: boolean;
  readonly resourceId: string;
  readonly bounds: UiBounds;
  readonly center: UiPoint;
  readonly clickable: boolean;
  readonly editable: boolean;
  readonly scrollable: boolean;
  readonly enabled: boolean;
  readonly focused: boolean;
  readonly checked: boolean;
  readonly selected: boolean;
  readonly checkable: boolean;
  readonly longClickable: boolean;
}

export interface ParsedUiHierarchy {
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly elementCount: number;
  readonly truncated: boolean;
  readonly elements: readonly UiElement[];
  readonly stateHash: string;
}

export type UiSnapshotFormat = "compact" | "full";

export interface UiSnapshot {
  readonly serial: string;
  readonly stateHash: string;
  readonly capturedAt: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly elementCount: number;
  readonly truncated: boolean;
  readonly elements: readonly UiElement[];
  readonly cleanupWarning?: string;
}

export interface CompactUiSnapshot {
  readonly format: "compact";
  readonly serial: string;
  readonly stateHash: string;
  readonly capturedAt: string;
  readonly rotation: number | null;
  readonly totalNodes: number;
  readonly elementCount: number;
  readonly truncated: boolean;
  readonly elements: readonly string[];
  readonly cleanupWarning?: string;
  /** Set only when a delta was requested but could not be produced. */
  readonly deltaFallback?: UiDeltaFallbackReason;
}

export type UiDeltaFallbackReason = "cache_miss" | "hash_mismatch" | "rotation_changed";

/**
 * Difference between the `compact` projections of two snapshots of one device.
 * `totalElements === unchangedCount + added.length + changed.length`; elements that
 * `compact` omits as decorative count as unchanged.
 */
export interface DeltaUiSnapshot {
  readonly format: "delta";
  readonly serial: string;
  readonly rotation: number | null;
  readonly baseStateHash: string;
  readonly stateHash: string;
  readonly totalElements: number;
  readonly unchangedCount: number;
  /** Compact lines carrying current refs. */
  readonly added: readonly string[];
  /** Refs of the base snapshot that are gone. */
  readonly removed: readonly string[];
  /** Compact lines carrying current refs. */
  readonly changed: readonly string[];
  /**
   * Base refs that were renumbered, e.g. `"e3..e9→e4..e10"` (constant offset per range).
   * Present only when a surviving element has a different ref in the current snapshot.
   */
  readonly refShifts?: readonly string[];
  /** Either side of the comparison was incomplete. */
  readonly truncated?: true;
  readonly cleanupWarning?: string;
}

export interface CachedUiSnapshotEntry {
  readonly snapshot: UiSnapshot;
  readonly windowContext?: UiWindowContext;
  readonly maxNodes: number;
  readonly capturedAtMs: number;
  readonly guardMode: GuardMode;
}

export interface UiSnapshotCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

export class UiSnapshotCache {
  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, CachedUiSnapshotEntry>();
  /** Recent captures per serial, newest first. Only a diff base, never authority for a tap. */
  readonly #history = new Map<string, readonly CachedUiSnapshotEntry[]>();
  #closed = false;

  constructor(options: UiSnapshotCacheOptions = {}) {
    const ttlMs = options.ttlMs ?? DEFAULT_UI_SNAPSHOT_CACHE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid snapshot cache ttlMs value: ${String(ttlMs)}.`,
        retryable: false,
      });
    }
    const maxEntries = options.maxEntries ?? DEFAULT_UI_SNAPSHOT_CACHE_MAX_ENTRIES;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: `Invalid snapshot cache maxEntries value: ${String(maxEntries)}.`,
        retryable: false,
      });
    }
    this.#ttlMs = ttlMs;
    this.#maxEntries = maxEntries;
    this.#now = options.now ?? Date.now;
  }

  get(serial: string): CachedUiSnapshotEntry | undefined {
    if (this.#closed) {
      return undefined;
    }
    const entry = this.#entries.get(serial);
    if (entry === undefined) {
      return undefined;
    }
    if (!this.#isLive(entry)) {
      this.#entries.delete(serial);
      return undefined;
    }
    return entry;
  }

  /**
   * Unexpired captures of `serial` taken with the same `maxNodes` and `guardMode`, newest first.
   * They survive `invalidate()`, which every UI mutation triggers, so that a delta can span an action.
   */
  getHistory(
    serial: string,
    maxNodes: number,
    guardMode: GuardMode,
  ): readonly CachedUiSnapshotEntry[] {
    return (this.#history.get(serial) ?? []).filter(
      (entry) =>
        this.#isLive(entry) &&
        entry.snapshot.serial === serial &&
        entry.maxNodes === maxNodes &&
        entry.guardMode === guardMode,
    );
  }

  getByStateHash(
    serial: string,
    stateHash: string,
    maxNodes: number,
    guardMode: GuardMode,
  ): CachedUiSnapshotEntry | undefined {
    return this.getHistory(serial, maxNodes, guardMode).find(
      (entry) => entry.snapshot.stateHash === stateHash,
    );
  }

  #isLive(entry: CachedUiSnapshotEntry): boolean {
    const ageMs = this.#now() - entry.capturedAtMs;
    return ageMs >= 0 && ageMs <= this.#ttlMs;
  }

  #remember(serial: string, entry: CachedUiSnapshotEntry): void {
    const prior = (this.#history.get(serial) ?? []).filter((item) => this.#isLive(item));
    this.#history.delete(serial);
    if (this.#history.size >= this.#maxEntries) {
      const oldestKey = this.#history.keys().next().value;
      if (oldestKey !== undefined) {
        this.#history.delete(oldestKey);
      }
    }
    this.#history.set(serial, [entry, ...prior].slice(0, UI_SNAPSHOT_HISTORY_PER_SERIAL));
  }

  set(
    serial: string,
    entry: Omit<CachedUiSnapshotEntry, "capturedAtMs"> & { readonly capturedAtMs?: number },
  ): void {
    if (this.#closed) {
      return;
    }
    const capturedAtMs = entry.capturedAtMs ?? this.#now();
    this.#entries.delete(serial);
    if (this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.#entries.delete(oldestKey);
      }
    }
    const stored: {
      snapshot: UiSnapshot;
      windowContext?: UiWindowContext;
      maxNodes: number;
      capturedAtMs: number;
      guardMode: GuardMode;
    } = {
      snapshot: entry.snapshot,
      maxNodes: entry.maxNodes,
      capturedAtMs,
      guardMode: entry.guardMode,
    };
    if (entry.windowContext !== undefined) {
      stored.windowContext = entry.windowContext;
    }
    this.#entries.set(serial, stored);
    this.#remember(serial, stored);
  }

  invalidate(serial: string): void {
    this.#entries.delete(serial);
  }

  clear(): void {
    this.#entries.clear();
    this.#history.clear();
  }

  close(): void {
    this.#closed = true;
    this.#entries.clear();
    this.#history.clear();
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get size(): number {
    return this.#entries.size;
  }
}

export interface ParseUiHierarchyOptions {
  readonly maxNodes?: number;
}

export interface CaptureUiSnapshotOptions {
  readonly guardOptions?: UiGuardOptions;
  readonly maxNodes?: number;
  readonly timeoutMs?: number;
  readonly snapshotCache?: UiSnapshotCache;
  readonly uiDaemonManager?: UiDaemonManager;
  readonly uiDaemonMode?: UiDaemonMode;
  readonly onCleanupWarning?: (warning: string) => void;
  readonly env?: NodeJS.ProcessEnv;
}

export interface UiSnapshotWithContext {
  readonly snapshot: UiSnapshot;
  readonly windowContext?: UiWindowContext;
  readonly contextChangedDuringCapture: boolean;
  readonly cleanupWarning?: string;
}

export function resolveUiAccessOptions(
  guardOptions?: UiGuardOptions,
  env?: NodeJS.ProcessEnv,
): UiAccessOptions {
  const resolved: {
    mode: GuardMode;
    lockUiByDefault?: boolean;
    allowUi?: boolean;
    sensitivePolicy?: SensitiveAppsPolicy;
    sensitivePolicyPath?: string;
    extraSensitiveApps?: readonly string[];
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
  } = {
    mode: guardOptions?.mode ?? "strict",
  };

  if (guardOptions?.lockUiByDefault !== undefined) {
    resolved.lockUiByDefault = guardOptions.lockUiByDefault;
  }
  if (guardOptions?.allowUi !== undefined) {
    resolved.allowUi = guardOptions.allowUi;
  }
  if (guardOptions?.sensitivePolicy !== undefined) {
    resolved.sensitivePolicy = guardOptions.sensitivePolicy;
  }
  if (guardOptions?.sensitivePolicyPath !== undefined) {
    resolved.sensitivePolicyPath = guardOptions.sensitivePolicyPath;
  }
  if (guardOptions?.extraSensitiveApps !== undefined) {
    resolved.extraSensitiveApps = guardOptions.extraSensitiveApps;
  }
  if (guardOptions?.timeoutMs !== undefined) {
    resolved.timeoutMs = guardOptions.timeoutMs;
  }
  const baseEnv = guardOptions?.env ?? env;
  if (isForceStrictEnforced(guardOptions?.env, env)) {
    resolved.env = { ...(baseEnv ?? {}), PALMO_FORCE_STRICT: "1" };
  } else if (baseEnv !== undefined) {
    resolved.env = baseEnv;
  }

  return resolved;
}

export function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) {
    return raw;
  }

  return raw.replace(
    XML_ENTITY_RE,
    (match, hexDigits: string | undefined, decDigits: string | undefined, named: string | undefined) => {
      if (named !== undefined) {
        switch (named) {
          case "amp":
            return "&";
          case "lt":
            return "<";
          case "gt":
            return ">";
          case "quot":
            return '"';
          case "apos":
            return "'";
          default:
            return match;
        }
      }

      const codePoint =
        hexDigits !== undefined
          ? Number.parseInt(hexDigits, 16)
          : decDigits !== undefined
            ? Number.parseInt(decDigits, 10)
            : Number.NaN;

      if (
        !Number.isInteger(codePoint) ||
        codePoint < 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return match;
      }

      return String.fromCodePoint(codePoint);
    },
  );
}

export function parseUiBounds(raw: string): UiBounds | null {
  const match = BOUNDS_RE.exec(raw.trim());
  if (match === null) {
    return null;
  }

  const left = Number.parseInt(match[1] ?? "", 10);
  const top = Number.parseInt(match[2] ?? "", 10);
  const right = Number.parseInt(match[3] ?? "", 10);
  const bottom = Number.parseInt(match[4] ?? "", 10);

  if (
    !Number.isSafeInteger(left) ||
    !Number.isSafeInteger(top) ||
    !Number.isSafeInteger(right) ||
    !Number.isSafeInteger(bottom)
  ) {
    return null;
  }

  return { left, top, right, bottom };
}

export function simplifyAndroidClassName(rawClass: string): string {
  const trimmed = rawClass.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const dotIdx = trimmed.lastIndexOf(".");
  return dotIdx >= 0 ? trimmed.slice(dotIdx + 1) : trimmed;
}

function shortenResourceId(resourceId: string): string {
  const trimmed = resourceId.trim();
  if (trimmed.length === 0) {
    return "";
  }
  const markerIdx = trimmed.indexOf(":id/");
  if (markerIdx >= 0) {
    const suffix = trimmed.slice(markerIdx + 4);
    if (suffix.length > 0) {
      return suffix;
    }
  }
  return trimmed;
}

function isActionableUiElement(el: UiElement): boolean {
  return el.clickable || el.longClickable || el.editable || el.scrollable || el.checkable;
}

const LOADING_INDICATOR = /(?:^|[^a-z0-9])(?:progress[_-]?indicator|circular[_-]?progress|indeterminate|spinner|skeleton|shimmer|loading|loader)(?:$|[^a-z0-9])/i;
const PROGRESS_BAR = /(?:^|[^a-z0-9])progress[_-]?bar(?:$|[^a-z0-9])/i;
const LOADING_TEXT = /^(?:carregando|loading|aguarde|please wait|buscando|searching|conectando|connecting|inicializando|initializing)[.\u2026\s]*$/i;

export function isUiLoadingIndicator(cls: string, resourceId: string, text: string, actionable = false): boolean {
  const name = simplifyAndroidClassName(cls);
  if (/^(?:spinner|swiperefresh(?:layout)?)$|seekbar|slider/i.test(name)) return false;
  const identity = (name + " " + shortenResourceId(resourceId)).replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  const bar = PROGRESS_BAR.test(identity);
  if (bar && /^(?:\d+(?:[.,]\d+)?%?|[\d:]+)$/.test(text.trim())) return false;
  return !actionable && (LOADING_INDICATOR.test(identity) || bar);
}

// Keep passive loading hints local to the captured array, outside public refs and stateHash.
const loadingTrees = new WeakSet<readonly UiElement[]>();

function daemonSnapshot(
  serial: string,
  tree: Parameters<typeof convertDaemonTreeToUiSnapshot>[1],
  maxNodes: number,
): UiSnapshot {
  // The daemon converter retains unlabeled indicators. Apply the useful-node cap after pruning.
  const snapshot = convertDaemonTreeToUiSnapshot(serial, tree, { maxNodes: Math.max(1, tree.nodes.length) });
  const useful = snapshot.elements.filter(el =>
    isActionableUiElement(el) || el.text.trim() || el.contentDesc.trim() ||
    el.errorText || el.paneTitle || el.heading || !isUiLoadingIndicator(el.class, el.resourceId, el.text));
  const loading = useful.length !== snapshot.elements.length;
  if (!loading && useful.length <= maxNodes) return snapshot;
  const elements = useful.slice(0, maxNodes).map((el, i) => ({ ...el, ref: `e${i + 1}` }));
  if (loading) loadingTrees.add(elements);
  return {
    ...snapshot, elements, elementCount: elements.length, stateHash: computeUiStateHash(elements),
    truncated: snapshot.truncated || useful.length > maxNodes,
  };
}

export function assessUiReadiness({ elements }: Pick<UiSnapshot, "elements">): {
  ready: boolean;
  reason: "ok" | "empty" | "splash_like" | "loading_indicator" | "loading_text";
} {
  if (elements.length === 0) {
    return { ready: false, reason: loadingTrees.has(elements) ? "loading_indicator" : "empty" };
  }
  const hasLabelContent = (el: UiElement) => el.text.trim().length > 0 || el.contentDesc.trim().length > 0 ||
    Boolean(el.errorText?.trim()) || Boolean(el.paneTitle?.trim());
  const loading = (value: string) => LOADING_TEXT.test(value.trim().replace(/\s+/g, " "));
  const loadingText = (el: UiElement) => loading(el.text) || loading(el.contentDesc);
  const hasContent = (el: UiElement) => hasLabelContent(el) && !loadingText(el) &&
    !isUiLoadingIndicator(el.class, el.resourceId, el.text);
  if (elements.some(el => el.enabled !== false && (el.editable ||
      ((el.clickable || el.longClickable || el.checkable) && hasContent(el))))) {
    return { ready: true, reason: "ok" };
  }
  const hasLoadingIndicator = loadingTrees.has(elements) || elements.some(el =>
    el.enabled !== false && isUiLoadingIndicator(el.class, el.resourceId, el.text));
  if (hasLoadingIndicator && !elements.some(hasContent)) {
    return { ready: false, reason: "loading_indicator" };
  }
  if (elements.some(loadingText)) return { ready: false, reason: "loading_text" };
  const dialog = elements.some(el => /^(?:alertTitle|message|dialog_title|dialog_message)$/i.test(shortenResourceId(el.resourceId)));
  if (elements.length <= 2 && !dialog && !elements.some(el => el.enabled !== false && el.scrollable)) {
    return { ready: false, reason: "splash_like" };
  }
  return { ready: true, reason: "ok" };
}

export function uiSemantics(errorText: unknown, paneTitle: unknown, heading: unknown) {
  return {
    ...(typeof errorText === "string" && errorText.trim() ? { errorText } : {}),
    ...(typeof paneTitle === "string" && paneTitle.trim() ? { paneTitle } : {}),
    ...(heading === true ? { heading: true } : {}),
  };
}

function uiLabelKey(el: UiElement): string {
  const { left, top, right, bottom } = el.bounds;
  return JSON.stringify([left, top, right, bottom, el.text.trim(), el.contentDesc.trim(), el.enabled]);
}

/**
 * Elements worth showing in `compact`. Drops only static nodes that have no label, or that
 * repeat the label and bounds of another element. Refs are never renumbered.
 */
function selectCompactUiElements(elements: readonly UiElement[]): UiElement[] {
  const mustKeep = (el: UiElement): boolean =>
    isActionableUiElement(el) || el.focused || el.checked || el.selected ||
    Boolean(el.errorText || el.paneTitle || el.heading);
  const shownLabels = new Set(elements.filter(mustKeep).map(uiLabelKey));

  return elements.filter((el) => {
    if (mustKeep(el)) {
      return true;
    }
    if (el.text.trim().length === 0 && el.contentDesc.trim().length === 0) {
      return false;
    }
    const key = uiLabelKey(el);
    if (shownLabels.has(key)) {
      return false;
    }
    shownLabels.add(key);
    return true;
  });
}

export function formatCompactUiElement(el: UiElement): string {
  const parts: string[] = [el.ref, el.class.length > 0 ? el.class : "Node"];

  if (el.text.length > 0) {
    parts.push(JSON.stringify(el.text));
  }
  const trimmedDesc = el.contentDesc.trim();
  if (trimmedDesc.length > 0 && trimmedDesc !== el.text.trim()) {
    parts.push(`desc=${JSON.stringify(el.contentDesc)}`);
  }
  if (el.errorText?.trim()) parts.push(`err=${JSON.stringify(el.errorText)}`);
  if (el.paneTitle?.trim()) parts.push(`pane=${JSON.stringify(el.paneTitle)}`);
  if (el.heading) parts.push("h");
  const shortId = isActionableUiElement(el) ? shortenResourceId(el.resourceId) : "";
  if (shortId.length > 0) {
    parts.push(`#${shortId}`);
  }

  parts.push(`@(${el.center.x},${el.center.y})`);
  if (el.scrollable) {
    parts.push(`[${el.bounds.left},${el.bounds.top},${el.bounds.right},${el.bounds.bottom}]`);
  }

  const flags: string[] = [];
  if (el.clickable) flags.push("click");
  if (el.longClickable) flags.push("longClick");
  if (el.editable) flags.push("edit");
  if (el.scrollable) flags.push("scroll");
  if (el.checkable) flags.push("check");
  if (el.checked) flags.push("checked");
  if (el.focused) flags.push("focus");
  if (el.selected) flags.push("selected");
  if (!el.enabled) flags.push("disabled");
  if (flags.length > 0) {
    parts.push(`[${flags.join(",")}]`);
  }

  return parts.join(" ");
}

export function formatCompactUiSnapshot(snapshot: UiSnapshot): CompactUiSnapshot {
  const compact: {
    format: "compact";
    serial: string;
    stateHash: string;
    capturedAt: string;
    rotation: number | null;
    totalNodes: number;
    elementCount: number;
    truncated: boolean;
    elements: readonly string[];
    cleanupWarning?: string;
  } = {
    format: "compact",
    serial: snapshot.serial,
    stateHash: snapshot.stateHash,
    capturedAt: snapshot.capturedAt,
    rotation: snapshot.rotation,
    totalNodes: snapshot.totalNodes,
    elementCount: snapshot.elementCount,
    truncated: snapshot.truncated,
    elements: selectCompactUiElements(snapshot.elements).map(formatCompactUiElement),
  };
  if (snapshot.cleanupWarning !== undefined) {
    compact.cleanupWarning = snapshot.cleanupWarning;
  }
  return compact;
}

interface IndexedUiElement {
  readonly el: UiElement;
  readonly index: number;
}

interface UiElementPair {
  readonly previous: IndexedUiElement;
  readonly current: IndexedUiElement;
}

/** Pair equal keys by nearest center, breaking ties in document order; an `undefined` key never pairs. */
function pairUiElements(
  previous: readonly IndexedUiElement[],
  current: readonly IndexedUiElement[],
  keyOf: (el: UiElement) => string | undefined,
): {
  readonly pairs: readonly UiElementPair[];
  readonly previousRest: readonly IndexedUiElement[];
  readonly currentRest: readonly IndexedUiElement[];
} {
  const candidates = new Map<string, IndexedUiElement[]>();
  for (const item of previous) {
    const key = keyOf(item.el);
    if (key === undefined) continue;
    const bucket = candidates.get(key);
    if (bucket === undefined) {
      candidates.set(key, [item]);
    } else {
      bucket.push(item);
    }
  }

  const pairs: UiElementPair[] = [];
  const paired = new Set<IndexedUiElement>();
  const currentRest: IndexedUiElement[] = [];
  for (const item of current) {
    const key = keyOf(item.el);
    const bucket = key === undefined ? undefined : candidates.get(key);
    let nearest = 0;
    let distance = Infinity;
    if (bucket && bucket.length > 1) {
      for (const [i, candidate] of bucket.entries()) {
        const dx = candidate.el.center.x - item.el.center.x;
        const dy = candidate.el.center.y - item.el.center.y;
        const squared = dx * dx + dy * dy;
        if (squared < distance) {
          nearest = i;
          distance = squared;
          if (distance === 0) break;
        }
      }
    }
    const match = bucket?.splice(nearest, 1)[0];
    if (match === undefined) {
      currentRest.push(item);
    } else {
      paired.add(match);
      pairs.push({ previous: match, current: item });
    }
  }
  return { pairs, previousRest: previous.filter((item) => !paired.has(item)), currentRest };
}

function formatUiRefShifts(pairs: readonly UiElementPair[]): string[] {
  const ordered = pairs.toSorted((a, b) => a.previous.index - b.previous.index);
  const runs: { first: UiElementPair; last: UiElementPair }[] = [];
  const offsetOf = (pair: UiElementPair): number => pair.current.index - pair.previous.index;
  for (const pair of ordered) {
    const run = runs.at(-1);
    if (
      run !== undefined && offsetOf(run.last) === offsetOf(pair) &&
      pair.previous.index === run.last.previous.index + 1
    ) {
      run.last = pair;
    } else {
      runs.push({ first: pair, last: pair });
    }
  }
  return runs
    .filter(({ first }) => offsetOf(first) !== 0)
    .map(({ first, last }) =>
      first === last
        ? `${first.previous.el.ref}→${first.current.el.ref}`
        : `${first.previous.el.ref}..${last.previous.el.ref}→${first.current.el.ref}..${last.current.el.ref}`,
    );
}

export function formatDeltaUiSnapshot(previous: UiSnapshot, current: UiSnapshot): DeltaUiSnapshot {
  if (previous.serial !== current.serial) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Cannot compute a UI delta between snapshots of different devices.",
      retryable: false,
    });
  }

  let added: readonly string[] = [];
  let removed: readonly string[] = [];
  let changed: readonly string[] = [];
  let refShifts: readonly string[] = [];

  if (previous.stateHash !== current.stateHash) {
    const project = (snapshot: UiSnapshot): IndexedUiElement[] => {
      const shown = new Set(selectCompactUiElements(snapshot.elements));
      return snapshot.elements
        .map((el, index) => ({ el, index }))
        .filter(({ el }) => shown.has(el));
    };

    // Identical apart from the ref, which shifts whenever an earlier element comes or goes.
    const same = pairUiElements(project(previous), project(current), (el) =>
      JSON.stringify({ ...el, ref: "" }),
    );
    // Same place, different content or flags.
    const inPlace = pairUiElements(same.previousRest, same.currentRest, (el) =>
      JSON.stringify([el.class, el.resourceId, el.bounds]),
    );
    // Same identity, different place (e.g. after a scroll). Anonymous nodes have none.
    const moved = pairUiElements(inPlace.previousRest, inPlace.currentRest, (el) =>
      el.resourceId === "" && el.text === "" && el.contentDesc === ""
        ? undefined
        : JSON.stringify([el.class, el.resourceId, el.text, el.contentDesc]),
    );

    const changedPairs = [...inPlace.pairs, ...moved.pairs].toSorted(
      (a, b) => a.current.index - b.current.index,
    );
    added = moved.currentRest.map(({ el }) => formatCompactUiElement(el));
    removed = moved.previousRest.map(({ el }) => el.ref);
    changed = changedPairs.map((pair) => formatCompactUiElement(pair.current.el));
    refShifts = formatUiRefShifts([...same.pairs, ...changedPairs]);
  }

  return {
    format: "delta",
    serial: current.serial,
    rotation: current.rotation,
    baseStateHash: previous.stateHash,
    stateHash: current.stateHash,
    totalElements: current.elements.length,
    unchangedCount: current.elements.length - added.length - changed.length,
    added,
    removed,
    changed,
    ...(refShifts.length > 0 ? { refShifts } : {}),
    ...(previous.truncated || current.truncated ? { truncated: true as const } : {}),
    ...(current.cleanupWarning !== undefined ? { cleanupWarning: current.cleanupWarning } : {}),
  };
}

export interface FormatUiSnapshotWithDeltaOptions {
  readonly cache: UiSnapshotCache;
  readonly sinceStateHash: string;
  /** Guard mode `current` was captured with; bases from any other mode are ignored. */
  readonly guardMode: GuardMode;
  readonly maxNodes?: number;
}

/** Delta against `sinceStateHash`, or a full `compact` snapshot stating why there is none. */
export function formatUiSnapshotWithDelta(
  current: UiSnapshot,
  options: FormatUiSnapshotWithDeltaOptions,
): DeltaUiSnapshot | CompactUiSnapshot {
  const fallback = (deltaFallback: UiDeltaFallbackReason): CompactUiSnapshot => ({
    ...formatCompactUiSnapshot(current),
    deltaFallback,
  });

  // Captures cache themselves before being formatted, so `current` is not a base for itself.
  const bases = options.cache
    .getHistory(current.serial, validateMaxNodes(options.maxNodes), options.guardMode)
    .filter((entry) => entry.snapshot !== current);
  if (bases.length === 0) {
    return fallback("cache_miss");
  }
  const base = bases.find((entry) => entry.snapshot.stateHash === options.sinceStateHash);
  if (base === undefined) {
    return fallback("hash_mismatch");
  }
  if (base.snapshot.rotation !== current.rotation) {
    return fallback("rotation_changed");
  }
  return formatDeltaUiSnapshot(base.snapshot, current);
}

export function computeUiStateHash(elements: readonly UiElement[]): string {
  const canonical = elements.map((el) => [
    el.ref,
    el.class,
    el.text,
    el.contentDesc,
    el.resourceId,
    el.bounds.left,
    el.bounds.top,
    el.bounds.right,
    el.bounds.bottom,
    el.center.x,
    el.center.y,
    el.clickable,
    el.editable,
    el.scrollable,
    el.enabled,
    el.focused,
    el.checked,
    el.selected,
    el.checkable,
    el.longClickable,
    ...(el.errorText || el.paneTitle || el.heading
      ? [el.errorText ?? "", el.paneTitle ?? "", el.heading === true] : []),
  ]);

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

function validateMaxNodes(maxNodes: number | undefined): number {
  const resolved = maxNodes ?? DEFAULT_MAX_UI_NODES;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(resolved)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }
  return resolved;
}

function validateOptionalTimeout(timeoutMs: number | undefined): void {
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid timeoutMs value: ${String(timeoutMs)}.`,
      retryable: false,
    });
  }
}

function isXmlWhitespace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function skipWhitespace(xml: string, pos: number): number {
  let idx = pos;
  while (idx < xml.length && isXmlWhitespace(xml[idx])) {
    idx += 1;
  }
  return idx;
}

interface ParsedOpeningTag {
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly selfClosing: boolean;
  readonly nextIndex: number;
}

function parseOpeningTag(xml: string, startIndex: number): ParsedOpeningTag {
  let i = startIndex + 1; // skip '<'
  const nameStart = i;
  while (i < xml.length) {
    const ch = xml[i];
    if (ch === undefined || isXmlWhitespace(ch) || ch === "/" || ch === ">") {
      break;
    }
    i += 1;
  }

  const name = xml.slice(nameStart, i);
  if (!TAG_NAME_RE.test(name)) {
    throw new PalmoError({
      code: "UI_DUMP_FAILED",
      message: `Malformed XML tag name near offset ${startIndex}.`,
      retryable: true,
    });
  }

  const attributes: Record<string, string> = {};

  while (i < xml.length) {
    i = skipWhitespace(xml, i);
    const ch = xml[i];
    if (ch === undefined) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Unterminated XML tag <${name}>.`,
        retryable: true,
      });
    }

    if (ch === ">") {
      return { name, attributes, selfClosing: false, nextIndex: i + 1 };
    }

    if (ch === "/") {
      if (xml[i + 1] !== ">") {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: `Malformed self-closing XML tag <${name}> near offset ${i}.`,
          retryable: true,
        });
      }
      return { name, attributes, selfClosing: true, nextIndex: i + 2 };
    }

    const attrStart = i;
    while (i < xml.length) {
      const c = xml[i];
      if (c === undefined || isXmlWhitespace(c) || c === "=" || c === "/" || c === ">") {
        break;
      }
      i += 1;
    }

    const attrName = xml.slice(attrStart, i);
    if (!ATTR_NAME_RE.test(attrName)) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Malformed XML attribute name "${attrName}" in <${name}>.`,
        retryable: true,
      });
    }

    i = skipWhitespace(xml, i);
    if (xml[i] !== "=") {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Expected "=" after attribute "${attrName}" in <${name}>.`,
        retryable: true,
      });
    }
    i = skipWhitespace(xml, i + 1);

    const quote = xml[i];
    if (quote !== '"' && quote !== "'") {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Expected quoted value for attribute "${attrName}" in <${name}>.`,
        retryable: true,
      });
    }

    const valStart = i + 1;
    const valEnd = xml.indexOf(quote, valStart);
    if (valEnd === -1) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Unterminated value for attribute "${attrName}" in <${name}>.`,
        retryable: true,
      });
    }

    attributes[attrName] = decodeXmlEntities(xml.slice(valStart, valEnd));
    i = valEnd + 1;
  }

  throw new PalmoError({
    code: "UI_DUMP_FAILED",
    message: `Unterminated XML tag <${name}>.`,
    retryable: true,
  });
}

export function parseUiHierarchyXml(
  xml: string,
  options: ParseUiHierarchyOptions = {},
): ParsedUiHierarchy {
  const maxNodes = validateMaxNodes(options.maxNodes);

  let sawHierarchyOpen = false;
  let sawHierarchyClosed = false;
  let inHierarchy = false;
  let rotation: number | null = null;
  let totalNodes = 0;
  let truncated = false;
  const openTags: string[] = [];
  const elements: UiElement[] = [];

  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      break;
    }
    i = lt;

    if (xml.startsWith("<!--", i)) {
      const endComment = xml.indexOf("-->", i + 4);
      if (endComment === -1) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unterminated XML comment in uiautomator dump.",
          retryable: true,
        });
      }
      i = endComment + 3;
      continue;
    }

    if (xml.startsWith("<?", i)) {
      const endPi = xml.indexOf("?>", i + 2);
      if (endPi === -1) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unterminated XML processing instruction in uiautomator dump.",
          retryable: true,
        });
      }
      i = endPi + 2;
      continue;
    }

    if (xml.startsWith("<![CDATA[", i)) {
      const endCdata = xml.indexOf("]]>", i + 9);
      if (endCdata === -1) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unterminated CDATA section in uiautomator dump.",
          retryable: true,
        });
      }
      i = endCdata + 3;
      continue;
    }

    if (xml.startsWith("<!", i)) {
      const endDecl = xml.indexOf(">", i + 2);
      if (endDecl === -1) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unterminated XML declaration in uiautomator dump.",
          retryable: true,
        });
      }
      i = endDecl + 1;
      continue;
    }

    if (xml.startsWith("</", i)) {
      const endClose = xml.indexOf(">", i + 2);
      if (endClose === -1) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unterminated XML closing tag in uiautomator dump.",
          retryable: true,
        });
      }
      const closeName = xml.slice(i + 2, endClose).trim();
      if (!TAG_NAME_RE.test(closeName)) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: `Malformed XML closing tag "</${closeName}>" in uiautomator dump.`,
          retryable: true,
        });
      }
      const expectedOpen = openTags.pop();
      if (expectedOpen === undefined || expectedOpen !== closeName) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: `Mismatched XML closing tag "</${closeName}>" (expected ${expectedOpen !== undefined ? `"</${expectedOpen}>"` : "no open tag"}).`,
          retryable: true,
        });
      }
      if (closeName === "hierarchy") {
        sawHierarchyClosed = true;
        inHierarchy = false;
      }
      i = endClose + 1;
      continue;
    }

    const tag = parseOpeningTag(xml, i);
    i = tag.nextIndex;

    if (tag.name === "hierarchy") {
      if (sawHierarchyOpen || openTags.length > 0) {
        throw new PalmoError({
          code: "UI_DUMP_FAILED",
          message: "Unexpected duplicate or nested <hierarchy> element in uiautomator dump.",
          retryable: true,
        });
      }
      sawHierarchyOpen = true;
      const rotRaw = tag.attributes.rotation;
      if (rotRaw !== undefined && /^\d+$/.test(rotRaw.trim())) {
        rotation = Number.parseInt(rotRaw.trim(), 10);
      }
      if (tag.selfClosing) {
        sawHierarchyClosed = true;
        inHierarchy = false;
      } else {
        openTags.push(tag.name);
        inHierarchy = true;
      }
      continue;
    }

    if (!inHierarchy) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Unexpected XML element <${tag.name}> outside <hierarchy>.`,
        retryable: true,
      });
    }

    if (!tag.selfClosing) {
      openTags.push(tag.name);
    }

    if (tag.name === "node") {
      totalNodes += 1;

      const rawBounds = tag.attributes.bounds;
      if (rawBounds === undefined) {
        continue;
      }
      const bounds = parseUiBounds(rawBounds);
      if (bounds === null) {
        continue;
      }

      const width = bounds.right - bounds.left;
      const height = bounds.bottom - bounds.top;
      if (width <= 0 || height <= 0 || bounds.right <= 0 || bounds.bottom <= 0) {
        continue;
      }

      const rawClass = tag.attributes.class ?? "";
      const password = tag.attributes.password === "true";
      const text = password ? "" : tag.attributes.text ?? "";
      const contentDesc = password ? "" : tag.attributes["content-desc"] ?? "";
      const semantics = uiSemantics(
        password ? undefined : tag.attributes["error-text"] ?? tag.attributes.errorText ?? tag.attributes.error,
        tag.attributes["pane-title"] ?? tag.attributes.paneTitle,
        tag.attributes.heading === "true",
      );
      const resourceId = tag.attributes["resource-id"] ?? "";
      const clickable = tag.attributes.clickable === "true";
      const longClickable = tag.attributes["long-clickable"] === "true";
      const scrollable = tag.attributes.scrollable === "true";
      const checkable = tag.attributes.checkable === "true";
      const checked = tag.attributes.checked === "true";
      const enabled = tag.attributes.enabled !== "false";
      const focused = tag.attributes.focused === "true";
      const selected = tag.attributes.selected === "true";
      const editable =
        tag.attributes.editable === "true" || EDITABLE_CLASS_RE.test(rawClass.trim());

      const isUseful =
        clickable ||
        longClickable ||
        editable ||
        scrollable ||
        checkable ||
        text.trim().length > 0 ||
        contentDesc.trim().length > 0 ||
        semantics.errorText || semantics.paneTitle || semantics.heading;

      if (!isUseful) {
        if (enabled && isUiLoadingIndicator(rawClass, resourceId, text)) loadingTrees.add(elements);
        continue;
      }

      if (elements.length >= maxNodes) {
        truncated = true;
        continue;
      }

      const ref = `e${elements.length + 1}`;
      const center: UiPoint = {
        x: Math.max(0, Math.floor((bounds.left + bounds.right) / 2)),
        y: Math.max(0, Math.floor((bounds.top + bounds.bottom) / 2)),
      };

      elements.push({
        ref,
        class: simplifyAndroidClassName(rawClass),
        text,
        contentDesc,
        ...semantics,
        resourceId,
        bounds,
        center,
        clickable,
        editable,
        scrollable,
        enabled,
        focused,
        checked,
        selected,
        checkable,
        longClickable,
      });
    }
  }

  if (!sawHierarchyOpen || !sawHierarchyClosed || openTags.length > 0) {
    throw new PalmoError({
      code: "UI_DUMP_FAILED",
      message: "Invalid or incomplete uiautomator XML hierarchy.",
      retryable: true,
    });
  }

  const stateHash = computeUiStateHash(elements);

  return {
    rotation,
    totalNodes,
    elementCount: elements.length,
    truncated,
    elements,
    stateHash,
  };
}

function firstNonEmptyLine(text: string): string | null {
  const line = text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ?? null;
}

function firstErrorLine(stdout: string, stderr: string): string {
  return firstNonEmptyLine(stderr) ?? firstNonEmptyLine(stdout) ?? "unknown error";
}

function sanitizeCleanupReason(raw: string): string {
  const line = firstNonEmptyLine(raw) ?? "unknown error";
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

function reportCleanupWarning(
  warning: string,
  onCleanupWarning?: (warning: string) => void,
): void {
  if (onCleanupWarning !== undefined) {
    onCleanupWarning(warning);
    return;
  }
  process.stderr.write(`[palmo] warning: ${warning}\n`);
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
  const shellOpts: ShellExecOptions | undefined =
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;

  // Pre-flight guard before dumping UI hierarchy.
  const preFlight = await assertUiAllowed(transport, serial, accessOptions);

  // Fast path: resident DEX UiAutomation daemon (falls back cleanly to uiautomator dump).
  if (options.uiDaemonManager !== undefined) {
    const daemonMode = resolveUiDaemonMode(
      options.env ?? options.guardOptions?.env,
      options.uiDaemonMode,
    );
    if (daemonMode !== "off") {
      let daemonTree: Awaited<ReturnType<UiDaemonManager["captureTree"]>> | undefined;
      try {
        // Do NOT pass the user's useful-element maxNodes limit as the daemon's
        // raw node traversal cap; the daemon uses its internal safety ceiling
        // and TypeScript applies maxNodes after filtering useful elements.
        const daemonOpts: {
          includeInvisible: boolean;
          timeoutMs?: number;
          env?: NodeJS.ProcessEnv;
        } = {
          includeInvisible: false,
        };
        if (options.timeoutMs !== undefined) {
          daemonOpts.timeoutMs = options.timeoutMs;
        }
        const effectiveEnv = options.env ?? options.guardOptions?.env;
        if (effectiveEnv !== undefined) {
          daemonOpts.env = effectiveEnv;
        }
        daemonTree = await options.uiDaemonManager.captureTree(
          transport,
          serial,
          daemonOpts,
        );
      } catch (error) {
        if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
          throw error;
        }
        daemonTree = undefined;
      }

      if (daemonTree !== undefined) {
        let daemonPostFlightContext: UiWindowContext | undefined;
        // Post-flight TOCTOU guard in strict mode: discard tree if a sensitive screen opened mid-read.
        if (accessOptions.mode === "strict") {
          const postFlight = await assertUiAllowed(transport, serial, accessOptions);
          daemonPostFlightContext = postFlight.windowContext;
        }

        const snapshot = daemonSnapshot(serial, daemonTree, maxNodes);
        const windowContext = daemonPostFlightContext ?? preFlight.windowContext;
        const contextChangedDuringCapture =
          accessOptions.mode === "strict" &&
          preFlight.windowContext !== undefined &&
          daemonPostFlightContext !== undefined &&
          !areUiWindowContextsEquivalent(preFlight.windowContext, daemonPostFlightContext);

        const result: {
          snapshot: UiSnapshot;
          windowContext?: UiWindowContext;
          contextChangedDuringCapture: boolean;
        } = {
          snapshot,
          contextChangedDuringCapture,
        };
        if (windowContext !== undefined) {
          result.windowContext = windowContext;
        }
        return result;
      }
    }
  }

  const remotePath = `/data/local/tmp/palmo-ui-${randomBytes(8).toString("hex")}.xml`;
  let rawXml: string;
  let postFlightWindowContext: UiWindowContext | undefined;
  let cleanupWarning: string | undefined;
  let cleanupPromise: Promise<string | undefined> | null = null;
  const startCleanup = (allowConcurrent = false): Promise<string | undefined> => {
    if (cleanupPromise === null) {
      const rmCmd = buildShellCommand(["rm", "-f", remotePath]);
      try {
        cleanupPromise = Promise.resolve(
          transport.shell(
            serial,
            rmCmd,
            allowConcurrent
              ? { timeoutMs: DEFAULT_UI_CLEANUP_TIMEOUT_MS, allowConcurrent: true }
              : { timeoutMs: DEFAULT_UI_CLEANUP_TIMEOUT_MS },
          ),
        ).then(
          (rmRes) => {
            if (rmRes.truncated) {
              return `Failed to confirm removal of temporary UI XML "${remotePath}" on device "${serial}" (cleanup output truncated).`;
            }
            if (rmRes.exitCode !== null && rmRes.exitCode !== 0) {
              // Never include rmRes.stdout or UI XML content in cleanup warnings.
              const stderrLine = firstNonEmptyLine(rmRes.stderr);
              const detail =
                stderrLine !== null
                  ? `exit code ${rmRes.exitCode}: ${sanitizeCleanupReason(stderrLine)}`
                  : `exit code ${rmRes.exitCode}`;
              return `Failed to remove temporary UI XML "${remotePath}" on device "${serial}" (${detail}).`;
            }
            return undefined;
          },
          (error: unknown) => {
            const detail =
              error instanceof PalmoError
                ? error.code
                : sanitizeCleanupReason(error instanceof Error ? error.message : String(error));
            return `Failed to remove temporary UI XML "${remotePath}" on device "${serial}" (${detail}).`;
          },
        );
      } catch (error) {
        const detail =
          error instanceof PalmoError
            ? error.code
            : sanitizeCleanupReason(error instanceof Error ? error.message : String(error));
        cleanupPromise = Promise.resolve(
          `Failed to remove temporary UI XML "${remotePath}" on device "${serial}" (${detail}).`,
        );
      }
    }
    return cleanupPromise;
  };

  try {
    const dumpCmd = buildShellCommand(["uiautomator", "dump", remotePath]);
    const dumpRes = await transport.shell(serial, dumpCmd, shellOpts);

    if (
      (dumpRes.exitCode !== null && dumpRes.exitCode !== 0) ||
      dumpRes.truncated ||
      UIAUTOMATOR_ERROR_RE.test(dumpRes.stdout) ||
      UIAUTOMATOR_ERROR_RE.test(dumpRes.stderr)
    ) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `uiautomator dump failed on device "${serial}": ${firstErrorLine(dumpRes.stdout, dumpRes.stderr)}`,
        retryable: true,
      });
    }

    const catCmd = buildShellCommand(["cat", remotePath]);
    const catOpts: ShellExecOptions =
      options.timeoutMs !== undefined
        ? { timeoutMs: options.timeoutMs, maxOutputBytes: MAX_UI_XML_BYTES }
        : { maxOutputBytes: MAX_UI_XML_BYTES };
    const catRes = await transport.shell(serial, catCmd, catOpts);

    if (catRes.truncated) {
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `uiautomator XML exceeded the ${MAX_UI_XML_BYTES}-byte safe buffer limit on device "${serial}".`,
        retryable: false,
      });
    }

    if (
      (catRes.exitCode !== null && catRes.exitCode !== 0) ||
      catRes.stdout.trim().length === 0
    ) {
      // Never include catRes.stdout here: it may contain partial UI XML captured before post-flight guard.
      const stderrDetail = firstNonEmptyLine(catRes.stderr);
      const reason =
        stderrDetail !== null
          ? stderrDetail
          : catRes.exitCode !== null && catRes.exitCode !== 0
            ? `exit code ${catRes.exitCode}`
            : "empty output";
      throw new PalmoError({
        code: "UI_DUMP_FAILED",
        message: `Failed to read uiautomator XML from "${remotePath}": ${reason}`,
        retryable: true,
      });
    }

    // Post-flight TOCTOU guard in strict mode: discard captured XML if a sensitive screen opened mid-dump.
    // Start remote temp XML cleanup concurrently once cat has finished reading it.
    if (accessOptions.mode === "strict") {
      const postFlightPromise = assertUiAllowed(transport, serial, accessOptions);
      const cleanup = startCleanup(true);
      try {
        const postFlight = await postFlightPromise;
        postFlightWindowContext = postFlight.windowContext;
      } finally {
        cleanupWarning = await cleanup;
      }
    }

    rawXml = catRes.stdout;
  } finally {
    const finalWarning = await startCleanup();
    if (cleanupWarning === undefined && finalWarning !== undefined) {
      cleanupWarning = finalWarning;
    }
    if (cleanupWarning !== undefined) {
      reportCleanupWarning(cleanupWarning, options.onCleanupWarning);
    }
  }

  const parsed = parseUiHierarchyXml(rawXml, { maxNodes });
  const snapshot: {
    serial: string;
    stateHash: string;
    capturedAt: string;
    rotation: number | null;
    totalNodes: number;
    elementCount: number;
    truncated: boolean;
    elements: readonly UiElement[];
    cleanupWarning?: string;
  } = {
    serial,
    stateHash: parsed.stateHash,
    capturedAt: new Date().toISOString(),
    rotation: parsed.rotation,
    totalNodes: parsed.totalNodes,
    elementCount: parsed.elementCount,
    truncated: parsed.truncated,
    elements: parsed.elements,
  };
  if (cleanupWarning !== undefined) {
    snapshot.cleanupWarning = cleanupWarning;
  }

  const windowContext = postFlightWindowContext ?? preFlight.windowContext;
  const contextChangedDuringCapture =
    accessOptions.mode === "strict" &&
    preFlight.windowContext !== undefined &&
    postFlightWindowContext !== undefined &&
    !areUiWindowContextsEquivalent(preFlight.windowContext, postFlightWindowContext);

  const result: {
    snapshot: UiSnapshot;
    windowContext?: UiWindowContext;
    contextChangedDuringCapture: boolean;
    cleanupWarning?: string;
  } = {
    snapshot,
    contextChangedDuringCapture,
  };
  if (windowContext !== undefined) {
    result.windowContext = windowContext;
  }
  if (cleanupWarning !== undefined) {
    result.cleanupWarning = cleanupWarning;
  }
  return result;
}

export interface CaptureSettledUiSnapshotOptions extends CaptureUiSnapshotOptions {
  readonly settleTimeoutMs?: number;
  readonly waitForReady?: boolean;
  readonly quietMs?: number;
  readonly expectedPackage?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SettledUiSnapshotWithContext extends UiSnapshotWithContext {
  readonly settleAbortedByError: boolean;
  readonly usedDaemonWaitSettle: boolean;
  /** Only a confirmed, non-timeout daemon response establishes event-driven stability. */
  readonly daemonSettled?: boolean;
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

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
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

  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);
  const expectedPackage = options.expectedPackage?.trim();
  const normalizedExpectedPackage =
    expectedPackage !== undefined && expectedPackage.length > 0 ? expectedPackage : undefined;

  const waitForReady = options.waitForReady ?? settleTimeoutMs > 0;
  const startMs = Date.now();
  let daemonCapture: SettledUiSnapshotWithContext | undefined;
  let daemonElapsedMs = 0;

  // Fast path: event-driven wait_settle on resident UiDaemon (when settleTimeoutMs > 0).
  if (settleTimeoutMs > 0 && options.uiDaemonManager !== undefined) {
    const effectiveEnv = options.env ?? options.guardOptions?.env;
    const daemonMode = resolveUiDaemonMode(effectiveEnv, options.uiDaemonMode);
    const daemonAvailable =
      daemonMode !== "off" &&
      (typeof options.uiDaemonManager.isAvailable === "function"
        ? await options.uiDaemonManager.isAvailable(effectiveEnv)
        : true);
    if (daemonAvailable) {
      const preFlight = await assertUiAllowed(transport, serial, accessOptions);

      let daemonSettle: Awaited<ReturnType<UiDaemonManager["waitSettle"]>> | undefined;
      try {
        const settleOpts: {
          timeoutMs: number;
          quietMs?: number;
          waitLoading?: boolean;
          minInteractiveNodes?: number;
          expectedPackage?: string;
          includeInvisible: boolean;
          rpcTimeoutMs?: number;
          env?: NodeJS.ProcessEnv;
        } = {
          timeoutMs: settleTimeoutMs,
          ...(waitForReady ? { waitLoading: true, minInteractiveNodes: 1 } : {}),
          includeInvisible: false,
        };
        if (options.quietMs !== undefined) settleOpts.quietMs = options.quietMs;
        if (normalizedExpectedPackage !== undefined) {
          settleOpts.expectedPackage = normalizedExpectedPackage;
        }
        if (options.timeoutMs !== undefined) {
          settleOpts.rpcTimeoutMs = Math.max(options.timeoutMs, settleTimeoutMs + 2_000);
        }
        if (effectiveEnv !== undefined) settleOpts.env = effectiveEnv;

        daemonSettle = await options.uiDaemonManager.waitSettle(
          transport,
          serial,
          settleOpts,
        );
      } catch (error) {
        if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
          throw error;
        }
        daemonSettle = undefined;
      }

      if (daemonSettle !== undefined) {
        let daemonPostFlightContext: UiWindowContext | undefined;
        // Post-flight TOCTOU guard in strict mode: discard tree if a sensitive screen opened while waiting.
        if (accessOptions.mode === "strict") {
          const postFlight = await assertUiAllowed(transport, serial, accessOptions);
          daemonPostFlightContext = postFlight.windowContext;
        }

        const snapshot = daemonSnapshot(serial, daemonSettle, maxNodes);
        const windowContext = daemonPostFlightContext ?? preFlight.windowContext;
        const contextChangedDuringCapture =
          accessOptions.mode === "strict" &&
          preFlight.windowContext !== undefined &&
          daemonPostFlightContext !== undefined &&
          !areUiWindowContextsEquivalent(preFlight.windowContext, daemonPostFlightContext);

        const result: {
          snapshot: UiSnapshot;
          windowContext?: UiWindowContext;
          contextChangedDuringCapture: boolean;
          settleAbortedByError: boolean;
          usedDaemonWaitSettle: boolean;
          daemonSettled: boolean;
        } = {
          snapshot,
          contextChangedDuringCapture,
          settleAbortedByError: false,
          usedDaemonWaitSettle: true,
          daemonSettled: daemonSettle.settled === true && daemonSettle.timedOut !== true,
        };
        if (windowContext !== undefined) {
          result.windowContext = windowContext;
        }
        daemonElapsedMs = Math.max(0, daemonSettle.elapsedMs ?? 0);
        const remainingMs = settleTimeoutMs - Math.max(Date.now() - startMs, daemonElapsedMs);
        if (daemonSettle.timedOut || remainingMs <= 0) return result;
        // Confirm only an allowed transition. Never reuse the tree captured across it.
        if (
          contextChangedDuringCapture && preFlight.windowContext && daemonPostFlightContext &&
          (isSamePackageUiTransitionAllowed(preFlight.windowContext, daemonPostFlightContext) ||
            (accessOptions.mode === "strict" && normalizedExpectedPackage !== undefined &&
              isGuardedCrossPackageTransitionAllowed(
                preFlight.windowContext, daemonPostFlightContext, normalizedExpectedPackage)))
        ) {
          // The post-flight guard is also the pre-flight for this immediate confirmation.
          const before = daemonPostFlightContext;
          const confirmationStart = Date.now();
          let tree: Awaited<ReturnType<UiDaemonManager["captureTree"]>>;
          try {
            tree = await options.uiDaemonManager.captureTree(transport, serial, {
              includeInvisible: false,
              timeoutMs: Math.min(options.timeoutMs ?? remainingMs, remainingMs),
              ...(effectiveEnv !== undefined ? { env: effectiveEnv } : {}),
            });
          } catch (error) {
            if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") throw error;
            return result;
          }
          if (Date.now() - confirmationStart >= remainingMs) return result;
          // The access check has its own timeout. Its duration counts against further polling.
          const after = (await assertUiAllowed(transport, serial, accessOptions)).windowContext;
          daemonElapsedMs += Date.now() - confirmationStart;
          if (after && areUiWindowContextsEquivalent(before, after)) {
            result.snapshot = daemonSnapshot(serial, tree, maxNodes);
            result.windowContext = after;
            result.contextChangedDuringCapture = false;
          }
        }
        if (
          result.contextChangedDuringCapture || !waitForReady ||
          assessUiReadiness(result.snapshot).ready
        ) return result;
        daemonCapture = result;
      }
    }
  }

  const sleepImpl = options.sleep ?? defaultSleep;
  let finalCapture: UiSnapshotWithContext = daemonCapture ??
    await captureUiSnapshotWithContextInQueue(transport, serial, options);
  let settleAbortedByError = false;

  if (settleTimeoutMs > 0) {
    // Injected sleeps may advance virtual time faster than the wall clock.
    let accumulatedSleepMs = 0;
    let nextDelayMs = waitForReady && !assessUiReadiness(finalCapture.snapshot).ready ? 120 : 100;

    while (true) {
      const elapsedMs = Math.max(Date.now() - startMs, daemonElapsedMs + accumulatedSleepMs);
      const remainingMs = settleTimeoutMs - elapsedMs;
      if (remainingMs <= 0) {
        break;
      }
      const delayMs = Math.min(nextDelayMs, remainingMs);
      // Every sleep must be followed by a fresh guard, even if the timer fires late.
      if (daemonCapture && delayMs >= remainingMs) break;
      await sleepImpl(delayMs);
      accumulatedSleepMs += delayMs;
      nextDelayMs = Math.min(200, nextDelayMs + 50);

      let nextCapture: UiSnapshotWithContext;
      try {
        nextCapture = await captureUiSnapshotWithContextInQueue(transport, serial, options);
      } catch (error) {
        if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
          throw error;
        }
        settleAbortedByError = true;
        break;
      }
      const packageReady =
        normalizedExpectedPackage === undefined ||
        doesWindowContextMatchPackage(nextCapture.windowContext, normalizedExpectedPackage);
      const settled =
        packageReady &&
        (!waitForReady || assessUiReadiness(nextCapture.snapshot).ready) &&
        !nextCapture.contextChangedDuringCapture &&
        !finalCapture.contextChangedDuringCapture &&
        nextCapture.snapshot.stateHash === finalCapture.snapshot.stateHash;
      finalCapture = nextCapture;
      if (settled) {
        break;
      }
    }
  }

  return {
    ...finalCapture,
    settleAbortedByError,
    usedDaemonWaitSettle: daemonCapture !== undefined,
  };
}

export async function captureSettledUiSnapshot(
  transport: AdbTransport,
  serial?: string,
  options: CaptureSettledUiSnapshotOptions = {},
): Promise<UiSnapshot> {
  const maxNodes = validateMaxNodes(options.maxNodes);
  validateOptionalTimeout(options.timeoutMs);

  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);
  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);
  return transport.enqueue(device.serial, async () => {
    try {
      const captured = await captureSettledUiSnapshotInQueue(
        transport,
        device.serial,
        options,
      );
      if (options.snapshotCache !== undefined) {
        if (
          !captured.settleAbortedByError &&
          !captured.contextChangedDuringCapture &&
          accessOptions.mode === "strict" &&
          captured.windowContext !== undefined
        ) {
          options.snapshotCache.set(device.serial, {
            snapshot: captured.snapshot,
            windowContext: captured.windowContext,
            maxNodes,
            guardMode: accessOptions.mode,
          });
        } else {
          options.snapshotCache.invalidate(device.serial);
        }
      }
      return captured.snapshot;
    } catch (error) {
      options.snapshotCache?.invalidate(device.serial);
      throw error;
    }
  });
}

export async function captureUiSnapshot(
  transport: AdbTransport,
  serial?: string,
  options: CaptureUiSnapshotOptions = {},
): Promise<UiSnapshot> {
  const maxNodes = validateMaxNodes(options.maxNodes);
  validateOptionalTimeout(options.timeoutMs);

  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);
  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);
  return transport.enqueue(device.serial, async () => {
    try {
      const captured = await captureUiSnapshotWithContextInQueue(
        transport,
        device.serial,
        options,
      );
      if (options.snapshotCache !== undefined) {
        if (
          !captured.contextChangedDuringCapture &&
          accessOptions.mode === "strict" &&
          captured.windowContext !== undefined
        ) {
          options.snapshotCache.set(device.serial, {
            snapshot: captured.snapshot,
            windowContext: captured.windowContext,
            maxNodes,
            guardMode: accessOptions.mode,
          });
        } else {
          options.snapshotCache.invalidate(device.serial);
        }
      }
      return captured.snapshot;
    } catch (error) {
      options.snapshotCache?.invalidate(device.serial);
      throw error;
    }
  });
}
