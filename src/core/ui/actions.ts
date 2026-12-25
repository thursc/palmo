import { z } from "zod";

import { buildShellCommand, escapePosixArg } from "../adb/escape.js";
import {
  resolveDevice,
  type AdbTransport,
  type ShellExecOptions,
  type ShellExecResult,
} from "../adb/transport.js";
import {
  areUiWindowContextsEquivalent,
  assertUiAllowed,
  isSamePackageUiTransitionAllowed,
  type UiWindowContext,
} from "../guard/guard.js";
import { PalmoError } from "../types.js";
import {
  DEFAULT_SWIPE_DURATION_MS,
  isUiDriver,
  resolveAndroidKeyCode,
  type FastUiSession,
  type ScrcpySessionManager,
  type UiDriver,
} from "./scrcpy.js";
import {
  DEFAULT_MAX_UI_NODES,
  captureSettledUiSnapshotInQueue,
  captureUiSnapshotWithContextInQueue,
  resolveUiAccessOptions,
  type CaptureSettledUiSnapshotOptions,
  type CaptureUiSnapshotOptions,
  type UiBounds,
  type UiElement,
  type UiGuardOptions,
  type UiSnapshot,
  type UiSnapshotCache,
  type UiSnapshotWithContext,
} from "./snapshot.js";
import {
  DEFAULT_UI_SETTLE_QUIET_MS,
  DEFAULT_UI_SETTLE_TIMEOUT_MS,
  MAX_UI_SETTLE_QUIET_MS,
  MAX_UI_SETTLE_TIMEOUT_MS,
  MIN_UI_SETTLE_QUIET_MS,
  resolveUiDaemonMode,
  type UiDaemonManager,
  type UiDaemonMode,
} from "./ui-daemon.js";

const UI_REF_RE = /^e[1-9]\d*$/;
const ANDROID_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ANDROID_KEY_DIGITS_RE = /^\d+$/;
const MAX_BATCH_ACTIONS = 50;
const MAX_COORD = 100_000;
const MAX_WAIT_MS = 10_000;
const MIN_WAIT_FOR_TEXT_MS = 200;
const DEFAULT_WAIT_FOR_TEXT_MS = 3_000;
const MAX_TEXT_MATCH_LENGTH = 200;
const MAX_TEXT_MATCH_INDEX = 100;
const TYPE_INTO_EDITABLE_FOCUS_TIMEOUT_MS = 600;
const TYPE_INTO_TRANSITION_FOCUS_TIMEOUT_MS = 1_200;
const MAX_FALLBACK_CLEAR_KEYS = 64;
const DEFAULT_FALLBACK_CLEAR_KEYS = 32;
const MAX_SWIPE_DURATION_MS = 10_000;
const MAX_TYPE_LENGTH = 1_000;
const INPUT_FAILURE_RE =
  /^(?:Error|Exception|SecurityException|java\.lang\.[A-Za-z0-9_$.]+):/im;
const BLOCKED_STRICT_KEYS: ReadonlySet<string> = new Set([
  "NOTIFICATION",
  "KEYCODE_NOTIFICATION",
  "83",
]);

function isBlockedStrictKey(normalizedKey: string): boolean {
  return BLOCKED_STRICT_KEYS.has(normalizedKey);
}

function normalizeNotificationKeyVariant(raw: string): string | null {
  if (/[\r\n\0]/.test(raw)) {
    return null;
  }
  const trimmedUpper = raw.trim().toUpperCase();
  if (trimmedUpper === "NOTIFICATION") {
    return "NOTIFICATION";
  }
  if (trimmedUpper === "KEYCODE_NOTIFICATION") {
    return "KEYCODE_NOTIFICATION";
  }
  if (ANDROID_KEY_DIGITS_RE.test(trimmedUpper)) {
    const parsed = Number.parseInt(trimmedUpper, 10);
    if (parsed === 83) {
      return "83";
    }
  }
  return null;
}

function hasDisallowedTypeChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

const NAVIGATION_KEY = /^(?:(?:KEYCODE_)?(?:ENTER|BACK|HOME|SEARCH|TAB)|66|4|3|84)$/;

