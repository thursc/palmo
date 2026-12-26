import { z } from "zod";
import { type ScrcpySessionManager, type UiDriver } from "../scrcpy.js";
import { type UiGuardOptions, type UiSnapshot, type UiSnapshotCache } from "../snapshot.js";
import {
  MAX_UI_SETTLE_QUIET_MS,
  MAX_UI_SETTLE_TIMEOUT_MS,
  MIN_UI_SETTLE_QUIET_MS,
  type UiDaemonManager,
  type UiDaemonMode,
} from "../ui-daemon.js";

const UI_REF_RE = /^e[1-9]\d*$/;
const ANDROID_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ANDROID_KEY_DIGITS_RE = /^\d+$/;
const MAX_BATCH_ACTIONS = 50;
const MAX_COORD = 100_000;
export const MAX_WAIT_MS = 10_000;
const MIN_WAIT_FOR_TEXT_MS = 200;
export const DEFAULT_WAIT_FOR_TEXT_MS = 3_000;
const MAX_TEXT_MATCH_LENGTH = 200;
const MAX_TEXT_MATCH_INDEX = 100;
const MAX_SWIPE_DURATION_MS = 10_000;
const MAX_TYPE_LENGTH = 1_000;
const BLOCKED_STRICT_KEYS: ReadonlySet<string> = new Set([
  "NOTIFICATION",
  "KEYCODE_NOTIFICATION",
  "83",
]);

export function isBlockedStrictKey(normalizedKey: string): boolean {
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

export function hasDisallowedTypeChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

const NAVIGATION_KEY = /^(?:(?:KEYCODE_)?(?:ENTER|BACK|HOME|SEARCH)|66|4|3|84)$/;

const AndroidKeySchema = z
  .union([z.string(), z.number().int().min(0).max(999)])
  .transform((value, ctx): string => {
    if (typeof value === "number") {
      return String(value);
    }
    const navigationKey = value.trim().toUpperCase();
    if (NAVIGATION_KEY.test(navigationKey) || /^(?:KEYCODE_)?TAB$/.test(navigationKey)) return navigationKey;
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

export function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const pathLabel = issue.path.length > 0 ? issue.path.join(".") : "actions";
      return `${pathLabel}: ${issue.message}`;
    })
    .join("; ");
}

export type SemanticActionType = "tapText" | "typeInto" | "waitForText" | "waitSettle"
  | "scrollToText" | "tapAndWaitChange";

export function shouldAutoSettle(action: UiAction): boolean {
  return action.type === "tap" || action.type === "tapText" ||
    action.type === "scrollToText" || action.type === "tapAndWaitChange" ||
    (action.type === "typeInto" && action.submit === true) ||
    (action.type === "key" && NAVIGATION_KEY.test(action.key));
}
