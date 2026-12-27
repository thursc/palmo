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
