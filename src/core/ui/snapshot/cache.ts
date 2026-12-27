import type { GuardMode, UiWindowContext } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import type { UiSnapshot } from "./types.js";

export const DEFAULT_UI_SNAPSHOT_CACHE_TTL_MS = 15_000;
const DEFAULT_UI_SNAPSHOT_CACHE_MAX_ENTRIES = 16;
const UI_SNAPSHOT_HISTORY_PER_SERIAL = 4;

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