const AndroidKeySchema = z
  .union([z.string(), z.number().int().min(0).max(999)])
  .transform((value, ctx): string => {
    if (typeof value === "number") {
      return String(value);
    }
    const navigationKey = value.trim().toUpperCase();
    if (NAVIGATION_KEY.test(navigationKey)) return navigationKey;
    const normalizedNotification = normalizeNotificationKeyVariant(value);
    if (normalizedNotification !== null) {
      return normalizedNotification;
    }
    if (value.length === 0 || value.trim() !== value) {
      ctx.addIssue({
        code: "custom",
        message: "Keycode must be non-empty without leading or trailing whitespace.",
      });
      return z.NEVER;
    }
    if (ANDROID_KEY_DIGITS_RE.test(value)) {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 999) {
        ctx.addIssue({
          code: "custom",
          message: `Numeric keycode "${value}" must be an integer between 0 and 999.`,
        });
        return z.NEVER;
      }
      return String(parsed);
    }
    if (!ANDROID_KEY_NAME_RE.test(value)) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid Android keycode "${value}". Expected uppercase keycode (e.g. KEYCODE_BACK, ENTER) or integer 0..999.`,
      });
      return z.NEVER;
    }
    return value;
  });

const TapActionSchema = z
  .object({
    type: z.literal("tap"),
    ref: z.string().regex(UI_REF_RE, 'Element ref must match "e1", "e2", ...').optional(),
    x: z.number().int().min(0).max(MAX_COORD).optional(),
    y: z.number().int().min(0).max(MAX_COORD).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasRef = val.ref !== undefined;
    const hasX = val.x !== undefined;
    const hasY = val.y !== undefined;

    if (hasRef && (hasX || hasY)) {
      ctx.addIssue({
        code: "custom",
        message: 'Action "tap" cannot specify both "ref" and coordinates ("x", "y").',
      });
      return;
    }

    if (!hasRef && !(hasX && hasY)) {
      ctx.addIssue({
        code: "custom",
        message:
          'Action "tap" requires either "ref" or both integer coordinates "x" and "y" (>= 0).',
      });
    }
  });

const TapTextActionSchema = z
  .object({
    type: z.literal("tapText"),
    text: z
      .string()
      .min(1, 'Action "tapText" requires non-empty text.')
      .max(MAX_TEXT_MATCH_LENGTH, `Action "tapText" text must be at most ${MAX_TEXT_MATCH_LENGTH} characters.`)
      .refine((value) => value.trim().length > 0, 'Action "tapText" text cannot be blank whitespace.'),
    exact: z.boolean().optional(),
    index: z.number().int().min(0).max(MAX_TEXT_MATCH_INDEX).optional(),
  })
  .strict();

const TypeActionSchema = z
  .object({
    type: z.literal("type"),
    text: z
      .string()
      .min(1, 'Action "type" requires non-empty text.')
      .max(MAX_TYPE_LENGTH, `Action "type" text must be at most ${MAX_TYPE_LENGTH} characters.`)
      .refine(
        (value) => !hasDisallowedTypeChars(value),
        'Action "type" text cannot contain NUL, CR, LF, or ASCII control characters.',
      )
      .refine(
        (value) => !value.includes("%s"),
        'Action "type" text cannot contain literal "%s" because Android input text interprets it as a space.',
      ),
    ref: z.string().regex(UI_REF_RE, 'Element ref must match "e1", "e2", ...').optional(),
  })
  .strict();

const TypeIntoActionSchema = z
  .object({
    type: z.literal("typeInto"),
    text: z
      .string()
      .min(1, 'Action "typeInto" requires non-empty text.')
      .max(MAX_TYPE_LENGTH, `Action "typeInto" text must be at most ${MAX_TYPE_LENGTH} characters.`)
      .refine(
        (value) => !hasDisallowedTypeChars(value),
        'Action "typeInto" text cannot contain NUL, CR, LF, or ASCII control characters.',
      )
      .refine(
        (value) => !value.includes("%s"),
        'Action "typeInto" text cannot contain literal "%s" because Android input text interprets it as a space.',
      ),
    ref: z.string().regex(UI_REF_RE, 'Element ref must match "e1", "e2", ...').optional(),
    textMatch: z
      .string()
      .min(1, 'Action "typeInto" textMatch must be non-empty.')
      .max(MAX_TEXT_MATCH_LENGTH, `Action "typeInto" textMatch must be at most ${MAX_TEXT_MATCH_LENGTH} characters.`)
      .refine((value) => value.trim().length > 0, 'Action "typeInto" textMatch cannot be blank whitespace.')
      .optional(),
    exact: z.boolean().optional(),
    submit: z.boolean().optional(),
    clearFirst: z.boolean().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasRef = val.ref !== undefined;
    const hasTextMatch = val.textMatch !== undefined;
    if (hasRef && hasTextMatch) {
      ctx.addIssue({
        code: "custom",
        message: 'Action "typeInto" cannot specify both "ref" and "textMatch".',
      });
      return;
    }
    if (!hasRef && !hasTextMatch) {
      ctx.addIssue({
        code: "custom",
        message: 'Action "typeInto" requires either "ref" or "textMatch".',
      });
      return;
    }
    if (hasRef && val.exact !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: 'Action "typeInto" cannot specify "exact" when targeting by "ref".',
      });
    }
  });

const WaitForTextActionSchema = z
  .object({
    type: z.literal("waitForText"),
    text: z
      .string()
      .min(1, 'Action "waitForText" requires non-empty text.')
      .max(MAX_TEXT_MATCH_LENGTH, `Action "waitForText" text must be at most ${MAX_TEXT_MATCH_LENGTH} characters.`)
      .refine((value) => value.trim().length > 0, 'Action "waitForText" text cannot be blank whitespace.'),
    exact: z.boolean().optional(),
    timeoutMs: z.number().int().min(MIN_WAIT_FOR_TEXT_MS).max(MAX_WAIT_MS).optional(),
  })
  .strict();

const WaitSettleActionSchema = z
  .object({
    type: z.literal("waitSettle"),
    quietMs: z.number().int().min(MIN_UI_SETTLE_QUIET_MS).max(MAX_UI_SETTLE_QUIET_MS).optional(),
    timeoutMs: z.number().int().min(0).max(MAX_UI_SETTLE_TIMEOUT_MS).optional(),
  })
  .strict();

const SwipeActionSchema = z
  .object({
    type: z.literal("swipe"),
    x1: z.number().int().min(0).max(MAX_COORD),
    y1: z.number().int().min(0).max(MAX_COORD),
    x2: z.number().int().min(0).max(MAX_COORD),
    y2: z.number().int().min(0).max(MAX_COORD),
    durationMs: z.number().int().min(1).max(MAX_SWIPE_DURATION_MS).optional(),
  })
  .strict();

const KeyActionSchema = z
  .object({
    type: z.literal("key"),
    key: AndroidKeySchema,
  })
  .strict();

const WaitActionSchema = z
  .object({
    type: z.literal("wait"),
    ms: z.number().int().min(0).max(MAX_WAIT_MS),
  })
  .strict();

const MatchTextSchema = z.string().trim().min(1).max(MAX_TEXT_MATCH_LENGTH);

const ScrollToTextActionSchema = z.strictObject({
  type: z.literal("scrollToText"),
  text: MatchTextSchema,
  exact: z.boolean().default(false),
  direction: z.enum(["down", "up", "left", "right"]).default("down"),
  maxSwipes: z.number().int().min(1).max(15).default(6),
  tapOnFound: z.boolean().default(false),
  swipeDurationMs: z.number().int().min(1).max(MAX_SWIPE_DURATION_MS).default(300),
});

const TapAndWaitChangeActionSchema = z.strictObject({
  type: z.literal("tapAndWaitChange"),
  ref: z.string().regex(UI_REF_RE).optional(),
  text: MatchTextSchema.optional(),
  exact: z.boolean().optional(),
  index: z.number().int().min(0).max(MAX_TEXT_MATCH_INDEX).optional(),
  timeoutMs: z.number().int().min(MIN_WAIT_FOR_TEXT_MS).max(MAX_WAIT_MS).default(DEFAULT_WAIT_FOR_TEXT_MS),
  waitForText: MatchTextSchema.optional(),
}).superRefine(({ ref, text }, ctx) => {
  if ((ref === undefined) === (text === undefined)) {
    ctx.addIssue({ code: "custom", message: "tapAndWaitChange requires exactly one of ref or text." });
  }
});

export const UiActionSchema = z.discriminatedUnion("type", [
  TapActionSchema,
  TapTextActionSchema,
  ScrollToTextActionSchema,
  TapAndWaitChangeActionSchema,
  TypeActionSchema,
  TypeIntoActionSchema,
  WaitForTextActionSchema,
  WaitSettleActionSchema,
  SwipeActionSchema,
  KeyActionSchema,
  WaitActionSchema,
]);

export const UiActionBatchSchema = z
  .array(UiActionSchema)
  .min(1, "At least one UI action is required.")
  .max(MAX_BATCH_ACTIONS, `At most ${MAX_BATCH_ACTIONS} UI actions are allowed per batch.`);

export type UiActionInput = z.input<typeof UiActionSchema>;
export type UiAction = z.output<typeof UiActionSchema>;

export interface ExecutedUiActionStep {
  readonly index: number;
  readonly type: UiAction["type"];
  readonly ref?: string;
  readonly command?: string;
  readonly waitMs?: number;
}

export interface RunUiActionsOptions {
  readonly actions: readonly UiActionInput[];
  readonly expectedStateHash?: string;
  readonly thenSnapshot?: boolean;
  readonly settleTimeoutMs?: number;
  readonly guardOptions?: UiGuardOptions;
  readonly maxNodes?: number;
  readonly timeoutMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly driver?: UiDriver;
  readonly scrcpyManager?: ScrcpySessionManager;
  readonly snapshotCache?: UiSnapshotCache;
  readonly uiDaemonManager?: UiDaemonManager;
  readonly uiDaemonMode?: UiDaemonMode;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunUiActionsResult {
  readonly serial: string;
  readonly driver: "adb" | "scrcpy";
  readonly initialStateHash: string | null;
  readonly executedCount: number;
  readonly steps: readonly ExecutedUiActionStep[];
  readonly snapshot?: UiSnapshot;
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "actions";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
}

export function encodeInputText(text: string): string {
  if (text.length === 0 || hasDisallowedTypeChars(text)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: "Input text must be non-empty and cannot contain NUL, CR, LF, or control characters.",
      retryable: false,
    });
  }
  if (text.includes("%s")) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message:
        'Input text cannot contain literal "%s" because Android input text interprets "%s" as a space.',
      retryable: false,
    });
  }
  return text.replaceAll(" ", "%s");
}

export function buildInputTextCommand(text: string): string {
  const encoded = encodeInputText(text);
  return `${escapePosixArg("input")} ${escapePosixArg("text")} ${escapePosixArg(encoded)}`;
}

function firstErrorLine(res: ShellExecResult): string {
  const combined = `${res.stderr}\n${res.stdout}`
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return combined ?? `exit code ${String(res.exitCode)}`;
}

function assertInputCommandSucceeded(
  res: ShellExecResult,
  stepIndex: number,
  actionType: UiAction["type"],
  executedCount: number,
  redactOutput = false,
): void {
  if (
    (res.exitCode !== null && res.exitCode !== 0) ||
    res.truncated ||
    INPUT_FAILURE_RE.test(res.stderr) ||
    INPUT_FAILURE_RE.test(res.stdout)
  ) {
    const detail = redactOutput
      ? res.truncated
        ? `exit code ${String(res.exitCode)} (output truncated, input text redacted)`
        : `exit code ${String(res.exitCode)} (input text redacted)`
      : firstErrorLine(res);
    throw new PalmoError({
      code: "UI_ACTION_FAILED",
      message: `UI action step ${stepIndex + 1} (${actionType}) failed after ${executedCount} executed step(s): ${detail}`,
      retryable: false,
    });
  }
}

type SemanticActionType = "tapText" | "typeInto" | "waitForText" | "waitSettle"
  | "scrollToText" | "tapAndWaitChange";

function shouldAutoSettle(action: UiAction): boolean {
  return action.type === "tap" || action.type === "tapText" ||
    action.type === "scrollToText" || action.type === "tapAndWaitChange" ||
    (action.type === "typeInto" && action.submit === true) ||
    (action.type === "key" && NAVIGATION_KEY.test(action.key));
}

const MAX_REF_CENTER_DRIFT_PX = 24;
const MAX_REF_SIZE_DRIFT_RATIO = 0.25;
const ANCESTOR_CONTAIN_TOLERANCE_PX = 2;

export function normalizeUiMatchText(raw: string): string {
  return raw.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
}

function getElementMatchKind(
  element: UiElement,
  normalizedQuery: string,
  exact: boolean,
): "exact" | "substring" | null {
  const normText = normalizeUiMatchText(element.text);
  const normDesc = normalizeUiMatchText(element.contentDesc);
  if (
    (normText.length > 0 && normText === normalizedQuery) ||
    (normDesc.length > 0 && normDesc === normalizedQuery)
  ) {
    return "exact";
  }
  if (exact) {
    return null;
  }
  if (
    (normText.length > 0 && normText.includes(normalizedQuery)) ||
    (normDesc.length > 0 && normDesc.includes(normalizedQuery))
  ) {
    return "substring";
  }
  return null;
}

function boundsContainWithTolerance(outer: UiBounds, inner: UiBounds): boolean {
  return (
    outer.left <= inner.left + ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.top <= inner.top + ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.right >= inner.right - ANCESTOR_CONTAIN_TOLERANCE_PX &&
    outer.bottom >= inner.bottom - ANCESTOR_CONTAIN_TOLERANCE_PX
  );
}

function boundsArea(bounds: UiBounds): number {
  return Math.max(0, bounds.right - bounds.left) * Math.max(0, bounds.bottom - bounds.top);
}

function scrollGesture(
  elements: readonly UiElement[],
  direction: z.output<typeof ScrollToTextActionSchema>["direction"],
): [number, number, number, number] {
  let container: UiBounds | undefined;
  let width = 0;
  let height = 0;
  for (const { bounds, scrollable } of elements) {
    width = Math.max(width, bounds.right);
    height = Math.max(height, bounds.bottom);
    if (scrollable && boundsArea(bounds) > (container ? boundsArea(container) : 0)) {
      container = bounds;
    }
  }
  const left = Math.max(0, container?.left ?? 0);
  const top = Math.max(0, container?.top ?? 0);
  const right = container?.right ?? (width || 1080);
  const bottom = container?.bottom ?? (height || 2400);
  const x = (fraction: number) => Math.round(left + (right - left) * fraction);
  const y = (fraction: number) => Math.round(top + (bottom - top) * fraction);
  const start = direction === "down" || direction === "right" ? 0.75 : 0.25;
  return direction === "down" || direction === "up"
    ? [x(0.5), y(start), x(0.5), y(1 - start)]
    : [x(start), y(0.5), x(1 - start), y(0.5)];
}

function findNearestClickableAncestor(
  elements: readonly UiElement[],
  target: UiElement,
): UiElement | null {
  let best: UiElement | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  for (const candidate of elements) {
    if (candidate.ref === target.ref || !candidate.clickable || !candidate.enabled) {
      continue;
    }
    if (!boundsContainWithTolerance(candidate.bounds, target.bounds)) {
      continue;
    }
    const area = boundsArea(candidate.bounds);
    if (area < bestArea) {
      bestArea = area;
      best = candidate;
    }
  }
  return best;
}

export function findUiTextMatches(
  elements: readonly UiElement[],
  rawQuery: string,
  options: { readonly exact?: boolean; readonly preferEditable?: boolean } = {},
): readonly UiElement[] {
  const normalizedQuery = normalizeUiMatchText(rawQuery);
  if (normalizedQuery.length === 0) {
    return [];
  }
  const exact = options.exact === true;
  const preferEditable = options.preferEditable === true;

  const ranked: Array<{ readonly element: UiElement; readonly tier: number; readonly order: number }> = [];

  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el === undefined || !el.enabled) {
      continue;
    }
    const matchKind = getElementMatchKind(el, normalizedQuery, exact);
    if (matchKind === null) {
      continue;
    }
    const isExact = matchKind === "exact";
    const isActionable = el.clickable || findNearestClickableAncestor(elements, el) !== null;

    if (preferEditable && el.editable) {
      ranked.push({ element: el, tier: isExact ? 0 : 1, order: i });
      continue;
    }

    // Always keep the matched text element itself so taps land on its bounds
    // (Android propagates touch events to the enclosing clickable ancestor).
    // Clickability/ancestor presence is used only as a ranking signal, and
    // exact normalized matches outrank clickable substring matches.
    if (preferEditable) {
      const tier = isExact ? (isActionable ? 2 : 3) : isActionable ? 4 : 5;
      ranked.push({ element: el, tier, order: i });
      continue;
    }

    const tier = isExact ? (isActionable ? 0 : 1) : isActionable ? 2 : 3;
    ranked.push({ element: el, tier, order: i });
  }

  ranked.sort((a, b) => a.tier - b.tier || a.order - b.order);

  const seen = new Set<string>();
  const result: UiElement[] = [];
  for (const item of ranked) {
    if (seen.has(item.element.ref)) {
      continue;
    }
    seen.add(item.element.ref);
    result.push(item.element);
  }
  return result;
}

function hasUniqueClassAndResourceId(
  elements: readonly UiElement[],
  target: UiElement,
): boolean {
  if (target.resourceId.length === 0) {
    return false;
  }
  let count = 0;
  for (const el of elements) {
    if (el.class === target.class && el.resourceId === target.resourceId) {
      count += 1;
      if (count > 1) {
        return false;
      }
    }
  }
  return count === 1;
}

function areEditableElementsWithinGeometry(a: UiElement, b: UiElement): boolean {
  if (a.class !== b.class || a.resourceId !== b.resourceId) {
    return false;
  }
  if (
    Math.abs(a.center.x - b.center.x) > MAX_REF_CENTER_DRIFT_PX ||
    Math.abs(a.center.y - b.center.y) > MAX_REF_CENTER_DRIFT_PX
  ) {
    return false;
  }
  const origWidth = a.bounds.right - a.bounds.left;
  const origHeight = a.bounds.bottom - a.bounds.top;
  const candWidth = b.bounds.right - b.bounds.left;
  const candHeight = b.bounds.bottom - b.bounds.top;
  if (
    Math.abs(origWidth - candWidth) > origWidth * MAX_REF_SIZE_DRIFT_RATIO ||
    Math.abs(origHeight - candHeight) > origHeight * MAX_REF_SIZE_DRIFT_RATIO
  ) {
    return false;
  }
  return true;
}

function isSamePreFocusedEditable(
  prev: UiElement,
  candidate: UiElement,
  preTapElements: readonly UiElement[],
  postTapElements: readonly UiElement[],
): boolean {
  if (prev.class !== candidate.class) {
    return false;
  }
  // R2-2(a): Same class + non-empty resourceId matches the pre-focused field at any position
  // (keyboard open/close shifts y under adjustResize).
  if (prev.resourceId.length > 0 && candidate.resourceId === prev.resourceId) {
    return true;
  }
  if (areEditableElementsWithinGeometry(prev, candidate)) {
    return true;
  }
  // R2-2(a): Without a resourceId, a field that shifted when the keyboard closed cannot be
  // distinguished solely by geometry; fail closed if it matches text/contentDesc (including
  // empty strings) or is the sole editable of that class without resourceId.
  if (prev.resourceId.length === 0 && candidate.resourceId.length === 0) {
    if (prev.text === candidate.text && prev.contentDesc === candidate.contentDesc) {
      return true;
    }
    const preNoIdCount = preTapElements.filter(
      (el) => el.editable && el.class === prev.class && el.resourceId.length === 0,
    ).length;
    const postNoIdCount = postTapElements.filter(
      (el) => el.editable && el.class === candidate.class && el.resourceId.length === 0,
    ).length;
    if (preNoIdCount === 1 && postNoIdCount === 1) {
      return true;
    }
  }
  return false;
}

function findValidFocusedEditable(
  postTapElements: readonly UiElement[],
  tappedTarget: UiElement,
  preTapElements: readonly UiElement[],
  preTapFocusedEditables: readonly UiElement[],
): UiElement | null {
  const focusedEditables = postTapElements.filter((el) => el.editable && el.focused);
  if (focusedEditables.length === 0) {
    return null;
  }
  if (tappedTarget.editable) {
    // R2-1: Accept a unique class+resourceId editable field at any position so keyboard
    // adjustResize (e.g. y=2250 -> y=1400) does not trigger false focus failures.
    if (hasUniqueClassAndResourceId(preTapElements, tappedTarget)) {
      const byId = focusedEditables.filter(
        (el) =>
          el.class === tappedTarget.class &&
          el.resourceId === tappedTarget.resourceId &&
          hasUniqueClassAndResourceId(postTapElements, el),
      );
      if (byId.length === 1) {
        return byId[0]!;
      }
      if (byId.length > 1) {
        return null;
      }
    }
    return (
      focusedEditables.find((el) => areEditableElementsWithinGeometry(tappedTarget, el)) ?? null
    );
  }
  // When tapping a non-editable trigger (e.g. fake search bar or field label),
  // require a genuinely new focused editable field rather than an already-focused sibling.
  return (
    focusedEditables.find(
      (el) =>
        !preTapFocusedEditables.some((prev) =>
          isSamePreFocusedEditable(prev, el, preTapElements, postTapElements),
        ),
    ) ?? null
  );
}

function isCompatibleRefTarget(
  original: UiElement,
  candidate: UiElement,
): boolean {
  if (
    original.class !== candidate.class ||
    original.resourceId !== candidate.resourceId ||
    original.editable !== candidate.editable ||
    original.clickable !== candidate.clickable
  ) {
    return false;
  }

  if (original.enabled && !candidate.enabled) {
    return false;
  }

  if (!original.editable) {
    if (original.text !== candidate.text || original.contentDesc !== candidate.contentDesc) {
      return false;
    }
  }

  if (
    Math.abs(original.center.x - candidate.center.x) > MAX_REF_CENTER_DRIFT_PX ||
    Math.abs(original.center.y - candidate.center.y) > MAX_REF_CENTER_DRIFT_PX
  ) {
    return false;
  }

  const origWidth = original.bounds.right - original.bounds.left;
  const origHeight = original.bounds.bottom - original.bounds.top;
  const candWidth = candidate.bounds.right - candidate.bounds.left;
  const candHeight = candidate.bounds.bottom - candidate.bounds.top;
  const maxWidthDrift = origWidth * MAX_REF_SIZE_DRIFT_RATIO;
  const maxHeightDrift = origHeight * MAX_REF_SIZE_DRIFT_RATIO;

  if (
    Math.abs(origWidth - candWidth) > maxWidthDrift ||
    Math.abs(origHeight - candHeight) > maxHeightDrift
  ) {
    return false;
  }

  return true;
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function runUiActions(
  transport: AdbTransport,
  serial: string | undefined,
  options: RunUiActionsOptions,
): Promise<RunUiActionsResult> {
  const validated = UiActionBatchSchema.safeParse(options.actions);
  if (!validated.success) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UI actions: ${formatZodIssues(validated.error)}`,
      retryable: false,
    });
  }

  let expectedStateHash: string | undefined;
  if (options.expectedStateHash !== undefined) {
    const trimmedHash = options.expectedStateHash.trim();
    if (trimmedHash.length === 0) {
      throw new PalmoError({
        code: "INVALID_ARGUMENTS",
        message: "expectedStateHash cannot be empty.",
        retryable: false,
      });
    }
    expectedStateHash = trimmedHash;
  }

  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid timeoutMs value: ${String(options.timeoutMs)}.`,
      retryable: false,
    });
  }

  if (
    options.maxNodes !== undefined &&
    (!Number.isInteger(options.maxNodes) || options.maxNodes < 1)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid maxNodes value: ${String(options.maxNodes)}. Expected an integer >= 1.`,
      retryable: false,
    });
  }

  if (
    options.settleTimeoutMs !== undefined &&
    (!Number.isInteger(options.settleTimeoutMs) ||
      options.settleTimeoutMs < 0 ||
      options.settleTimeoutMs > MAX_WAIT_MS)
  ) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid settleTimeoutMs value: ${String(options.settleTimeoutMs)}. Expected an integer between 0 and ${MAX_WAIT_MS}.`,
      retryable: false,
    });
  }

  const requestedDriver: UiDriver = options.driver ?? "auto";
  if (!isUiDriver(requestedDriver)) {
    throw new PalmoError({
      code: "INVALID_ARGUMENTS",
      message: `Invalid UI driver "${String(requestedDriver)}". Expected "auto", "adb", or "scrcpy".`,
      retryable: false,
    });
  }

  let useScrcpy = false;
  if (requestedDriver === "scrcpy") {
    if (
      options.scrcpyManager === undefined ||
      !(await options.scrcpyManager.isAvailable(transport))
    ) {
      throw new PalmoError({
        code: "SCRCPY_UNAVAILABLE",
        message:
          'UI driver "scrcpy" was requested, but scrcpy-server is unavailable. Run "palmo scrcpy sync" or set PALMO_SCRCPY_SERVER_PATH to a valid local scrcpy-server v3.x binary.',
        retryable: false,
      });
    }
    useScrcpy = true;
  } else if (requestedDriver === "auto") {
    useScrcpy =
      options.scrcpyManager !== undefined &&
      (await options.scrcpyManager.isAvailable(transport));
  }

  const actions = validated.data;
  const accessOptions = resolveUiAccessOptions(options.guardOptions, options.env);

  if (accessOptions.mode === "strict") {
    for (const action of actions) {
      if (action.type === "key" && isBlockedStrictKey(action.key)) {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: `Key "${action.key}" is blocked in strict mode because it expands the notification shade.`,
          retryable: false,
        });
      }
    }
  }

  const sleepImpl = options.sleep ?? defaultSleep;
  const shellOpts: ShellExecOptions | undefined =
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined;

  const snapshotOpts: {
    guardOptions?: UiGuardOptions;
    maxNodes?: number;
    timeoutMs?: number;
    uiDaemonManager?: UiDaemonManager;
    uiDaemonMode?: UiDaemonMode;
    env?: NodeJS.ProcessEnv;
  } = {};
  if (options.guardOptions !== undefined) {
    snapshotOpts.guardOptions = options.guardOptions;
  }
  if (options.maxNodes !== undefined) {
    snapshotOpts.maxNodes = options.maxNodes;
  }
  if (options.timeoutMs !== undefined) {
    snapshotOpts.timeoutMs = options.timeoutMs;
  }
  if (options.uiDaemonManager !== undefined) {
    snapshotOpts.uiDaemonManager = options.uiDaemonManager;
  }
  if (options.uiDaemonMode !== undefined) {
    snapshotOpts.uiDaemonMode = options.uiDaemonMode;
  }
  if (options.env !== undefined) {
    snapshotOpts.env = options.env;
  }

  const device = await resolveDevice(transport, serial, options.env ?? options.guardOptions?.env);

  let tapChangeSent = false;
  return transport.enqueue(device.serial, async () => {
    const anyActionUsesRef = actions.some(action => "ref" in action && action.ref !== undefined);
    const needsInitialSnapshot = expectedStateHash !== undefined || anyActionUsesRef;

    let initialSnapshot: UiSnapshot | null = null;
    let baseStateHash: string | null = null;
    let baseWindowContext: UiWindowContext | null = null;
    let refsInvalidated = false;
    let navigationStep = -1;
    let hasMutated = false;
    let stateDirty = false;
    let guardFresh = false;
    let activeScrcpySession: FastUiSession | null = null;
    let actualDriver: "adb" | "scrcpy" = useScrcpy ? "scrcpy" : "adb";
    let acquiredScrcpy = false;
    let usedAdbForKey = false;
    const executedSteps: ExecutedUiActionStep[] = [];

    const assertWindowContextUnchanged = (
      currentContext: UiWindowContext | undefined,
      stepIndex: number,
      actionType: UiAction["type"],
      ref?: string,
      allowSamePackageTransition = false,
    ): void => {
      const useSemanticContext = allowSamePackageTransition && actionType !== "type" && actionType !== "key";
      const baseline = useSemanticContext ? baseWindowContext : initialWindowContext;
      if (
        accessOptions.mode !== "strict" ||
        baseline === null ||
        currentContext === undefined
      ) {
        return;
      }
      if (areUiWindowContextsEquivalent(baseline, currentContext)) {
        return;
      }
      if (
        allowSamePackageTransition &&
        isSamePackageUiTransitionAllowed(baseline, currentContext)
      ) {
        return;
      }
      const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `UI window/activity context changed before step ${stepIndex + 1} (${targetLabel}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
        retryable: true,
      });
    };

    const ensureGuardFresh = async (
      stepIndex: number,
      actionType: UiAction["type"],
      ref?: string,
      allowSamePackageTransition = false,
    ): Promise<void> => {
      if (accessOptions.mode === "strict" && !guardFresh) {
        const access = await assertUiAllowed(transport, device.serial, accessOptions);
        guardFresh = true;
        assertWindowContextUnchanged(
          access.windowContext,
          stepIndex,
          actionType,
          ref,
          allowSamePackageTransition,
        );
      }
    };

    const ensurePreMutationHashUnchanged = async (
      stepIndex: number,
      actionType: UiAction["type"],
      ref?: string,
    ): Promise<void> => {
      // Before any mutation performed by this batch (e.g. after an initial wait or scrcpy connect),
      // expectedStateHash must still match the full screen hash exactly.
      if (!hasMutated && stateDirty && expectedStateHash !== undefined) {
        const refreshed = await captureUiSnapshotWithContextInQueue(
          transport,
          device.serial,
          snapshotOpts as CaptureUiSnapshotOptions,
        );
        guardFresh = true;

        if (refreshed.contextChangedDuringCapture) {
          const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI window/activity context changed while refreshing snapshot before step ${stepIndex + 1} (${targetLabel}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
            retryable: true,
          });
        }
        assertWindowContextUnchanged(refreshed.windowContext, stepIndex, actionType, ref);

        if (
          initialSnapshot !== null &&
          refreshed.snapshot.rotation !== initialSnapshot.rotation
        ) {
          const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI rotation changed from ${String(initialSnapshot.rotation)} to ${String(refreshed.snapshot.rotation)} before step ${stepIndex + 1} (${targetLabel}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
            retryable: true,
          });
        }

        if (refreshed.snapshot.stateHash !== expectedStateHash) {
          const targetLabel = ref !== undefined ? `${actionType} ref=${ref}` : actionType;
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI state changed from "${expectedStateHash}" to "${refreshed.snapshot.stateHash}" before step ${stepIndex + 1} (${targetLabel}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
            retryable: true,
          });
        }

        stateDirty = false;
      }
    };

    const resolveRefElement = async (
      ref: string,
      stepIndex: number,
      actionType: "tap" | "type" | "typeInto" | "tapAndWaitChange",
    ): Promise<{ element: UiElement; hash: string }> => {
      if (refsInvalidated) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `Batch refs expired after package change before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }
      const original = initialSnapshot?.elements.find((element) => element.ref === ref);
      if (original === undefined) {
        throw new PalmoError({
          code: "ELEMENT_NOT_FOUND",
          message: `UI element "${ref}" was not found in the current snapshot (step ${stepIndex + 1}, after ${executedSteps.length} executed step(s)).`,
          retryable: false,
        });
      }

      if (!stateDirty && initialSnapshot !== null) {
        return { element: original, hash: initialSnapshot.stateHash };
      }

      const refreshed = await captureUiSnapshotWithContextInQueue(
        transport,
        device.serial,
        snapshotOpts as CaptureUiSnapshotOptions,
      );
      guardFresh = true;

      if (refreshed.contextChangedDuringCapture) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI window/activity context changed while refreshing snapshot before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }
      assertWindowContextUnchanged(refreshed.windowContext, stepIndex, actionType, ref);

      if (
        !hasMutated &&
        expectedStateHash !== undefined &&
        refreshed.snapshot.stateHash !== expectedStateHash
      ) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI state changed from "${expectedStateHash}" to "${refreshed.snapshot.stateHash}" before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }

      if (
        initialSnapshot !== null &&
        refreshed.snapshot.rotation !== initialSnapshot.rotation
      ) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI rotation changed from ${String(initialSnapshot.rotation)} to ${String(refreshed.snapshot.rotation)} before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }

      // Always require a single unambiguous compatible candidate (even when the same ref index exists)
      // so an inserted sibling within center tolerance cannot hijack the original target.
      const compatible = refreshed.snapshot.elements.filter((element) =>
        isCompatibleRefTarget(original, element),
      );
      const resolved = compatible.length === 1 ? compatible[0] : undefined;

      if (resolved === undefined) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI target "${ref}" is no longer uniquely compatible or present on screen before step ${stepIndex + 1} (${actionType} ref=${ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }

      lastKnownElements = refreshed.snapshot.elements;
      if (refreshed.windowContext !== undefined) {
        lastKnownWindowContext = refreshed.windowContext;
      }
      stateDirty = false;
      return { element: resolved, hash: refreshed.snapshot.stateHash };
    };

    const acquireScrcpySession = async (
      stepIndex: number,
      actionType: UiAction["type"],
      optionsForStep?: {
        readonly ref?: string;
        readonly allowSamePackageTransition?: boolean;
      },
    ): Promise<{ readonly session: FastUiSession | null; readonly reconnected: boolean }> => {
      if (!useScrcpy || options.scrcpyManager === undefined) {
        return { session: null, reconnected: false };
      }
      if (activeScrcpySession !== null && activeScrcpySession.isOpen) {
        return { session: activeScrcpySession, reconnected: false };
      }
      const previousWarm = options.scrcpyManager.getActiveSession(device.serial);
      try {
        const session = await options.scrcpyManager.getSession(
          transport,
          device.serial,
          options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
        );
        activeScrcpySession = session;
        acquiredScrcpy = true;
        actualDriver = "scrcpy";

        // Opening or reconnecting a scrcpy session can take seconds; re-validate
        // screen state/context and strict privacy guard after connection before injecting input.
        const reconnected = previousWarm === undefined || session !== previousWarm;
        if (reconnected) {
          guardFresh = false;
          stateDirty = true;
          if (optionsForStep?.ref === undefined) {
            await ensurePreMutationHashUnchanged(stepIndex, actionType);
            await ensureGuardFresh(
              stepIndex,
              actionType,
              undefined,
              optionsForStep?.allowSamePackageTransition === true,
            );
          }
        }
        return { session, reconnected };
      } catch (error) {
        if (
          requestedDriver === "auto" &&
          !hasMutated &&
          error instanceof PalmoError &&
          (error.code === "SCRCPY_UNAVAILABLE" || error.code === "SCRCPY_SESSION_ERROR")
        ) {
          useScrcpy = false;
          actualDriver = "adb";
          activeScrcpySession = null;
          guardFresh = false;
          stateDirty = true;
          if (optionsForStep?.ref === undefined) {
            await ensurePreMutationHashUnchanged(stepIndex, actionType);
            await ensureGuardFresh(
              stepIndex,
              actionType,
              undefined,
              optionsForStep?.allowSamePackageTransition === true,
            );
          }
          return { session: null, reconnected: true };
        }
        throw error;
      }
    };

    const runOnScrcpySession = async (
      session: FastUiSession,
      stepIndex: number,
      actionType: UiAction["type"],
      operation: (activeSession: FastUiSession) => Promise<void>,
      redactError = false,
    ): Promise<void> => {
      try {
        await operation(session);
      } catch (error) {
        activeScrcpySession = null;
        if (options.scrcpyManager !== undefined) {
          await options.scrcpyManager.invalidateSession(device.serial, session);
        }
        if (redactError) {
          if (
            error instanceof PalmoError &&
            (error.code === "INVALID_ARGUMENTS" ||
              error.code === "POLICY_BLOCKED" ||
              error.code === "STALE_UI_STATE")
          ) {
            throw error;
          }
          throw new PalmoError({
            code: "SCRCPY_SESSION_ERROR",
            message: `scrcpy UI action step ${stepIndex + 1} (${actionType}) failed after ${executedSteps.length} executed step(s) (input text redacted).`,
            retryable: true,
          });
        }
        if (error instanceof PalmoError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: `scrcpy UI action step ${stepIndex + 1} (${actionType}) failed after ${executedSteps.length} executed step(s): ${detail}`,
          retryable: true,
        });
      }
    };

    const resolvedMaxNodes = options.maxNodes ?? DEFAULT_MAX_UI_NODES;

    let usedCache = false;
    if (needsInitialSnapshot) {
      const cached = options.snapshotCache?.get(device.serial);
      if (
        cached !== undefined &&
        expectedStateHash === undefined &&
        accessOptions.mode === "strict" &&
        cached.guardMode === "strict" &&
        cached.windowContext !== undefined &&
        cached.maxNodes === resolvedMaxNodes
      ) {
        const allRefsPresent = actions.every(
          (action) =>
            !("ref" in action) ||
            action.ref === undefined ||
            cached.snapshot.elements.some((element) => element.ref === action.ref),
        );
        if (allRefsPresent) {
          // Always run a fresh live strict guard before reusing any cached snapshot,
          // then re-verify the exact cache entry is still fresh (not expired or invalidated during await).
          let liveAccess;
          try {
            liveAccess = await assertUiAllowed(transport, device.serial, accessOptions);
          } catch (error) {
            options.snapshotCache?.invalidate(device.serial);
            throw error;
          }
          const stillValid = options.snapshotCache?.get(device.serial);
          if (
            stillValid === cached &&
            liveAccess.windowContext !== undefined &&
            areUiWindowContextsEquivalent(cached.windowContext, liveAccess.windowContext)
          ) {
            initialSnapshot = cached.snapshot;
            baseWindowContext = liveAccess.windowContext;
            baseStateHash = cached.snapshot.stateHash;
            guardFresh = true;
            usedCache = true;
          }
        }
      }

      if (!usedCache) {
        // captureUiSnapshotWithContextInQueue performs pre-flight and post-flight assertUiAllowed.
        let initial: UiSnapshotWithContext;
        try {
          initial = await captureUiSnapshotWithContextInQueue(
            transport,
            device.serial,
            snapshotOpts as CaptureUiSnapshotOptions,
          );
        } catch (error) {
          options.snapshotCache?.invalidate(device.serial);
          throw error;
        }
        if (initial.contextChangedDuringCapture) {
          options.snapshotCache?.invalidate(device.serial);
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message:
              "UI window/activity context changed during initial snapshot capture. Aborted before executing any action.",
            retryable: true,
          });
        }

        initialSnapshot = initial.snapshot;
        baseWindowContext = initial.windowContext ?? null;
        guardFresh = true;

        if (expectedStateHash !== undefined && initialSnapshot.stateHash !== expectedStateHash) {
          options.snapshotCache?.invalidate(device.serial);
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI state hash mismatch: expected "${expectedStateHash}", got "${initialSnapshot.stateHash}". Aborted before executing any action.`,
            retryable: true,
          });
        }

        baseStateHash = initialSnapshot.stateHash;
      }
    } else {
      try {
        const access = await assertUiAllowed(transport, device.serial, accessOptions);
        baseWindowContext = access.windowContext ?? null;
        guardFresh = true;
      } catch (error) {
        options.snapshotCache?.invalidate(device.serial);
        throw error;
      }
    }

    // Semantic navigation may advance baseWindowContext, but coordinates and refs stay pinned.
    const initialWindowContext = baseWindowContext;
    let lastKnownElements: readonly UiElement[] = [];
    let lastKnownWindowContext: UiWindowContext | null = null;

    // Capture validated by a waitSettle step, reusable only by the step right after it.
    let settledCapture: {
      readonly forStepIndex: number;
      readonly captured: UiSnapshotWithContext;
    } | null = null;

    const assertSemanticWindowTransition = (
      captured: UiSnapshotWithContext,
      stepIndex: number,
      actionType: SemanticActionType,
      postTap = false,
    ): void => {
      if (captured.contextChangedDuringCapture && !postTap) {
        throw new PalmoError({
          code: "STALE_UI_STATE",
          message: `UI window/activity context changed during live snapshot capture in step ${stepIndex + 1} (${actionType}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
          retryable: true,
        });
      }
      // Only an immediately preceding semantic navigation can authorize one package change.
      // Both contexts must independently have unambiguous focus, ownership and rotation.
      const current = captured.windowContext;
      if (
        navigationStep === stepIndex && expectedStateHash === undefined &&
        accessOptions.mode === "strict" && baseWindowContext && current &&
        baseWindowContext.resumedPackages[0] !== current.resumedPackages[0] &&
        isSamePackageUiTransitionAllowed(baseWindowContext, baseWindowContext) &&
        isSamePackageUiTransitionAllowed(current, current) &&
        current.displayRotations.length === baseWindowContext.displayRotations.length &&
        current.displayRotations.every((rotation, i) => rotation === baseWindowContext?.displayRotations[i]) &&
        current.visibleWindowDetails.every(win =>
          win.isSystemBar || win.explicitPackageName === current.resumedPackages[0])
      ) {
        refsInvalidated = true;
        navigationStep = -1;
        return;
      }
      const requiresExactContext = !hasMutated && expectedStateHash !== undefined;
      assertWindowContextUnchanged(
        captured.windowContext,
        stepIndex,
        actionType,
        undefined,
        !requiresExactContext,
      );
    };

    const acceptSemanticCapture = (
      captured: UiSnapshotWithContext,
      stepIndex: number,
      actionType: SemanticActionType,
    ): void => {
      assertSemanticWindowTransition(captured, stepIndex, actionType);
      lastKnownElements = captured.snapshot.elements;
      if (captured.windowContext !== undefined) {
        baseWindowContext = captured.windowContext;
        lastKnownWindowContext = captured.windowContext;
      }
    };

    const takeSettledCapture = (stepIndex: number): UiSnapshotWithContext | null => {
      const reusable = settledCapture?.forStepIndex === stepIndex ? settledCapture.captured : null;
      settledCapture = null;
      return reusable;
    };

    const captureLiveSemanticSnapshot = async (
      stepIndex: number,
      actionType: "tapText" | "typeInto" | "scrollToText" | "tapAndWaitChange",
    ): Promise<UiSnapshotWithContext> => {
      // The preceding waitSettle capture already passed the post-flight guard and transition check
      // inside this queue barrier, with no input or wait since: same freshness as a new capture.
      const reusable = takeSettledCapture(stepIndex);
      if (reusable !== null) {
        guardFresh = true;
        return reusable;
      }
      // Semantic targeting always reads the live tree so cached snapshots (up to 15s old)
      // inherited from a prior ref action can never drive tapText/typeInto.
      const captured = await captureUiSnapshotWithContextInQueue(
        transport,
        device.serial,
        snapshotOpts as CaptureUiSnapshotOptions,
      );
      acceptSemanticCapture(captured, stepIndex, actionType);
      guardFresh = true;
      return captured;
    };

    const assertFocusWaitWindowContext = (
      currentContext: UiWindowContext | undefined,
      preTapContext: UiWindowContext | null,
      stepIndex: number,
    ): void => {
      if (currentContext === undefined) {
        return;
      }
      // Always block unexpected package/window drift during typeInto focus wait whenever
      // windowContext is available (regardless of guard mode).
      if (preTapContext !== null) {
        if (
          !areUiWindowContextsEquivalent(preTapContext, currentContext) &&
          !isSamePackageUiTransitionAllowed(preTapContext, currentContext)
        ) {
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI window/package changed while waiting for input focus in step ${stepIndex + 1} (typeInto) after ${executedSteps.length} executed step(s). Aborted before clearing or typing.`,
            retryable: true,
          });
        }
      }
      baseWindowContext = currentContext;
      lastKnownWindowContext = currentContext;
    };

    const waitForEditableFocus = async (
      tappedTarget: UiElement,
      preTapElements: readonly UiElement[],
      preTapFocusedEditables: readonly UiElement[],
      preTapWindowContext: UiWindowContext | null,
      stepIndex: number,
    ): Promise<UiElement | null> => {
      // R2-2(b): Always verify focus on the post-tap screen before clearing/typing/submitting,
      // even when the tapped target was already focused prior to the tap.
      const budgetMs = tappedTarget.editable
        ? TYPE_INTO_EDITABLE_FOCUS_TIMEOUT_MS
        : TYPE_INTO_TRANSITION_FOCUS_TIMEOUT_MS;
      const effectiveEnv = options.env ?? options.guardOptions?.env;
      const daemonMode = resolveUiDaemonMode(effectiveEnv, options.uiDaemonMode);
      let useDaemonThisLoop =
        options.uiDaemonManager !== undefined &&
        daemonMode !== "off" &&
        (typeof options.uiDaemonManager.isAvailable === "function"
          ? await options.uiDaemonManager.isAvailable(effectiveEnv)
          : true);

      const useWallClock = options.sleep === undefined;
      const startMs = useWallClock ? Date.now() : 0;
      let accumulatedElapsedMs = 0;
      let nextDelayMs = 80;
      let attempt = 0;

      while (true) {
        const elapsedMs = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
        const remainingMs = budgetMs - elapsedMs;
        if (attempt > 0 && remainingMs <= 0) {
          return null;
        }
        const sliceBudgetMs = attempt === 0 ? budgetMs : remainingMs;

        if (useDaemonThisLoop && options.uiDaemonManager !== undefined) {
          const quietMs = tappedTarget.editable ? 80 : 120;
          const attemptTimeoutMs = Math.max(1, Math.min(sliceBudgetMs, quietMs + 150));
          try {
            const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
              ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
              settleTimeoutMs: attemptTimeoutMs,
              quietMs,
              sleep: sleepImpl,
            });
            attempt += 1;
            assertFocusWaitWindowContext(settled.windowContext, preTapWindowContext, stepIndex);
            lastKnownElements = settled.snapshot.elements;
            guardFresh = !settled.contextChangedDuringCapture;
            const focusedEditable = findValidFocusedEditable(
              settled.snapshot.elements,
              tappedTarget,
              preTapElements,
              preTapFocusedEditables,
            );
            if (focusedEditable !== null) {
              return focusedEditable;
            }
            if (!useWallClock) {
              accumulatedElapsedMs += attemptTimeoutMs;
            }
            const afterElapsed = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
            const afterRemaining = budgetMs - afterElapsed;
            if (afterRemaining <= 0) {
              return null;
            }
            const delayMs = Math.min(nextDelayMs, afterRemaining);
            await sleepImpl(delayMs);
            accumulatedElapsedMs += delayMs;
            nextDelayMs = Math.min(160, nextDelayMs + 40);
            continue;
          } catch (error) {
            if (
              error instanceof PalmoError &&
              (error.code === "POLICY_BLOCKED" || error.code === "STALE_UI_STATE")
            ) {
              throw error;
            }
            // Fall through to adaptive polling for the remaining budget.
            useDaemonThisLoop = false;
            attempt += 1;
            continue;
          }
        }

        const pollElapsed = useWallClock ? Date.now() - startMs : accumulatedElapsedMs;
        const pollRemaining = budgetMs - pollElapsed;
        if (pollRemaining <= 0) {
          return null;
        }
        const delayMs = Math.min(nextDelayMs, pollRemaining);
        await sleepImpl(delayMs);
        accumulatedElapsedMs += delayMs;
        nextDelayMs = Math.min(160, nextDelayMs + 40);
        attempt += 1;

        let polled: UiSnapshotWithContext;
        try {
          polled = await captureUiSnapshotWithContextInQueue(
            transport,
            device.serial,
            snapshotOpts as CaptureUiSnapshotOptions,
          );
        } catch (error) {
          if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
            throw error;
          }
          return null;
        }
        assertFocusWaitWindowContext(polled.windowContext, preTapWindowContext, stepIndex);
        lastKnownElements = polled.snapshot.elements;
        guardFresh = !polled.contextChangedDuringCapture;
        const focusedEditable = findValidFocusedEditable(
          polled.snapshot.elements,
          tappedTarget,
          preTapElements,
          preTapFocusedEditables,
        );
        if (focusedEditable !== null) {
          return focusedEditable;
        }
      }
    };

    const clearFocusedField = async (
      stepIndex: number,
      focusedEditable: UiElement | null,
    ): Promise<void> => {
      await ensureGuardFresh(stepIndex, "typeInto", undefined, true);
      const comboCmd = buildShellCommand([
        "input",
        "keycombination",
        "KEYCODE_CTRL_LEFT",
        "KEYCODE_A",
      ]);
      const comboRes = await transport.shell(device.serial, comboCmd, shellOpts);
      const comboOutput = `${comboRes.stderr}\n${comboRes.stdout}`;
      const comboFailed =
        (comboRes.exitCode !== null && comboRes.exitCode !== 0) ||
        comboRes.truncated ||
        INPUT_FAILURE_RE.test(comboRes.stderr) ||
        INPUT_FAILURE_RE.test(comboRes.stdout) ||
        /\b(?:Unknown|Invalid)\s+(?:command|argument)/i.test(comboOutput);

      if (!comboFailed) {
        const delCmd = buildShellCommand(["input", "keyevent", "KEYCODE_DEL"]);
        const delRes = await transport.shell(device.serial, delCmd, shellOpts);
        assertInputCommandSucceeded(delRes, stepIndex, "typeInto", executedSteps.length, true);
        return;
      }

      // Fallback for Android 11 (SDK 30) where `input keycombination` is unavailable.
      const moveEndCmd = buildShellCommand(["input", "keyevent", "KEYCODE_MOVE_END"]);
      const moveEndRes = await transport.shell(device.serial, moveEndCmd, shellOpts);
      assertInputCommandSucceeded(moveEndRes, stepIndex, "typeInto", executedSteps.length, true);

      const delCount =
        focusedEditable !== null && focusedEditable.text.length > 0
          ? Math.min(focusedEditable.text.length, MAX_FALLBACK_CLEAR_KEYS)
          : DEFAULT_FALLBACK_CLEAR_KEYS;
      const delArgv = ["input", "keyevent", ...Array.from({ length: delCount }, () => "KEYCODE_DEL")];
      const delCmd = buildShellCommand(delArgv);
      const delRes = await transport.shell(device.serial, delCmd, shellOpts);
      assertInputCommandSucceeded(delRes, stepIndex, "typeInto", executedSteps.length, true);
    };

    const sendTap = async (
      i: number, type: UiAction["type"], session: FastUiSession | null, x: number, y: number,
    ): Promise<string> => {
      if (session !== null) {
        await runOnScrcpySession(session, i, type, active => active.tap(x, y));
        return `scrcpy:tap(${x},${y})`;
      }
      const cmd = buildShellCommand(["input", "tap", String(x), String(y)]);
      const res = await transport.shell(device.serial, cmd, shellOpts);
      assertInputCommandSucceeded(res, i, type, executedSteps.length);
      return cmd;
    };

    const sendSwipe = async (
      i: number, type: "swipe" | "scrollToText", session: FastUiSession | null,
      coords: [number, number, number, number], durationMs?: number,
    ): Promise<string> => {
      if (session !== null) {
        await runOnScrcpySession(session, i, type, active => active.swipe(...coords, durationMs));
        const [x1, y1, x2, y2] = coords;
        return `scrcpy:swipe(${x1},${y1}->${x2},${y2},${durationMs ?? DEFAULT_SWIPE_DURATION_MS}ms)`;
      }
      const argv = ["input", "swipe", ...coords.map(String)];
      if (durationMs !== undefined) argv.push(String(durationMs));
      const cmd = buildShellCommand(argv);
      const res = await transport.shell(device.serial, cmd, shellOpts);
      assertInputCommandSucceeded(res, i, type, executedSteps.length);
      return cmd;
    };

    const waitForTapChange = async (
      i: number, action: z.output<typeof TapAndWaitChangeActionSchema>, beforeHash: string,
    ): Promise<void> => {
      tapChangeSent = true;
      const start = Date.now();
      let slept = 0;
      const remaining = () => action.timeoutMs - (options.sleep ? slept : Date.now() - start);
      const pause = async (ms: number) => {
        await sleepImpl(ms);
        slept += ms;
      };
      const changed = (capture: UiSnapshotWithContext) => {
        // Check the post-flight window even when the tree raced an activity change.
        if (capture.contextChangedDuringCapture) {
          assertSemanticWindowTransition(capture, i, action.type, true);
          if (capture.windowContext) baseWindowContext = capture.windowContext;
          return false;
        }
        acceptSemanticCapture(capture, i, action.type);
        return capture.snapshot.stateHash !== beforeHash &&
          (action.waitForText === undefined ||
            findUiTextMatches(capture.snapshot.elements, action.waitForText).length > 0);
      };
      while (true) {
        try {
          const live = await captureUiSnapshotWithContextInQueue(
            transport, device.serial, snapshotOpts as CaptureUiSnapshotOptions,
          );
          if (changed(live)) {
            const budget = remaining();
            if (budget <= 0) break;
            const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
              ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
              settleTimeoutMs: budget,
              ...(options.sleep ? { sleep: pause } : {}),
            });
            if (changed(settled) && !settled.settleAbortedByError) {
              settledCapture = { forStepIndex: i + 1, captured: settled };
              break;
            }
          }
        } catch (error) {
          if (!(error instanceof PalmoError) || !error.retryable ||
              (error.code !== "UI_DUMP_FAILED" && error.code !== "ADB_TIMEOUT")) throw error;
        }
        const delay = Math.min(100, remaining());
        if (delay <= 0) {
          throw new PalmoError({
            code: "UI_ACTION_FAILED",
            message: `Timed out after ${action.timeoutMs}ms in step ${i + 1} (tapAndWaitChange) after ${executedSteps.length} executed step(s).`,
            retryable: false,
          });
        }
        await pause(delay);
      }
      tapChangeSent = false;
    };

    const captureStableScroll = async (
      i: number, action: z.output<typeof ScrollToTextActionSchema>,
    ): Promise<UiSnapshotWithContext> => {
      let previous: UiSnapshotWithContext | undefined;
      let previousBounds: UiBounds | undefined;
      // Budget only the pauses so even slow XML dumps get a second sample.
      for (let slept = 0; slept < 720; slept += 120) {
        await sleepImpl(120);
        const current = await captureLiveSemanticSnapshot(i, action.type);
        const bounds = findUiTextMatches(current.snapshot.elements, action.text, { exact: action.exact })[0]?.bounds;
        if (previous?.snapshot.stateHash === current.snapshot.stateHash ||
            (bounds && previousBounds && bounds.left === previousBounds.left && bounds.top === previousBounds.top &&
             bounds.right === previousBounds.right && bounds.bottom === previousBounds.bottom)) {
          return current;
        }
        previous = current;
        previousBounds = bounds;
      }
      // Unrelated animations must not prevent another swipe toward an absent target.
      if (previous && !previousBounds) return previous;
      throw new PalmoError({
        code: "STALE_UI_STATE",
        message: `List did not stabilize after scrolling in step ${i + 1}. No tap was sent.`,
        retryable: true,
      });
    };

    // Invalidate pre-action cached snapshot and any warm scrcpy display cache before executing steps.
    options.snapshotCache?.invalidate(device.serial);
    options.scrcpyManager?.getActiveSession(device.serial)?.invalidateDisplayCache?.();

    for (let i = 0; i < actions.length; i += 1) {
      const action = actions[i];
      if (action === undefined) {
        continue;
      }

      if (action.type === "wait") {
        if (action.ms > 0) {
          await sleepImpl(action.ms);
        }
        // An async screen change, rotation, or sensitive window may appear during wait.
        guardFresh = false;
        stateDirty = true;
        (activeScrcpySession ?? options.scrcpyManager?.getActiveSession(device.serial))
          ?.invalidateDisplayCache?.();
        executedSteps.push({
          index: i,
          type: "wait",
          waitMs: action.ms,
        });
        continue;
      }

      if (action.type === "tap" || (action.type === "tapAndWaitChange" && action.ref !== undefined)) {
        let command: string;
        if (action.type === "tap" && action.ref === undefined) {
          await ensurePreMutationHashUnchanged(i, "tap");
          await ensureGuardFresh(i, "tap");
          const { session } = await acquireScrcpySession(i, "tap");
          command = await sendTap(i, "tap", session, action.x!, action.y!);
        } else {
          const ref = action.ref!;
          // A cached ref can identify the target, but cannot provide the live pre-tap hash.
          if (action.type === "tapAndWaitChange" && (i > 0 || usedCache)) stateDirty = true;
          let target = await resolveRefElement(ref, i, action.type);
          await ensureGuardFresh(i, action.type, ref);
          const acquired = await acquireScrcpySession(i, action.type, { ref });
          if (acquired.reconnected) {
            target = await resolveRefElement(ref, i, action.type);
            await ensureGuardFresh(i, action.type, ref);
          }
          const { x, y } = target.element.center;
          command = await sendTap(i, action.type, acquired.session, x, y);
          if (action.type === "tapAndWaitChange") {
            hasMutated = true;
            await waitForTapChange(i, action, target.hash);
          }
        }
        hasMutated = true;
        stateDirty = true;
        guardFresh = false;
        executedSteps.push({
          index: i, type: action.type, command, ...(action.ref !== undefined ? { ref: action.ref } : {}),
        });
        continue;
      }

      if (action.type === "tapText" || action.type === "tapAndWaitChange" || action.type === "scrollToText") {
        await ensurePreMutationHashUnchanged(i, action.type);
        const targetIndex = action.type === "scrollToText" ? 0 : action.index ?? 0;
        let swipes = 0;
        let unchanged = 0;
        let live = await captureLiveSemanticSnapshot(i, action.type);
        while (true) {
          const target = findUiTextMatches(live.snapshot.elements, action.text!, {
            exact: action.exact === true,
          })[targetIndex];
          if (action.type === "scrollToText") {
            if (target && !action.tapOnFound) {
              stateDirty = true;
              guardFresh = false;
              executedSteps.push({ index: i, type: action.type, ref: target.ref });
              break;
            }
            if (!target && (swipes >= action.maxSwipes || unchanged >= 2)) {
              throw new PalmoError({
                code: "ELEMENT_NOT_FOUND",
                message: `Text not found after ${swipes} swipes (step ${i + 1}, after ${executedSteps.length} executed step(s)).`,
                retryable: false,
              });
            }
          } else if (!target) {
            throw new PalmoError({
              code: "ELEMENT_NOT_FOUND",
              message: `No UI element matching text "${action.text}" (index ${targetIndex}) was found on screen (step ${i + 1}, after ${executedSteps.length} executed step(s)).`,
              retryable: true,
            });
          }

          const acquired = await acquireScrcpySession(i, action.type, {
            allowSamePackageTransition: hasMutated,
          });
          if (acquired.reconnected) {
            live = action.type === "scrollToText" && swipes > 0
              ? await captureStableScroll(i, action)
              : await captureLiveSemanticSnapshot(i, action.type);
            continue;
          }
          if (action.type === "scrollToText" && accessOptions.mode === "strict") {
            const access = await assertUiAllowed(transport, device.serial, accessOptions);
            if (!access.windowContext || !live.windowContext ||
                !areUiWindowContextsEquivalent(live.windowContext, access.windowContext)) {
              throw new PalmoError({
                code: "STALE_UI_STATE",
                message: `Window changed during scrollToText in step ${i + 1} after ${executedSteps.length} executed step(s).`,
                retryable: true,
              });
            }
          }
          if (action.type === "scrollToText" && !target) {
            const previousHash = live.snapshot.stateHash;
            await sendSwipe(i, action.type, acquired.session,
              scrollGesture(live.snapshot.elements, action.direction), action.swipeDurationMs);
            hasMutated = true;
            stateDirty = true;
            guardFresh = false;
            swipes += 1;
            acquired.session?.invalidateDisplayCache?.();
            live = await captureStableScroll(i, action);
            unchanged = live.snapshot.stateHash === previousHash ? unchanged + 1 : 0;
            continue;
          }

          const { x, y } = target!.center;
          const command = await sendTap(i, action.type, acquired.session, x, y);
          hasMutated = true;
          stateDirty = true;
          guardFresh = false;
          if (expectedStateHash === undefined && action.type !== "scrollToText") {
            navigationStep = action.type === "tapAndWaitChange" ? i : i + 1;
          }
          if (action.type === "tapAndWaitChange") {
            await waitForTapChange(i, action, live.snapshot.stateHash);
          }
          executedSteps.push({ index: i, type: action.type, ref: target!.ref, command });
          break;
        }
        continue;
      }

      if (action.type === "waitForText") {
        const timeoutMs = action.timeoutMs ?? DEFAULT_WAIT_FOR_TEXT_MS;
        const exact = action.exact === true;
        const useWallClock = options.sleep === undefined;
        const startMs = useWallClock ? Date.now() : 0;
        let accumulatedSleepMs = 0;
        let nextDelayMs = 100;
        let sawValidSnapshot = false;
        let lastError: unknown;
        const reusable = takeSettledCapture(i);
        let attempt = 0;

        while (true) {
          let captured: UiSnapshotWithContext | undefined;
          try {
            captured =
              attempt === 0 && reusable !== null
                ? reusable
                : await captureUiSnapshotWithContextInQueue(
                    transport,
                    device.serial,
                    snapshotOpts as CaptureUiSnapshotOptions,
                  );
            sawValidSnapshot = true;
          } catch (error) {
            if (error instanceof PalmoError && error.code === "POLICY_BLOCKED") {
              throw error;
            }
            lastError = error;
          }
          attempt += 1;

          if (captured !== undefined) {
            acceptSemanticCapture(captured, i, "waitForText");
            const matches = findUiTextMatches(captured.snapshot.elements, action.text, { exact });
            if (matches.length > 0) {
              const waitedMs = useWallClock ? Math.max(0, Date.now() - startMs) : accumulatedSleepMs;
              stateDirty = true;
              guardFresh = false;
              executedSteps.push({
                index: i,
                type: "waitForText",
                waitMs: waitedMs,
              });
              break;
            }
          }

          const elapsedMs = useWallClock ? Date.now() - startMs : accumulatedSleepMs;
          const remainingMs = timeoutMs - elapsedMs;
          if (remainingMs <= 0) {
            if (!sawValidSnapshot && lastError !== undefined) {
              throw lastError;
            }
            throw new PalmoError({
              code: "ELEMENT_NOT_FOUND",
              message: `Timed out after ${timeoutMs}ms waiting for text "${action.text}" (step ${i + 1}, after ${executedSteps.length} executed step(s)).`,
              retryable: true,
            });
          }

          const delayMs = Math.min(nextDelayMs, remainingMs);
          await sleepImpl(delayMs);
          accumulatedSleepMs += delayMs;
          nextDelayMs = Math.min(200, nextDelayMs + 50);
        }
        continue;
      }

      if (action.type === "waitSettle") {
        const expectedPackage =
          navigationStep !== i && baseWindowContext?.resumedPackages.length === 1
            ? baseWindowContext.resumedPackages[0]
            : undefined;
        const startMs = Date.now();
        const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
          ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
          settleTimeoutMs: action.timeoutMs ?? DEFAULT_UI_SETTLE_TIMEOUT_MS,
          quietMs: action.quietMs ?? DEFAULT_UI_SETTLE_QUIET_MS,
          ...(expectedPackage !== undefined ? { expectedPackage } : {}),
          // Omitted unless injected, so the polling fallback budgets by wall clock.
          ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
        });
        const waitMs = Math.max(0, Date.now() - startMs);
        acceptSemanticCapture(settled, i, "waitSettle");

        const hashPinned = !hasMutated && expectedStateHash !== undefined;
        if (
          hashPinned &&
          (settled.snapshot.stateHash !== expectedStateHash ||
            settled.snapshot.rotation !== initialSnapshot?.rotation)
        ) {
          throw new PalmoError({
            code: "STALE_UI_STATE",
            message: `UI state changed from "${expectedStateHash}" to "${settled.snapshot.stateHash}" (rotation ${String(settled.snapshot.rotation)}) during step ${i + 1} (waitSettle) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
            retryable: true,
          });
        }

        // A capture followed by a failed poll is no longer the latest observation: never reuse it.
        const reusable = !settled.settleAbortedByError;
        settledCapture = reusable ? { forStepIndex: i + 1, captured: settled } : null;
        stateDirty = !(hashPinned && reusable);
        // Non-semantic steps must still run their own live guard before injecting input.
        guardFresh = false;
        (activeScrcpySession ?? options.scrcpyManager?.getActiveSession(device.serial))
          ?.invalidateDisplayCache?.();
        executedSteps.push({ index: i, type: "waitSettle", waitMs });
        continue;
      }

      if (action.type === "typeInto") {
        let target: UiElement;
        let preTapElements: readonly UiElement[] = [];
        let preTapFocusedEditables: readonly UiElement[] = [];
        let preTapWindowContext: UiWindowContext | null = baseWindowContext;

        if (action.ref !== undefined) {
          target = (await resolveRefElement(action.ref, i, "typeInto")).element;
          await ensureGuardFresh(i, "typeInto", action.ref);
          preTapElements =
            lastKnownElements.length > 0 ? lastKnownElements : initialSnapshot?.elements ?? [];
          preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
          preTapWindowContext = lastKnownWindowContext ?? baseWindowContext;
        } else {
          await ensurePreMutationHashUnchanged(i, "typeInto");
          const liveCapture = await captureLiveSemanticSnapshot(i, "typeInto");
          preTapElements = liveCapture.snapshot.elements;
          preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
          preTapWindowContext = liveCapture.windowContext ?? baseWindowContext;
          const matches = findUiTextMatches(preTapElements, action.textMatch!, {
            exact: action.exact === true,
            preferEditable: true,
          });
          const first = matches[0];
          if (first === undefined) {
            throw new PalmoError({
              code: "ELEMENT_NOT_FOUND",
              message: `No UI input matching "${action.textMatch!}" was found on screen (step ${i + 1}, after ${executedSteps.length} executed step(s)).`,
              retryable: true,
            });
          }
          target = first;
        }

        const focusSessionResult = await acquireScrcpySession(
          i,
          "typeInto",
          action.ref !== undefined
            ? { ref: action.ref }
            : { allowSamePackageTransition: hasMutated },
        );
        if (focusSessionResult.reconnected) {
          if (action.ref !== undefined) {
            target = (await resolveRefElement(action.ref, i, "typeInto")).element;
            preTapElements =
              lastKnownElements.length > 0 ? lastKnownElements : initialSnapshot?.elements ?? [];
            preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
            preTapWindowContext = lastKnownWindowContext ?? baseWindowContext;
          } else {
            stateDirty = true;
            const liveCapture = await captureLiveSemanticSnapshot(i, "typeInto");
            preTapElements = liveCapture.snapshot.elements;
            preTapFocusedEditables = preTapElements.filter((el) => el.editable && el.focused);
            preTapWindowContext = liveCapture.windowContext ?? baseWindowContext;
            const matches = findUiTextMatches(preTapElements, action.textMatch!, {
              exact: action.exact === true,
              preferEditable: true,
            });
            const revalidated = matches[0];
            if (revalidated === undefined) {
              throw new PalmoError({
                code: "ELEMENT_NOT_FOUND",
                message: `UI input matching "${action.textMatch!}" disappeared after scrcpy reconnect (step ${i + 1}, after ${executedSteps.length} executed step(s)).`,
                retryable: true,
              });
            }
            target = revalidated;
          }
          await ensureGuardFresh(i, "typeInto", action.ref ?? target.ref, hasMutated);
        }

        if (focusSessionResult.session !== null) {
          await runOnScrcpySession(focusSessionResult.session, i, "typeInto", (session) =>
            session.tap(target.center.x, target.center.y),
          );
        } else {
          const focusCmd = buildShellCommand([
            "input",
            "tap",
            String(target.center.x),
            String(target.center.y),
          ]);
          const focusRes = await transport.shell(device.serial, focusCmd, shellOpts);
          assertInputCommandSucceeded(focusRes, i, "typeInto", executedSteps.length);
        }

        hasMutated = true;
        stateDirty = true;
        guardFresh = false;

        const focusedEditable = await waitForEditableFocus(
          target,
          preTapElements,
          preTapFocusedEditables,
          preTapWindowContext,
          i,
        );
        if (focusedEditable === null) {
          throw new PalmoError({
            code: "UI_ACTION_FAILED",
            message: `Failed to confirm editable focus on target before clearing or typing in step ${i + 1} (typeInto) after ${executedSteps.length} executed step(s) (input text redacted).`,
            retryable: true,
          });
        }

        if (action.clearFirst === true) {
          await clearFocusedField(i, focusedEditable);
          guardFresh = false;
        }

        await ensureGuardFresh(i, "typeInto", action.ref, true);
        const textResult = await acquireScrcpySession(i, "typeInto", {
          allowSamePackageTransition: true,
        });
        if (textResult.reconnected) {
          await ensureGuardFresh(i, "typeInto", action.ref, true);
        }

        let stepCommand: string;
        if (textResult.session !== null) {
          await runOnScrcpySession(
            textResult.session,
            i,
            "typeInto",
            (session) => session.type(action.text),
            true,
          );
          stepCommand = "scrcpy:type(<redacted>)";
        } else {
          const textCmd = buildInputTextCommand(action.text);
          let textRes: ShellExecResult;
          try {
            textRes = await transport.shell(device.serial, textCmd, shellOpts);
          } catch (error) {
            const code = error instanceof PalmoError ? error.code : "ADB_COMMAND_FAILED";
            const retryable = error instanceof PalmoError ? error.retryable : true;
            throw new PalmoError({
              code,
              message: `UI action step ${i + 1} (typeInto) failed after ${executedSteps.length} executed step(s) (input text redacted).`,
              retryable,
            });
          }
          assertInputCommandSucceeded(textRes, i, "typeInto", executedSteps.length, true);
          stepCommand = "'input' 'text' <redacted>";
        }

        if (action.submit === true) {
          if (action.ref === undefined && expectedStateHash === undefined) navigationStep = i + 1;
          guardFresh = false;
          await ensureGuardFresh(i, "typeInto", action.ref, true);
          const forceAdbEnter =
            requestedDriver === "auto" && useScrcpy && resolveAndroidKeyCode("ENTER") === null;
          usedAdbForKey ||= forceAdbEnter;
          const enterSession = forceAdbEnter
            ? null
            : (
                await acquireScrcpySession(i, "typeInto", {
                  allowSamePackageTransition: true,
                })
              ).session;
          if (enterSession !== null) {
            await runOnScrcpySession(enterSession, i, "typeInto", (session) =>
              session.key("ENTER"),
            );
            stepCommand = `${stepCommand}+scrcpy:key(ENTER)`;
          } else {
            const enterCmd = buildShellCommand(["input", "keyevent", "ENTER"]);
            const enterRes = await transport.shell(device.serial, enterCmd, shellOpts);
            assertInputCommandSucceeded(enterRes, i, "typeInto", executedSteps.length, true);
            stepCommand = `${stepCommand}+'input' 'keyevent' 'ENTER'`;
          }
        }

        hasMutated = true;
        stateDirty = true;
        guardFresh = false;
        executedSteps.push({
          index: i,
          type: "typeInto",
          ref: action.ref ?? target.ref,
          command: stepCommand,
        });
        continue;
      }

      if (action.type === "type") {
        if (action.ref !== undefined) {
          let element = (await resolveRefElement(action.ref, i, "type")).element;
          await ensureGuardFresh(i, "type", action.ref);

          const focusResult = await acquireScrcpySession(i, "type", { ref: action.ref });
          if (focusResult.reconnected) {
            element = (await resolveRefElement(action.ref, i, "type")).element;
            await ensureGuardFresh(i, "type", action.ref);
          }

          if (focusResult.session !== null) {
            await runOnScrcpySession(focusResult.session, i, "type", (session) =>
              session.tap(element.center.x, element.center.y),
            );
          } else {
            const focusCmd = buildShellCommand([
              "input",
              "tap",
              String(element.center.x),
              String(element.center.y),
            ]);
            const focusRes = await transport.shell(device.serial, focusCmd, shellOpts);
            assertInputCommandSucceeded(focusRes, i, "type", executedSteps.length);
          }

          hasMutated = true;
          stateDirty = true;
          guardFresh = false;
        } else {
          await ensurePreMutationHashUnchanged(i, "type");
        }

        // In strict mode, re-verify guard & window context before injecting text (also protects after focus tap).
        const allowSamePackage = action.ref !== undefined || hasMutated;
        await ensureGuardFresh(i, "type", action.ref, allowSamePackage);
        let stepCommand: string;
        const textResult = await acquireScrcpySession(
          i,
          "type",
          action.ref !== undefined
            ? { ref: action.ref }
            : { allowSamePackageTransition: allowSamePackage },
        );
        if (action.ref !== undefined && textResult.reconnected) {
          const revalidatedTarget = (await resolveRefElement(action.ref, i, "type")).element;
          if (!revalidatedTarget.focused) {
            throw new PalmoError({
              code: "STALE_UI_STATE",
              message: `UI target "${action.ref}" lost focus after scrcpy reconnect/fallback before injecting text in step ${i + 1} (type ref=${action.ref}) after ${executedSteps.length} executed step(s). Re-capture snapshot and retry.`,
              retryable: true,
            });
          }
          await ensureGuardFresh(i, "type", action.ref, true);
        }
        if (textResult.session !== null) {
          await runOnScrcpySession(
            textResult.session,
            i,
            "type",
            (session) => session.type(action.text),
            true,
          );
          stepCommand = "scrcpy:type(<redacted>)";
        } else {
          const textCmd = buildInputTextCommand(action.text);
          let textRes: ShellExecResult;
          try {
            textRes = await transport.shell(device.serial, textCmd, shellOpts);
          } catch (error) {
            const code = error instanceof PalmoError ? error.code : "ADB_COMMAND_FAILED";
            const retryable = error instanceof PalmoError ? error.retryable : true;
            throw new PalmoError({
              code,
              message: `UI action step ${i + 1} (type) failed after ${executedSteps.length} executed step(s) (input text redacted).`,
              retryable,
            });
          }
          assertInputCommandSucceeded(textRes, i, "type", executedSteps.length, true);
          stepCommand = "'input' 'text' <redacted>";
        }

        hasMutated = true;
        stateDirty = true;
        guardFresh = false;

        const step: {
          index: number;
          type: "type";
          ref?: string;
          command: string;
        } = {
          index: i,
          type: "type",
          command: stepCommand,
        };
        if (action.ref !== undefined) {
          step.ref = action.ref;
        }
        executedSteps.push(step);
        continue;
      }

      if (action.type === "swipe") {
        await ensurePreMutationHashUnchanged(i, "swipe");
        await ensureGuardFresh(i, "swipe");
        const swipeResult = await acquireScrcpySession(i, "swipe");
        const stepCommand = await sendSwipe(i, "swipe", swipeResult.session,
          [action.x1, action.y1, action.x2, action.y2], action.durationMs);

        hasMutated = true;
        stateDirty = true;
        guardFresh = false;

        executedSteps.push({
          index: i,
          type: "swipe",
          command: stepCommand,
        });
        continue;
      }

      // action.type === "key"
      await ensurePreMutationHashUnchanged(i, "key");
      const allowSamePackage = hasMutated;
      await ensureGuardFresh(i, "key", undefined, allowSamePackage);
      let stepCommand: string;
      // `input keyevent` accepts every Android key name; the scrcpy keycode map does not.
      const forceAdbKey =
        requestedDriver === "auto" && useScrcpy && resolveAndroidKeyCode(action.key) === null;
      usedAdbForKey ||= forceAdbKey;
      const keySession = forceAdbKey
        ? null
        : (
            await acquireScrcpySession(i, "key", {
              allowSamePackageTransition: allowSamePackage,
            })
          ).session;
      if (keySession !== null) {
        await runOnScrcpySession(keySession, i, "key", (session) =>
          session.key(action.key),
        );
        stepCommand = `scrcpy:key(${action.key})`;
      } else {
        const cmd = buildShellCommand(["input", "keyevent", action.key]);
        const res = await transport.shell(device.serial, cmd, shellOpts);
        assertInputCommandSucceeded(res, i, "key", executedSteps.length);
        stepCommand = cmd;
      }

      hasMutated = true;
      stateDirty = true;
      guardFresh = false;

      executedSteps.push({
        index: i,
        type: "key",
        command: stepCommand,
      });
    }

    let finalSnapshot: UiSnapshot | undefined;
    if (options.thenSnapshot === true) {
      const settleTimeoutMs = options.settleTimeoutMs ??
        (actions.some(shouldAutoSettle) ? DEFAULT_UI_SETTLE_TIMEOUT_MS : 0);
      const settled = await captureSettledUiSnapshotInQueue(transport, device.serial, {
        ...(snapshotOpts as CaptureSettledUiSnapshotOptions),
        settleTimeoutMs,
        ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
      });

      finalSnapshot = settled.snapshot;
      if (
        !settled.settleAbortedByError &&
        options.snapshotCache !== undefined &&
        !settled.contextChangedDuringCapture &&
        accessOptions.mode === "strict" &&
        settled.windowContext !== undefined
      ) {
        options.snapshotCache.set(device.serial, {
          snapshot: settled.snapshot,
          windowContext: settled.windowContext,
          maxNodes: resolvedMaxNodes,
          guardMode: accessOptions.mode,
        });
      }
    }

    const result: {
      serial: string;
      driver: "adb" | "scrcpy";
      initialStateHash: string | null;
      executedCount: number;
      steps: readonly ExecutedUiActionStep[];
      snapshot?: UiSnapshot;
    } = {
      serial: device.serial,
      driver: usedAdbForKey && !acquiredScrcpy ? "adb" : actualDriver,
      initialStateHash: baseStateHash,
      executedCount: executedSteps.length,
      steps: executedSteps,
    };

    if (finalSnapshot !== undefined) {
      result.snapshot = finalSnapshot;
    }

    return result;
  }).catch((error: unknown) => {
    if (!tapChangeSent) throw error;
    const detail = error instanceof PalmoError ? error.message.replace(" Re-capture snapshot and retry.", "") : "UI action failed.";
    const failure = new PalmoError({
      code: error instanceof PalmoError ? error.code : "UI_ACTION_FAILED",
      message: detail + " The tap was sent. Check the screen before repeating it.",
      retryable: false,
    });
    failure.cause = error;
    throw failure;
  });
}
