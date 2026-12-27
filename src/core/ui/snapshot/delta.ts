import type { GuardMode } from "../../guard/guard.js";
import { PalmoError } from "../../types.js";
import type { UiSnapshotCache } from "./cache.js";
import {
  formatCompactUiElement,
  formatCompactUiSnapshot,
  selectCompactUiElements,
} from "./compact.js";
import { validateMaxNodes } from "./options.js";
import type {
  CompactUiSnapshot,
  DeltaUiSnapshot,
  UiDeltaFallbackReason,
  UiElement,
  UiSnapshot,
} from "./types.js";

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
