import { mockGuardShell } from "../helpers/guard-mock.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AdbTransport, ShellExecResult } from "../../src/core/adb/transport.js";
import { PalmoError } from "../../src/core/types.js";
import {
  UiActionBatchSchema,
  UiActionSchema,
  buildInputTextCommand,
  encodeInputText,
  findUiTextMatches,
  runUiActions,
} from "../../src/core/ui/actions.js";
import { shouldAutoSettle } from "../../src/core/ui/actions/types.js";
import { UiDaemonManager } from "../../src/core/ui/ui-daemon.js";
import {
  ScrcpySessionManager,
  type FastUiSession,
} from "../../src/core/ui/scrcpy.js";
import {
  UiSnapshotCache,
  captureUiSnapshot,
  parseUiHierarchyXml,
} from "../../src/core/ui/snapshot.js";

const tempDirs: string[] = [];

function createTempDataDir(prefix = "palmo-ui-act-test-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SAFE_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{123 #10 type=standard A=10123:com.example.notes}
      mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
      * Hist #0: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

const SAFE_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const SAFE_WINDOWS_WITH_IME_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{333 u0 InputMethod}:
    mOwnerUid=10150 package=com.google.android.inputmethod.latin
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxwrap) ty=INPUT_METHOD fl=0x800108}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const OTHER_APP_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{456 #12 type=standard A=10180:com.android.settings}
      mResumedActivity: ActivityRecord{xyz456 u0 com.android.settings/.Settings t12}
      * Hist #0: ActivityRecord{xyz456 u0 com.android.settings/.Settings t12}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

const OTHER_APP_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{555 u0 com.android.settings/com.android.settings.Settings}:
    mOwnerUid=10180 package=com.android.settings
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{555 u0 com.android.settings/com.android.settings.Settings}
  mFocusedApp=ActivityRecord{xyz456 u0 com.android.settings/.Settings t12}
`;

const SAME_PKG_OTHER_ACTIVITY_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{123 #10 type=standard A=10123:com.example.notes}
      mResumedActivity: ActivityRecord{def789 u0 com.example.notes/.DetailActivity t10}
      * Hist #0: ActivityRecord{def789 u0 com.example.notes/.DetailActivity t10}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

const SAME_PKG_OTHER_ACTIVITY_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{666 u0 com.example.notes/com.example.notes.DetailActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{666 u0 com.example.notes/com.example.notes.DetailActivity}
  mFocusedApp=ActivityRecord{def789 u0 com.example.notes/.DetailActivity t10}
`;

const SAME_APP_ALERT_DIALOG_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{999 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION fl=0x1820002}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{999 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const SAME_APP_POPUP_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{888 u0 PopupWindow:a1b2c3}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=0x1820008}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const KEYGUARD_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{123 #10 type=standard A=10123:com.example.notes}
      mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
      * Hist #0: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=true
    mAodShowing=false
`;

const SENSITIVE_ACTIVITIES_DUMP = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0 (activities from top to bottom):
  RootTask #1: type=standard mode=fullscreen
    * Task{999 #20 type=standard A=10200:com.nu.production}
      mResumedActivity: ActivityRecord{def999 u0 com.nu.production/.MainActivity t20}
      * Hist #0: ActivityRecord{def999 u0 com.nu.production/.MainActivity t20}
        mVisibleRequested=true mVisible=true
        state=RESUMED
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;

const FLAG_SECURE_WINDOWS_DUMP = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=FLAG_SECURE}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const SCREEN_A_XML = `<hierarchy rotation="0">
  <node text="Search" class="android.widget.EditText" clickable="true" enabled="true" bounds="[40,100][840,200]" />
  <node text="Continue" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][500,520]" />
</hierarchy>`;

const SCREEN_B_XML = `<hierarchy rotation="0">
  <node text="Confirm delete" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][500,520]" />
</hierarchy>`;

function makeNonReentrantTransport(
  handler: (cmd: string) => Promise<ShellExecResult> | ShellExecResult,
): {
  readonly transport: AdbTransport;
  readonly shellSpy: ReturnType<typeof vi.fn>;
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const shellSpy = vi.fn(async (_serial: string, command: string | readonly string[]) => {
    const cmd = Array.isArray(command) ? command.join(" ") : command;
    return mockGuardShell(cmd, handler);
  });

  // Deliberately non-reentrant lock: throws immediately if code nests transport.enqueue().
  let locked = false;
  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>): Promise<T> => {
    if (locked) {
      throw new Error("DEADLOCK: nested transport.enqueue() detected");
    }
    locked = true;
    try {
      return await task();
    } finally {
      locked = false;
    }
  });

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => [{ serial: "PIX-001", state: "device" as const }]),
    shell: shellSpy,
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: enqueueSpy,
  };

  return { transport, shellSpy, enqueueSpy };
}

describe("UiActionSchema validation and shell escaping", () => {
  it("validates tap, type, swipe, key, and wait schemas strictly", () => {
    expect(UiActionSchema.safeParse({ type: "tap", ref: "e1" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "tap", x: 0, y: 120 }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "tap", ref: "e1", x: 10, y: 20 }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "tap", x: 10 }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "tap", x: -1, y: 10 }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "tap", ref: "e0" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "tap", ref: "e1;rm" }).success).toBe(false);

    expect(UiActionSchema.safeParse({ type: "type", text: "hello world", ref: "e1" }).success).toBe(
      true,
    );
    expect(UiActionSchema.safeParse({ type: "type", text: "" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "line1\nline2" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "bad\rtext" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "bad\0text" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "100%safe" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "50% off" }).success).toBe(true);

    expect(
      UiActionSchema.safeParse({ type: "swipe", x1: 100, y1: 800, x2: 100, y2: 200, durationMs: 300 })
        .success,
    ).toBe(true);
    expect(
      UiActionSchema.safeParse({ type: "swipe", x1: 0, y1: 0, x2: 10, y2: 10, durationMs: 0 })
        .success,
    ).toBe(false);

    expect(UiActionSchema.safeParse({ type: "key", key: "KEYCODE_BACK" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "key", key: "ENTER" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "key", key: "66" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "key", key: 4 }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "key", key: "999" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "key", key: "1000" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "key", key: 1000 }).success).toBe(false);
    expect(UiActionSchema.parse({ type: "key", key: "back" })).toEqual({ type: "key", key: "BACK" });
    expect(UiActionSchema.safeParse({ type: "key", key: "volume_up" }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "key", key: "BACK; rm -rf /" }).success).toBe(false);

    expect(UiActionSchema.safeParse({ type: "wait", ms: 0 }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "wait", ms: 10_000 }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "wait", ms: 10_001 }).success).toBe(false);
    expect(UiActionBatchSchema.safeParse([]).success).toBe(false);
  });

  it("safely encodes spaces as %s, rejects literal %s, and POSIX-escapes shell metacharacters in type commands", () => {
    expect(encodeInputText("hello world")).toBe("hello%sworld");
    expect(encodeInputText("50% off")).toBe("50%%soff");
    expect(() => encodeInputText("100%safe")).toThrowError(/%s/);
    expect(buildInputTextCommand("a'b; $(id) | `rm`")).toBe(
      `'input' 'text' 'a'\\''b;%s$(id)%s|%s\`rm\`'`,
    );
  });
});

describe("runUiActions (expectedStateHash, ref invalidation, strict guard)", () => {
  it("aborts before any action when expectedStateHash does not match (STALE_UI_STATE)", async () => {
    const inputCommands: string[] = [];
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e1" }],
        expectedStateHash: "0000000000000000",
      }),
    ).rejects.toMatchObject({
      code: "STALE_UI_STATE",
      retryable: true,
    });

    expect(inputCommands).toEqual([]);
  });

  it("invalidates subsequent refs when a prior action mutates the screen and aborts at 1st deviation", async () => {
    let activeXml = SCREEN_A_XML;
    const inputCommands: string[] = [];
    const expectedHash = parseUiHierarchyXml(SCREEN_A_XML).stateHash;

    const { transport, enqueueSpy } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: activeXml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
        // Simulate screen transition triggered by tapping e1.
        activeXml = SCREEN_B_XML;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [
          { type: "tap", ref: "e1" },
          { type: "tap", ref: "e2" },
        ],
        expectedStateHash: expectedHash,
      }),
    ).rejects.toMatchObject({
      code: "STALE_UI_STATE",
      retryable: true,
    });

    // Only step 1 executed; step 2 (ref=e2) was aborted before sending input tap!
    expect(inputCommands).toEqual(["'input' 'tap' '440' '150'"]);
    // Non-reentrant queue entered exactly once (no deadlock).
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it("invalidates snapshot after wait and aborts [wait, tap(ref)] if screen changed asynchronously", async () => {
    let activeXml = SCREEN_A_XML;
    const inputCommands: string[] = [];

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: activeXml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [
          { type: "wait", ms: 200 },
          { type: "tap", ref: "e1" },
        ],
        sleep: async () => {
          // Simulate async UI navigation occurring during wait.
          activeXml = SCREEN_B_XML;
        },
      }),
    ).rejects.toMatchObject({
      code: "STALE_UI_STATE",
      retryable: true,
    });

    expect(inputCommands).toEqual([]);
  });

  it("aborts coordinate/swipe follow-ups on any window/activity drift, and aborts type/key on cross-package hijacks (mid-batch screen drift)", async () => {
    const expectedHash = parseUiHierarchyXml(SCREEN_A_XML).stateHash;

    // 1. Cross-package switch MUST abort every follow-up type (tap, swipe, key, type)
    for (const followUp of [
      { type: "tap" as const, x: 200, y: 300 },
      { type: "swipe" as const, x1: 100, y1: 500, x2: 100, y2: 200 },
      { type: "key" as const, key: "ENTER" },
      { type: "type" as const, text: "hello" },
    ]) {
      let deviated = false;
      const inputCommands: string[] = [];

      const { transport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return {
            stdout: deviated ? OTHER_APP_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return {
            stdout: deviated ? OTHER_APP_WINDOWS_DUMP : SAFE_WINDOWS_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'cat'")) {
          return {
            stdout: deviated ? SCREEN_B_XML : SCREEN_A_XML,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'input'")) {
          inputCommands.push(cmd);
          deviated = true;
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      await expect(
        runUiActions(transport, undefined, {
          actions: [{ type: "tap", x: 100, y: 200 }, followUp],
          expectedStateHash: expectedHash,
        }),
        `expected STALE_UI_STATE on other app before ${followUp.type}`,
      ).rejects.toMatchObject({
        code: "STALE_UI_STATE",
        retryable: true,
      });

      expect(inputCommands).toEqual(["'input' 'tap' '100' '200'"]);
    }

    // 2. Same-package Activity / AlertDialog / PopupWindow STILL abort coordinate tap and swipe follow-ups
    // (and pre-mutation type/key after wait) so button coordinates cannot silently click the wrong screen!
    const sameAppDeviations = [
      {
        label: "other Activity in same package",
        activities: SAME_PKG_OTHER_ACTIVITY_ACTIVITIES_DUMP,
        windows: SAME_PKG_OTHER_ACTIVITY_WINDOWS_DUMP,
      },
      {
        label: "same-app AlertDialog",
        activities: SAFE_ACTIVITIES_DUMP,
        windows: SAME_APP_ALERT_DIALOG_WINDOWS_DUMP,
      },
      {
        label: "unexpected PopupWindow",
        activities: SAFE_ACTIVITIES_DUMP,
        windows: SAME_APP_POPUP_WINDOWS_DUMP,
      },
    ];

    for (const deviation of sameAppDeviations) {
      for (const followUp of [
        { type: "tap" as const, x: 200, y: 300 },
        { type: "swipe" as const, x1: 100, y1: 500, x2: 100, y2: 200 },
      ]) {
        let deviated = false;
        const inputCommands: string[] = [];

        const { transport } = makeNonReentrantTransport((cmd) => {
          if (cmd.includes("dumpsys activity activities")) {
            return {
              stdout: deviated ? deviation.activities : SAFE_ACTIVITIES_DUMP,
              stderr: "",
              exitCode: 0,
              truncated: false,
            };
          }
          if (cmd.includes("dumpsys window windows")) {
            return {
              stdout: deviated ? deviation.windows : SAFE_WINDOWS_DUMP,
              stderr: "",
              exitCode: 0,
              truncated: false,
            };
          }
          if (cmd.includes("'cat'")) {
            return {
              stdout: deviated ? SCREEN_B_XML : SCREEN_A_XML,
              stderr: "",
              exitCode: 0,
              truncated: false,
            };
          }
          if (cmd.includes("'input'")) {
            inputCommands.push(cmd);
            deviated = true;
          }
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        });

        await expect(
          runUiActions(transport, undefined, {
            actions: [{ type: "tap", x: 100, y: 200 }, followUp],
            expectedStateHash: expectedHash,
          }),
          `expected STALE_UI_STATE on ${deviation.label} before ${followUp.type}`,
        ).rejects.toMatchObject({
          code: "STALE_UI_STATE",
          retryable: true,
        });

        expect(inputCommands).toEqual(["'input' 'tap' '100' '200'"]);
      }

      // Pre-mutation [wait, type] and [wait, key] STILL enforce strict context equivalence
      let waited = false;
      const preMutationCmds: string[] = [];
      const { transport: waitTransport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return {
            stdout: waited ? deviation.activities : SAFE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return {
            stdout: waited ? deviation.windows : SAFE_WINDOWS_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'input'")) {
          preMutationCmds.push(cmd);
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      await expect(
        runUiActions(waitTransport, undefined, {
          actions: [
            { type: "wait", ms: 50 },
            { type: "type", text: "must-abort" },
          ],
          sleep: async () => {
            waited = true;
          },
        }),
        `expected pre-mutation STALE_UI_STATE on ${deviation.label}`,
      ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
      expect(preMutationCmds).toEqual([]);
    }
  });

  it("allows Calculator-style ref batch when display text mutates and preview TextView shifts ref indices", async () => {
    const buildCalcXml = (display: string, preview: string): string => `<hierarchy rotation="0">
  <node resource-id="com.example.calc:id/display" text="${display}" class="android.widget.EditText" clickable="true" enabled="true" bounds="[40,100][1040,260]" />
  <node resource-id="com.example.calc:id/preview" text="${preview}" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,280][1040,360]" />
  <node resource-id="com.example.calc:id/btn_2" text="2" content-desc="2" class="android.widget.Button" clickable="true" enabled="true" bounds="[300,800][500,960]" />
  <node resource-id="com.example.calc:id/btn_plus" text="+" content-desc="Plus" class="android.widget.Button" clickable="true" enabled="true" bounds="[800,800][1000,960]" />
  <node resource-id="com.example.calc:id/btn_3" text="3" content-desc="3" class="android.widget.Button" clickable="true" enabled="true" bounds="[550,800][750,960]" />
  <node resource-id="com.example.calc:id/btn_eq" text="=" content-desc="Equals" class="android.widget.Button" clickable="true" enabled="true" bounds="[800,1000][1000,1160]" />
</hierarchy>`;

    let displayText = "0";
    let previewText = "";
    const inputCommands: string[] = [];
    const initialXml = buildCalcXml(displayText, previewText);
    const initialSnap = parseUiHierarchyXml(initialXml);
    // e1=display("0"), preview is empty (pruned), e2="2", e3="+", e4="3", e5="="
    expect(initialSnap.elements.map((el) => `${el.ref}:${el.text}`)).toEqual([
      "e1:0",
      "e2:2",
      "e3:+",
      "e4:3",
      "e5:=",
    ]);

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: buildCalcXml(displayText, previewText),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input' 'tap' '400' '880'")) {
        inputCommands.push(cmd);
        displayText = "2";
      } else if (cmd.includes("'input' 'tap' '900' '880'")) {
        inputCommands.push(cmd);
        displayText = "2+";
      } else if (cmd.includes("'input' 'tap' '650' '880'")) {
        inputCommands.push(cmd);
        displayText = "2+3";
        // Preview TextView becomes non-empty, inserting a new node BEFORE buttons and shifting e5 -> e6!
        previewText = "5";
      } else if (cmd.includes("'input' 'tap' '900' '1080'")) {
        inputCommands.push(cmd);
        displayText = "5";
        previewText = "";
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const result = await runUiActions(transport, undefined, {
      actions: [
        { type: "tap", ref: "e2" },
        { type: "tap", ref: "e3" },
        { type: "tap", ref: "e4" },
        { type: "tap", ref: "e5" },
      ],
      expectedStateHash: initialSnap.stateHash,
      settleTimeoutMs: 0,
      thenSnapshot: true,
    });

    expect(result.executedCount).toBe(4);
    expect(result.snapshot?.elements[0]?.text).toBe("5");
    expect(inputCommands).toEqual([
      "'input' 'tap' '400' '880'",
      "'input' 'tap' '900' '880'",
      "'input' 'tap' '650' '880'",
      "'input' 'tap' '900' '1080'",
    ]);
  });

  it("allows form batch [tap(ref), type(ref), key ENTER] when EditText focus/text changes and InputMethod opens", async () => {
    const buildFormXml = (text: string, focused: boolean): string => `<hierarchy rotation="0">
  <node text="Notes" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,20][400,80]" />
  <node resource-id="com.example.notes:id/input" text="${text}" class="android.widget.EditText" clickable="true" editable="true" focused="${focused ? "true" : "false"}" enabled="true" bounds="[40,100][840,200]" />
  <node resource-id="com.example.notes:id/send" text="Send" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][500,520]" />
</hierarchy>`;

    let fieldText = "Search";
    let fieldFocused = false;
    let imeVisible = false;
    let dumpCount = 0;
    const inputCommands: string[] = [];
    const initialSnap = parseUiHierarchyXml(buildFormXml(fieldText, fieldFocused));

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: imeVisible ? SAFE_WINDOWS_WITH_IME_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCount += 1;
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: buildFormXml(fieldText, fieldFocused),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input' 'tap'")) {
        inputCommands.push(cmd);
        fieldFocused = true;
        imeVisible = true;
      } else if (cmd.includes("'input' 'text'")) {
        inputCommands.push(cmd);
        fieldText = "hello";
      } else if (cmd.includes("'input' 'keyevent'")) {
        inputCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const result = await runUiActions(transport, undefined, {
      actions: [
        { type: "tap", ref: "e2" },
        { type: "type", ref: "e2", text: "hello" },
        { type: "key", key: "ENTER" },
      ],
      expectedStateHash: initialSnap.stateHash,
    });

    expect(result.executedCount).toBe(3);
    // 1 initial dump + 1 ref revalidation for step 2; step 3 (key ENTER) does NOT dump!
    expect(dumpCount).toBe(2);
    expect(inputCommands).toEqual([
      "'input' 'tap' '440' '150'",
      "'input' 'tap' '440' '150'",
      "'input' 'text' 'hello'",
      "'input' 'keyevent' 'ENTER'",
    ]);
  });

  it("allows coordinate+key batch with initial expectedStateHash without mid-batch uiautomator dumps", async () => {
    let screenText = "Initial";
    let dumpCount = 0;
    const inputCommands: string[] = [];

    const buildXml = (label: string): string => `<hierarchy rotation="0">
  <node text="${label}" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;

    const initialHash = parseUiHierarchyXml(buildXml(screenText)).stateHash;

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCount += 1;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: buildXml(screenText), stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
        screenText = `Changed-${inputCommands.length}`;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const result = await runUiActions(transport, undefined, {
      actions: [
        { type: "tap", x: 200, y: 300 },
        { type: "tap", x: 400, y: 500 },
        { type: "key", key: "HOME" },
      ],
      expectedStateHash: initialHash,
    });

    expect(result.executedCount).toBe(3);
    expect(dumpCount).toBe(1);
    expect(inputCommands).toEqual([
      "'input' 'tap' '200' '300'",
      "'input' 'tap' '400' '500'",
      "'input' 'keyevent' 'HOME'",
    ]);
  });

  it("avoids uiautomator dumps and dumpsys overhead in open-mode scrcpy coordinate/key batches", async () => {
    const events: string[] = [];
    const manager = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async (x, y) => {
          events.push(`tap(${x},${y})`);
        },
        swipe: async () => undefined,
        type: async () => undefined,
        key: async (key) => {
          events.push(`key(${key})`);
        },
        close: async () => undefined,
      }),
    });

    const { transport, shellSpy } = makeNonReentrantTransport(() => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const result = await runUiActions(transport, undefined, {
      driver: "scrcpy",
      scrcpyManager: manager,
      guardOptions: { mode: "open" },
      actions: [
        { type: "tap", x: 100, y: 200 },
        { type: "tap", x: 300, y: 400 },
        { type: "key", key: "HOME" },
      ],
    });

    expect(result.driver).toBe("scrcpy");
    expect(result.executedCount).toBe(3);
    expect(events).toEqual(["tap(100,200)", "tap(300,400)", "key(HOME)"]);
    expect(shellSpy).not.toHaveBeenCalled();

    await manager.closeAll();
  });

  it("sends keys unknown to scrcpy through ADB in auto mode without dropping the warm session", async () => {
    const scrcpyKeys: string[] = [];
    const inputCommands: string[] = [];
    const closeSpy = vi.fn(async () => undefined);
    const manager = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async (key) => {
          scrcpyKeys.push(key);
        },
        close: closeSpy,
      }),
    });
    const { transport } = makeNonReentrantTransport((cmd) => {
      inputCommands.push(cmd);
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });
    const run = (driver: "auto" | "scrcpy", keys: readonly string[]) =>
      runUiActions(transport, undefined, {
        driver,
        scrcpyManager: manager,
        guardOptions: { mode: "open" },
        actions: keys.map((key) => ({ type: "key" as const, key })),
      });

    const adbOnly = await run("auto", ["KEYCODE_LANGUAGE_SWITCH"]);
    expect(adbOnly.driver).toBe("adb");
    expect(manager.hasActiveSession(adbOnly.serial)).toBe(false);

    const mixed = await run("auto", ["HOME", "KEYCODE_LANGUAGE_SWITCH", "BACK"]);
    expect(mixed.driver).toBe("scrcpy");
    expect(mixed.steps[1]?.command).toBe("'input' 'keyevent' 'KEYCODE_LANGUAGE_SWITCH'");
    expect(scrcpyKeys).toEqual(["HOME", "BACK"]);
    expect(inputCommands).toEqual([
      "'input' 'keyevent' 'KEYCODE_LANGUAGE_SWITCH'",
      "'input' 'keyevent' 'KEYCODE_LANGUAGE_SWITCH'",
    ]);
    expect(closeSpy).not.toHaveBeenCalled();

    // An explicit scrcpy driver never falls back silently.
    await run("scrcpy", ["KEYCODE_LANGUAGE_SWITCH"]);
    expect(scrcpyKeys).toEqual(["HOME", "BACK", "KEYCODE_LANGUAGE_SWITCH"]);

    await manager.closeAll();
  });

  it("aborts with STALE_UI_STATE when target ref button changes label, shifts with a different size, or rotation changes after step 1", async () => {
    const baseXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/b" text="Save" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][300,500]" />
</hierarchy>`;

    const mutatedCases = [
      {
        label: "button label changed",
        xml: `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/b" text="Delete all" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][300,500]" />
</hierarchy>`,
      },
      {
        label: "button shifted position significantly and grew beyond the size tolerance",
        xml: `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/b" text="Save" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,700][300,900]" />
</hierarchy>`,
      },
      {
        label: "screen rotation changed",
        xml: `<hierarchy rotation="1">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/b" text="Save" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][300,500]" />
</hierarchy>`,
      },
    ];

    for (const mutated of mutatedCases) {
      let step1Done = false;
      const inputCommands: string[] = [];

      const { transport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: step1Done ? mutated.xml : baseXml, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'input'")) {
          inputCommands.push(cmd);
          step1Done = true;
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      await expect(
        runUiActions(transport, undefined, {
          actions: [
            { type: "tap", ref: "e1" },
            { type: "tap", ref: "e2" },
          ],
        }),
        `expected STALE_UI_STATE for ${mutated.label}`,
      ).rejects.toMatchObject({
        code: "STALE_UI_STATE",
        retryable: true,
      });

      expect(inputCommands).toEqual(["'input' 'tap' '200' '150'"]);
    }
  });

  it("aborts with POLICY_BLOCKED if keyguard activates mid-batch in strict mode", async () => {
    let locked = false;
    const inputCommands: string[] = [];

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: locked ? KEYGUARD_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
        locked = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [
          { type: "tap", x: 100, y: 200 },
          { type: "tap", x: 150, y: 250 },
        ],
      }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });

    expect(inputCommands).toEqual(["'input' 'tap' '100' '200'"]);
  });

  it("allows form batch [tap(ref), type, key ENTER] with 1 dump, rejects spoofed IME overlay, rejects initial wait drift, and enforces ref compatibility in open mode", async () => {
    // 1. [tap(ref), type (no ref), key ENTER] runs with only 1 initial dump even as text/IME change
    let dumpCount = 0;
    let imeVisible = false;
    const cmds1: string[] = [];
    const formXml = `<hierarchy rotation="0">
  <node resource-id="com.example.notes:id/input" text="Search" class="android.widget.EditText" clickable="true" editable="true" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;

    const { transport: formTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: imeVisible ? SAFE_WINDOWS_WITH_IME_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCount += 1;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: formXml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        cmds1.push(cmd);
        imeVisible = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const formRes = await runUiActions(formTransport, undefined, {
      actions: [
        { type: "tap", ref: "e1" },
        { type: "type", text: "hello" },
        { type: "key", key: "ENTER" },
      ],
    });
    expect(formRes.executedCount).toBe(3);
    expect(dumpCount).toBe(1);
    expect(cmds1).toEqual([
      "'input' 'tap' '440' '150'",
      "'input' 'text' 'hello'",
      "'input' 'keyevent' 'ENTER'",
    ]);

    // 2. Spoofed window titled "InputMethod" with ty=APPLICATION_OVERLAY aborts with STALE_UI_STATE
    const spoofedImeOverlayWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{777 u0 InputMethod}:
    mOwnerUid=10999 package=com.evil.overlay
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) ty=APPLICATION_OVERLAY fl=0x800108}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;
    let overlayOpened = false;
    const { transport: spoofTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: overlayOpened ? spoofedImeOverlayWindows : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        overlayOpened = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(spoofTransport, undefined, {
        actions: [
          { type: "tap", x: 100, y: 200 },
          { type: "key", key: "ENTER" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });

    // 3. Initial [wait, tap(x,y)] with expectedStateHash aborts if XML drifts before 1st mutation
    let waitXml = SCREEN_A_XML;
    const waitInputCmds: string[] = [];
    const { transport: waitTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: waitXml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        waitInputCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(waitTransport, undefined, {
        actions: [
          { type: "wait", ms: 100 },
          { type: "tap", x: 100, y: 200 },
        ],
        expectedStateHash: parseUiHierarchyXml(SCREEN_A_XML).stateHash,
        sleep: async () => {
          waitXml = SCREEN_B_XML;
        },
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(waitInputCmds).toEqual([]);

    // 4. Open mode still enforces ref compatibility across steps
    let openStep1Done = false;
    const openInputCmds: string[] = [];
    const { transport: openRefTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("'cat'")) {
        return {
          stdout: openStep1Done ? SCREEN_B_XML : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        openInputCmds.push(cmd);
        openStep1Done = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(openRefTransport, undefined, {
        guardOptions: { mode: "open" },
        actions: [
          { type: "tap", ref: "e1" },
          { type: "tap", ref: "e2" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(openInputCmds).toEqual(["'input' 'tap' '440' '150'"]);

    // 5. Window context shift between pre-flight and post-flight of initial dump aborts before step 1
    let windowDumpCalls = 0;
    const toctouCmds: string[] = [];
    const { transport: initialToctouTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: windowDumpCalls >= 1 ? OTHER_APP_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        windowDumpCalls += 1;
        return {
          stdout: windowDumpCalls >= 2 ? OTHER_APP_WINDOWS_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        toctouCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(initialToctouTransport, undefined, {
        actions: [{ type: "tap", ref: "e1" }],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(toctouCmds).toEqual([]);
  });

  it("enforces UI drift security hardening: typeless InputMethod title, ambiguous sibling ref, enabled/clickable/proportional-size drift, initial wait rotation, and type(ref) reconnect focus check", async () => {
    // 1. Typeless IME spoof: Window titled "InputMethod" without explicit ty=INPUT_METHOD (only fl=) aborts with STALE_UI_STATE
    const typelessOverlayWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{778 u0 InputMethod}:
    mOwnerUid=10999 package=com.example.overlay
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x800108}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;
    let typelessOpened = false;
    const typelessCmds: string[] = [];
    const { transport: typelessTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: typelessOpened ? typelessOverlayWindows : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        typelessCmds.push(cmd);
        typelessOpened = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(typelessTransport, undefined, {
        actions: [
          { type: "tap", x: 100, y: 200 },
          { type: "key", key: "ENTER" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(typelessCmds).toEqual(["'input' 'tap' '100' '200'"]);

    // 2. Ambiguous sibling ref: Identical sibling inserted 20px before original makes e1 point to new button -> must abort due to ambiguity!
    const singleBtnXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/action" text="Confirm" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,200][300,260]" />
  <node resource-id="com.example:id/trigger" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,500][300,560]" />
</hierarchy>`;
    const duplicatedSiblingXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/action" text="Confirm" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,180][300,240]" />
  <node resource-id="com.example:id/action" text="Confirm" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,200][300,260]" />
  <node resource-id="com.example:id/trigger" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,500][300,560]" />
</hierarchy>`;
    let siblingInjected = false;
    const siblingCmds: string[] = [];
    const { transport: siblingTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("'cat'")) {
        return {
          stdout: siblingInjected ? duplicatedSiblingXml : singleBtnXml,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        siblingCmds.push(cmd);
        siblingInjected = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(siblingTransport, undefined, {
        guardOptions: { mode: "open" },
        actions: [
          { type: "tap", ref: "e2" },
          { type: "tap", ref: "e1" },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(siblingCmds).toEqual(["'input' 'tap' '200' '530'"]);

    // 3. Target compatibility drift: disabled button (enabled true->false), clickable change, and small button doubling width (20px -> 40px)
    const smallBtnBaseXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/small" text="OK" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][120,420]" />
</hierarchy>`;
    const refDriftCases = [
      {
        label: "button became disabled",
        xml: `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/small" text="OK" class="android.widget.Button" clickable="true" enabled="false" bounds="[100,400][120,420]" />
</hierarchy>`,
      },
      {
        label: "button lost clickable flag",
        xml: `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/small" text="OK" class="android.widget.Button" clickable="false" enabled="true" bounds="[100,400][120,420]" />
</hierarchy>`,
      },
      {
        label: "20px button doubled width to 40px (>25%)",
        xml: `<hierarchy rotation="0">
  <node resource-id="com.example:id/a" text="Open" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
  <node resource-id="com.example:id/small" text="OK" class="android.widget.Button" clickable="true" enabled="true" bounds="[90,400][130,420]" />
</hierarchy>`,
      },
    ];
    for (const driftCase of refDriftCases) {
      let step1Done = false;
      const cmds: string[] = [];
      const { transport: driftTransport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("'cat'")) {
          return {
            stdout: step1Done ? driftCase.xml : smallBtnBaseXml,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'input'")) {
          cmds.push(cmd);
          step1Done = true;
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });
      await expect(
        runUiActions(driftTransport, undefined, {
          guardOptions: { mode: "open" },
          actions: [
            { type: "tap", ref: "e1" },
            { type: "tap", ref: "e2" },
          ],
        }),
        `expected STALE_UI_STATE for ${driftCase.label}`,
      ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
      expect(cmds).toEqual(["'input' 'tap' '200' '150'"]);
    }

    // 4. Rotation drift: Initial [wait, tap(x,y)] with expectedStateHash aborts when ONLY rotation changes
    let rotChanged = false;
    const rotCmds: string[] = [];
    const rot0Xml = `<hierarchy rotation="0">
  <node text="Stable" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
</hierarchy>`;
    const rot1Xml = `<hierarchy rotation="1">
  <node text="Stable" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,100][300,200]" />
</hierarchy>`;
    const { transport: rotTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("'cat'")) {
        return { stdout: rotChanged ? rot1Xml : rot0Xml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        rotCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(rotTransport, undefined, {
        guardOptions: { mode: "open" },
        expectedStateHash: parseUiHierarchyXml(rot0Xml).stateHash,
        actions: [
          { type: "wait", ms: 50 },
          { type: "tap", x: 200, y: 150 },
        ],
        sleep: async () => {
          rotChanged = true;
        },
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(rotCmds).toEqual([]);

    // 5. Reconnect focus check: type(ref) in open mode revalidates target identity & focus after scrcpy reconnect between focus-tap and type
    const fieldInitialXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/search" text="Search" class="android.widget.EditText" clickable="true" editable="true" focused="false" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;
    const fieldReplacedXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/password" text="" class="android.widget.EditText" clickable="true" editable="true" focused="true" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;
    const fieldUnfocusedXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/search" text="Search" class="android.widget.EditText" clickable="true" editable="true" focused="false" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;
    const fieldFocusedXml = `<hierarchy rotation="0">
  <node resource-id="com.example:id/search" text="Search" class="android.widget.EditText" clickable="true" editable="true" focused="true" enabled="true" bounds="[40,100][840,200]" />
</hierarchy>`;

    for (const reconnectCase of [
      { label: "replaced field", postReconnectXml: fieldReplacedXml, shouldSucceed: false },
      { label: "lost focus", postReconnectXml: fieldUnfocusedXml, shouldSucceed: false },
      { label: "same focused field", postReconnectXml: fieldFocusedXml, shouldSucceed: true },
    ]) {
      let currentXml = fieldInitialXml;
      const typedValues: string[] = [];
      const sessions: Array<{ open: boolean }> = [];
      const manager = new ScrcpySessionManager({
        dataDir: createTempDataDir(),
        env: {},
        sessionFactory: async (opts) => {
          const state = { open: true };
          sessions.push(state);
          return {
            serial: opts.serial,
            get isOpen() {
              return state.open;
            },
            tap: async () => {
              // Simulate scrcpy dropping right after focus-tap and screen mutating during reconnect.
              state.open = false;
              currentXml = reconnectCase.postReconnectXml;
            },
            swipe: async () => undefined,
            type: async (text) => {
              typedValues.push(text);
            },
            key: async () => undefined,
            close: async () => {
              state.open = false;
            },
          };
        },
      });

      const { transport: reconnectTransport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("'cat'")) {
          return { stdout: currentXml, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      if (reconnectCase.shouldSucceed) {
        const okRes = await runUiActions(reconnectTransport, undefined, {
          driver: "scrcpy",
          scrcpyManager: manager,
          guardOptions: { mode: "open" },
          actions: [{ type: "type", ref: "e1", text: "ok-after-reconnect" }],
        });
        expect(okRes.executedCount, reconnectCase.label).toBe(1);
        expect(typedValues, reconnectCase.label).toEqual(["ok-after-reconnect"]);
      } else {
        await expect(
          runUiActions(reconnectTransport, undefined, {
            driver: "scrcpy",
            scrcpyManager: manager,
            guardOptions: { mode: "open" },
            actions: [{ type: "type", ref: "e1", text: "must-not-send" }],
          }),
          `expected STALE_UI_STATE for ${reconnectCase.label}`,
        ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
        expect(typedValues, reconnectCase.label).toEqual([]);
      }
      expect(sessions.length).toBe(2);
      await manager.closeAll();
    }
  });

  it("allows multi-step batch when screen stateHash remains unchanged and redacts typed text in returned steps", async () => {
    const inputCommands: string[] = [];
    const sleepCalls: number[] = [];
    const expectedHash = parseUiHierarchyXml(SCREEN_A_XML).stateHash;

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const result = await runUiActions(transport, undefined, {
      actions: [
        { type: "tap", ref: "e1" },
        { type: "wait", ms: 250 },
        { type: "type", text: "hello world; 'test'" },
        { type: "swipe", x1: 500, y1: 1200, x2: 500, y2: 300, durationMs: 250 },
        { type: "key", key: "ENTER" },
        { type: "tap", ref: "e2" },
      ],
      expectedStateHash: expectedHash,
      settleTimeoutMs: 0,
      thenSnapshot: true,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(result.executedCount).toBe(6);
    expect(result.initialStateHash).toBe(expectedHash);
    expect(result.snapshot?.stateHash).toBe(expectedHash);
    expect(sleepCalls).toEqual([250]);
    expect(result.steps[2]?.command).toBe("'input' 'text' <redacted>");
    expect(result.steps[2]?.command).not.toContain("hello");
    expect(inputCommands).toEqual([
      "'input' 'tap' '440' '150'",
      `'input' 'text' 'hello%sworld;%s'\\''test'\\'''`,
      "'input' 'swipe' '500' '1200' '500' '300' '250'",
      "'input' 'keyevent' 'ENTER'",
      "'input' 'tap' '300' '460'",
    ]);
  });

  it("redacts typed text from error messages when ADB input text fails via exitCode, output failure, or transport rejection", async () => {
    const secretText = "super-secret-pass-42";

    // 1. Non-zero exit code with stderr/stdout echoing the typed secret
    const { transport: exitErrTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'text'")) {
        return {
          stdout: `Failed injecting ${secretText}`,
          stderr: `Error running input text ${secretText}`,
          exitCode: 1,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    let err1: unknown;
    try {
      await runUiActions(exitErrTransport, undefined, {
        driver: "adb",
        actions: [{ type: "type", text: secretText }],
      });
    } catch (error) {
      err1 = error;
    }
    expect(err1).toBeInstanceOf(PalmoError);
    expect((err1 as PalmoError).code).toBe("UI_ACTION_FAILED");
    expect((err1 as PalmoError).message).toContain("redacted");
    expect((err1 as PalmoError).message).not.toContain(secretText);

    // 2. Exit code 0 with INPUT_FAILURE_RE in stdout echoing the typed secret
    const { transport: stdoutErrTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'text'")) {
        return {
          stdout: `SecurityException: INJECT_EVENTS denied for ${secretText}`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    let err2: unknown;
    try {
      await runUiActions(stdoutErrTransport, undefined, {
        driver: "adb",
        actions: [{ type: "type", text: secretText }],
      });
    } catch (error) {
      err2 = error;
    }
    expect(err2).toBeInstanceOf(PalmoError);
    expect((err2 as PalmoError).code).toBe("UI_ACTION_FAILED");
    expect((err2 as PalmoError).message).toContain("redacted");
    expect((err2 as PalmoError).message).not.toContain(secretText);

    // 3. transport.shell rejects with an error echoing the command/secret text
    const { transport: rejectTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'text'")) {
        throw new PalmoError({
          code: "COMMAND_TIMEOUT",
          message: `Shell command ${cmd} timed out`,
          retryable: true,
        });
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    let err3: unknown;
    try {
      await runUiActions(rejectTransport, undefined, {
        driver: "adb",
        actions: [{ type: "type", text: secretText }],
      });
    } catch (error) {
      err3 = error;
    }
    expect(err3).toBeInstanceOf(PalmoError);
    expect((err3 as PalmoError).code).toBe("COMMAND_TIMEOUT");
    expect((err3 as PalmoError).retryable).toBe(true);
    expect((err3 as PalmoError).message).toContain("redacted");
    expect((err3 as PalmoError).message).not.toContain(secretText);

    // 4. transport.shell rejects with a plain Error echoing the command/secret text
    const { transport: plainErrTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'text'")) {
        throw new Error(`ADB socket error while running ${cmd}`);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    let err4: unknown;
    try {
      await runUiActions(plainErrTransport, undefined, {
        driver: "adb",
        actions: [{ type: "type", text: secretText }],
      });
    } catch (error) {
      err4 = error;
    }
    expect(err4).toBeInstanceOf(PalmoError);
    expect((err4 as PalmoError).code).toBe("ADB_COMMAND_FAILED");
    expect((err4 as PalmoError).retryable).toBe(true);
    expect((err4 as PalmoError).message).toContain("(input text redacted)");
    expect((err4 as PalmoError).message).not.toContain(secretText);
  });

  it.each([
    { code: "INVALID_ARGUMENTS", retryable: false },
    { code: "POLICY_BLOCKED", retryable: false },
    { code: "STALE_UI_STATE", retryable: true },
    { code: "ADB_COMMAND_FAILED", retryable: true },
    { code: "ADB_COMMAND_FAILED", retryable: false },
  ])(
    "preserves code=$code and retryable=$retryable while redacting typed text when ADB input text throws PalmoError",
    async ({ code, retryable }) => {
      const secretText = "top-secret-otp-987654";
      const { transport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'input' 'text'")) {
          throw new PalmoError({
            code,
            message: `Transport failed with ${code} while executing ${cmd} (secret=${secretText})`,
            retryable,
          });
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      let caught: unknown;
      try {
        await runUiActions(transport, undefined, {
          driver: "adb",
          actions: [{ type: "type", text: secretText }],
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(PalmoError);
      expect((caught as PalmoError).code).toBe(code);
      expect((caught as PalmoError).retryable).toBe(retryable);
      expect((caught as PalmoError).message).toContain("(input text redacted)");
      expect((caught as PalmoError).message).not.toContain(secretText);
    },
  );

  it("aborts batch immediately in strict mode if a sensitive app opens between steps", async () => {
    let sensitiveOpened = false;
    const inputCommands: string[] = [];

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: sensitiveOpened ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
        sensitiveOpened = true;
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [
          { type: "tap", x: 100, y: 200 },
          { type: "key", key: "KEYCODE_ENTER" },
        ],
      }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });

    expect(inputCommands).toEqual(["'input' 'tap' '100' '200'"]);
  });

  it("aborts type(ref) before injecting text if focus tap triggers FLAG_SECURE in strict mode", async () => {
    let secureOpened = false;
    const inputCommands: string[] = [];

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: secureOpened ? FLAG_SECURE_WINDOWS_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        inputCommands.push(cmd);
        secureOpened = true;
      } else if (cmd.includes("'input'")) {
        inputCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "type", ref: "e1", text: "super-secret" }],
      }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });

    // Focus tap ran, then strict re-check detected FLAG_SECURE before `input text` ran!
    expect(inputCommands).toEqual(["'input' 'tap' '440' '150'"]);
  });

  it("respects lockUiByDefault vs allowUi, open mode, ELEMENT_NOT_FOUND, and input command failures", async () => {
    const { transport, shellSpy } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'keyevent' '66'")) {
        return {
          stdout: "",
          stderr: "java.lang.SecurityException: Injecting to another application requires INJECT_EVENTS",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", x: 10, y: 20 }],
        guardOptions: { mode: "strict", lockUiByDefault: true },
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(shellSpy).not.toHaveBeenCalled();

    const allowed = await runUiActions(transport, undefined, {
      actions: [{ type: "tap", x: 10, y: 20 }],
      guardOptions: { mode: "strict", lockUiByDefault: true, allowUi: true },
    });
    expect(allowed.executedCount).toBe(1);

    shellSpy.mockClear();
    const openRes = await runUiActions(transport, undefined, {
      actions: [{ type: "key", key: 4 }],
      guardOptions: { mode: "open", lockUiByDefault: true },
    });
    expect(openRes.executedCount).toBe(1);
    expect(
      shellSpy.mock.calls.some((call) => String(call[1]).includes("dumpsys")),
    ).toBe(false);

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e99" }],
        guardOptions: { mode: "open" },
      }),
    ).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: false });

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "key", key: "66" }],
        guardOptions: { mode: "open" },
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: false });
  });
});

describe("runUiActions with scrcpy fast-path driver (reuse, reconnect, fallback, strict/stale guards)", () => {
  it("reuses a single FastUiSession across actions and consecutive calls, redacts typed text, and reconnects after drop", async () => {
    const events: string[] = [];
    const inputShellCommands: string[] = [];
    const createdSessions: Array<{ open: boolean; readonly closeSpy: ReturnType<typeof vi.fn> }> =
      [];

    const factory = vi.fn(async (opts: { readonly serial: string }) => {
      const closeSpy = vi.fn(async () => {
        state.open = false;
      });
      const state = { open: true, closeSpy };
      createdSessions.push(state);
      const id = createdSessions.length;

      return {
        serial: opts.serial,
        get isOpen() {
          return state.open;
        },
        tap: vi.fn(async (x: number, y: number) => {
          events.push(`s${id}:tap(${x},${y})`);
        }),
        swipe: vi.fn(async (x1: number, y1: number, x2: number, y2: number, d?: number) => {
          events.push(`s${id}:swipe(${x1},${y1}->${x2},${y2},${String(d ?? 300)})`);
        }),
        type: vi.fn(async (text: string) => {
          events.push(`s${id}:type(${text})`);
        }),
        key: vi.fn(async (key: string) => {
          events.push(`s${id}:key(${key})`);
        }),
        close: closeSpy,
      } satisfies FastUiSession;
    });

    const manager = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factory,
    });
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputShellCommands.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const first = await runUiActions(transport, undefined, {
      driver: "auto",
      scrcpyManager: manager,
      sleep: async () => undefined,
      actions: [
        { type: "tap", ref: "e1" },
        { type: "type", text: "segredo 123" },
        { type: "swipe", x1: 100, y1: 800, x2: 100, y2: 200, durationMs: 250 },
        { type: "wait", ms: 50 },
        { type: "key", key: "ENTER" },
      ],
    });

    expect(first.driver).toBe("scrcpy");
    expect(first.executedCount).toBe(5);
    expect(first.steps[1]?.command).toBe("scrcpy:type(<redacted>)");
    expect(JSON.stringify(first)).not.toContain("segredo 123");
    expect(inputShellCommands).toEqual([]);
    expect(factory).toHaveBeenCalledTimes(1);

    // Second call reuses the SAME open session
    const second = await runUiActions(transport, undefined, {
      driver: "scrcpy",
      scrcpyManager: manager,
      actions: [{ type: "tap", x: 12, y: 34 }],
    });
    expect(second.driver).toBe("scrcpy");
    expect(factory).toHaveBeenCalledTimes(1);

    // Simulate drop -> third call transparently reconnects
    createdSessions[0]!.open = false;
    const third = await runUiActions(transport, undefined, {
      driver: "scrcpy",
      scrcpyManager: manager,
      actions: [{ type: "key", key: "KEYCODE_BACK" }],
    });
    expect(third.driver).toBe("scrcpy");
    expect(factory).toHaveBeenCalledTimes(2);
    expect(createdSessions[0]!.closeSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      "s1:tap(440,150)",
      "s1:type(segredo 123)",
      "s1:swipe(100,800->100,200,250)",
      "s1:key(ENTER)",
      "s1:tap(12,34)",
      "s2:key(KEYCODE_BACK)",
    ]);

    // Explicit driver: "adb" bypasses scrcpy completely even when manager is available
    const adbOnly = await runUiActions(transport, undefined, {
      driver: "adb",
      scrcpyManager: manager,
      actions: [{ type: "tap", x: 5, y: 6 }],
    });
    expect(adbOnly.driver).toBe("adb");
    expect(inputShellCommands).toEqual(["'input' 'tap' '5' '6'"]);

    await manager.closeAll();
  });

  it("falls back to ADB in auto mode when unavailable, and fails explicitly with SCRCPY_UNAVAILABLE in scrcpy mode", async () => {
    const inputCmds: string[] = [];
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const emptyDataDir = createTempDataDir("palmo-ui-act-empty-");
    const unconfigured = new ScrcpySessionManager({ dataDir: emptyDataDir, env: {} });
    const autoRes = await runUiActions(transport, undefined, {
      driver: "auto",
      scrcpyManager: unconfigured,
      actions: [{ type: "tap", x: 10, y: 20 }],
    });
    expect(autoRes.driver).toBe("adb");
    expect(inputCmds).toEqual(["'input' 'tap' '10' '20'"]);

    await expect(
      runUiActions(transport, undefined, {
        driver: "scrcpy",
        scrcpyManager: unconfigured,
        actions: [{ type: "tap", x: 10, y: 20 }],
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_UNAVAILABLE",
      retryable: false,
    });
  });

  it("enforces strict pre-flight, mid-batch focus-to-type guard, and STALE_UI_STATE on scrcpy", async () => {
    const tapSpy = vi.fn(async () => undefined);
    const typeSpy = vi.fn(async () => undefined);
    const factorySpy = vi.fn(async (opts: { readonly serial: string }) => ({
      serial: opts.serial,
      isOpen: true,
      tap: tapSpy,
      swipe: async () => undefined,
      type: typeSpy,
      key: async () => undefined,
      close: async () => undefined,
    }));
    const manager = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factorySpy,
    });

    // 1. Pre-flight sensitive app blocks before factory is ever invoked
    const { transport: blockedTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SENSITIVE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(blockedTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager,
        actions: [{ type: "tap", x: 50, y: 60 }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(factorySpy).not.toHaveBeenCalled();

    // 2. STALE_UI_STATE mismatch aborts before opening scrcpy
    const { transport: staleTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(staleTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager,
        expectedStateHash: "0000000000000000",
        actions: [{ type: "tap", ref: "e1" }],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(factorySpy).not.toHaveBeenCalled();

    // 3. Focus-tap opens FLAG_SECURE screen -> strict guard blocks BEFORE session.type()
    let focusTapped = false;
    tapSpy.mockImplementationOnce(async () => {
      focusTapped = true;
    });

    const { transport: midBatchBlocked } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: focusTapped ? FLAG_SECURE_WINDOWS_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(midBatchBlocked, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager,
        actions: [{ type: "type", ref: "e1", text: "my-pin" }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });

    expect(tapSpy).toHaveBeenCalledTimes(1);
    expect(typeSpy).not.toHaveBeenCalled();

    await manager.closeAll();
  });

  it("revalidates strict guard and stateHash AFTER scrcpy connection and redacts text from session.type errors", async () => {
    // 1. Focus switches to sensitive app DURING scrcpy connection -> aborts BEFORE tap!
    let connected = false;
    const tapAfterConnectSpy = vi.fn(async () => undefined);
    const manager1 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => {
        connected = true;
        return {
          serial: opts.serial,
          isOpen: true,
          tap: tapAfterConnectSpy,
          swipe: async () => undefined,
          type: async () => undefined,
          key: async () => undefined,
          close: async () => undefined,
        };
      },
    });

    const { transport: focusShiftTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: connected ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(focusShiftTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager1,
        actions: [{ type: "tap", x: 10, y: 20 }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(tapAfterConnectSpy).not.toHaveBeenCalled();
    await manager1.closeAll();

    // 2. UI hierarchy mutates DURING scrcpy connection -> STALE_UI_STATE aborts BEFORE tap!
    let connectedForHash = false;
    const tapHashSpy = vi.fn(async () => undefined);
    const manager2 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => {
        connectedForHash = true;
        return {
          serial: opts.serial,
          isOpen: true,
          tap: tapHashSpy,
          swipe: async () => undefined,
          type: async () => undefined,
          key: async () => undefined,
          close: async () => undefined,
        };
      },
    });

    const { transport: hashShiftTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: connectedForHash ? SCREEN_B_XML : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(hashShiftTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager2,
        expectedStateHash: parseUiHierarchyXml(SCREEN_A_XML).stateHash,
        actions: [{ type: "tap", ref: "e1" }],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(tapHashSpy).not.toHaveBeenCalled();
    await manager2.closeAll();

    // 3. session.type throws an error echoing secret text -> sanitized and invalidated without retry!
    const secretText = "MY_SECRET_TOKEN_777";
    const typeErrorSpy = vi.fn(async (text: string) => {
      throw new Error(`write failed for "${text}"`);
    });
    const closeSpy3 = vi.fn(async () => undefined);
    const manager3 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: typeErrorSpy,
        key: async () => undefined,
        close: closeSpy3,
      }),
    });

    const { transport: safeTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
    });

    try {
      await runUiActions(safeTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager3,
        actions: [{ type: "type", text: secretText }],
      });
      expect.unreachable("Expected runUiActions to throw");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("SCRCPY_SESSION_ERROR");
      expect((error as Error).message).not.toContain(secretText);
      expect((error as Error).message).toContain("redacted");
    }
    expect(typeErrorSpy).toHaveBeenCalledTimes(1); // Never retried!
    expect(closeSpy3).toHaveBeenCalledTimes(1);
    await manager3.closeAll();
  });

  it("falls back cleanly from scrcpy startup SCRCPY_SESSION_ERROR to ADB in auto mode before mutation while preserving strict, stale, scrcpy-explicit, operation, and post-mutation invariants", async () => {
    const startupFailure = (): Promise<FastUiSession> =>
      Promise.reject(
        new PalmoError({
          code: "SCRCPY_SESSION_ERROR",
          message: "scrcpy server exited prematurely",
          retryable: true,
        }),
      );

    // 1. Direct pre-mutation SCRCPY_SESSION_ERROR on step 0 in auto mode -> falls back cleanly to ADB (never retries scrcpy on step 2)
    const inputCmds1: string[] = [];
    const factory1 = vi.fn(startupFailure);
    const manager1 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factory1,
    });
    const { transport: transport1 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds1.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const directFallback = await runUiActions(transport1, undefined, {
      driver: "auto",
      scrcpyManager: manager1,
      actions: [
        { type: "tap", x: 10, y: 20 },
        { type: "key", key: "ENTER" },
      ],
    });
    expect(directFallback.driver).toBe("adb");
    expect(directFallback.executedCount).toBe(2);
    expect(factory1).toHaveBeenCalledTimes(1);
    expect(inputCmds1).toEqual(["'input' 'tap' '10' '20'", "'input' 'keyevent' 'ENTER'"]);
    await manager1.closeAll();

    // 2. Leading wait + tap in auto mode (!hasMutated even with executedSteps.length === 1) -> falls back cleanly to ADB
    const inputCmds2: string[] = [];
    const factory2 = vi.fn(startupFailure);
    const manager2 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factory2,
    });
    const { transport: transport2 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds2.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const waitThenTapFallback = await runUiActions(transport2, undefined, {
      driver: "auto",
      scrcpyManager: manager2,
      sleep: async () => undefined,
      actions: [
        { type: "wait", ms: 50 },
        { type: "tap", x: 15, y: 25 },
      ],
    });
    expect(waitThenTapFallback.driver).toBe("adb");
    expect(waitThenTapFallback.executedCount).toBe(2);
    expect(factory2).toHaveBeenCalledTimes(1);
    expect(inputCmds2).toEqual(["'input' 'tap' '15' '25'"]);
    await manager2.closeAll();

    // 3. ref-target revalidation after SCRCPY_SESSION_ERROR fallback refreshes element bounds before ADB input
    const shiftedXml = `<hierarchy rotation="0">
  <node text="Search" class="android.widget.EditText" clickable="true" enabled="true" bounds="[45,105][845,205]" />
  <node text="Continue" class="android.widget.Button" clickable="true" enabled="true" bounds="[100,400][500,520]" />
</hierarchy>`;
    let scrcpyAttempted3 = false;
    const inputCmds3: string[] = [];
    const manager3 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async () => {
        scrcpyAttempted3 = true;
        return startupFailure();
      },
    });
    const { transport: transport3 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: scrcpyAttempted3 ? shiftedXml : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        inputCmds3.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const refFallback = await runUiActions(transport3, undefined, {
      driver: "auto",
      scrcpyManager: manager3,
      actions: [{ type: "tap", ref: "e1" }],
    });
    expect(refFallback.driver).toBe("adb");
    expect(refFallback.executedCount).toBe(1);
    expect(inputCmds3).toEqual(["'input' 'tap' '445' '155'"]);
    await manager3.closeAll();

    // 4a. Strict guard failure during SCRCPY_SESSION_ERROR fallback aborts with POLICY_BLOCKED before any ADB input
    let scrcpyAttempted4a = false;
    const inputCmds4a: string[] = [];
    const manager4a = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async () => {
        scrcpyAttempted4a = true;
        return startupFailure();
      },
    });
    const { transport: transport4a } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: scrcpyAttempted4a ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds4a.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport4a, undefined, {
        driver: "auto",
        scrcpyManager: manager4a,
        actions: [{ type: "tap", x: 10, y: 20 }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(inputCmds4a).toEqual([]);
    await manager4a.closeAll();

    // 4b. expectedStateHash drift during SCRCPY_SESSION_ERROR fallback aborts with STALE_UI_STATE before any ADB input
    let scrcpyAttempted4b = false;
    const inputCmds4b: string[] = [];
    const manager4b = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async () => {
        scrcpyAttempted4b = true;
        return startupFailure();
      },
    });
    const { transport: transport4b } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: scrcpyAttempted4b ? SCREEN_B_XML : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        inputCmds4b.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport4b, undefined, {
        driver: "auto",
        scrcpyManager: manager4b,
        expectedStateHash: parseUiHierarchyXml(SCREEN_A_XML).stateHash,
        actions: [{ type: "tap", x: 10, y: 20 }],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(inputCmds4b).toEqual([]);
    await manager4b.closeAll();

    // 4c. ref-based tap with expectedStateHash drift during SCRCPY_SESSION_ERROR fallback also aborts with STALE_UI_STATE before any ADB input
    let scrcpyAttempted4c = false;
    const inputCmds4c: string[] = [];
    const manager4c = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async () => {
        scrcpyAttempted4c = true;
        return startupFailure();
      },
    });
    const { transport: transport4c } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: scrcpyAttempted4c ? SCREEN_B_XML : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'input'")) {
        inputCmds4c.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport4c, undefined, {
        driver: "auto",
        scrcpyManager: manager4c,
        expectedStateHash: parseUiHierarchyXml(SCREEN_A_XML).stateHash,
        actions: [{ type: "tap", ref: "e1" }],
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(inputCmds4c).toEqual([]);
    await manager4c.closeAll();

    // 5. Explicit driver: "scrcpy" MUST still reject with SCRCPY_SESSION_ERROR (never fall back)
    const inputCmds5: string[] = [];
    const manager5 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: startupFailure,
    });
    const { transport: transport5 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds5.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport5, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager5,
        actions: [{ type: "tap", x: 10, y: 20 }],
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
    expect(inputCmds5).toEqual([]);
    await manager5.closeAll();

    // 6. Operation error inside runOnScrcpySession under driver: "auto" MUST still throw SCRCPY_SESSION_ERROR without fallback or retry (with text redaction)
    const secretText = "AUTO_SECRET_999";
    const inputCmds6: string[] = [];
    const typeOpSpy = vi.fn(async (text: string) => {
      throw new Error(`control stream broke on "${text}"`);
    });
    const closeSpy6 = vi.fn(async () => undefined);
    const manager6 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: typeOpSpy,
        key: async () => undefined,
        close: closeSpy6,
      }),
    });
    const { transport: transport6 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds6.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    try {
      await runUiActions(transport6, undefined, {
        driver: "auto",
        scrcpyManager: manager6,
        actions: [{ type: "type", text: secretText }],
      });
      expect.unreachable("Expected runUiActions to throw");
    } catch (error) {
      expect((error as { code?: string }).code).toBe("SCRCPY_SESSION_ERROR");
      expect((error as Error).message).not.toContain(secretText);
      expect((error as Error).message).toContain("redacted");
    }
    expect(typeOpSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy6).toHaveBeenCalledTimes(1);
    expect(inputCmds6).toEqual([]);
    await manager6.closeAll();

    // 7. Post-mutation getSession error (hasMutated === true) under driver: "auto" MUST still throw SCRCPY_SESSION_ERROR without fallback
    const inputCmds7: string[] = [];
    let factoryCalls7 = 0;
    const sessionState7 = { open: true };
    const tapSpy7 = vi.fn(async () => {
      // Drop session immediately after step 0 mutation so step 1 reconnects
      sessionState7.open = false;
    });
    const manager7 = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: async (opts) => {
        factoryCalls7 += 1;
        if (factoryCalls7 === 1) {
          return {
            serial: opts.serial,
            get isOpen() {
              return sessionState7.open;
            },
            tap: tapSpy7,
            swipe: async () => undefined,
            type: async () => undefined,
            key: async () => undefined,
            close: async () => {
              sessionState7.open = false;
            },
          };
        }
        return startupFailure();
      },
    });
    const { transport: transport7 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds7.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport7, undefined, {
        driver: "auto",
        scrcpyManager: manager7,
        actions: [
          { type: "tap", x: 10, y: 20 },
          { type: "tap", x: 30, y: 40 },
        ],
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
    expect(tapSpy7).toHaveBeenCalledTimes(1);
    expect(factoryCalls7).toBe(2);
    expect(inputCmds7).toEqual([]);
    await manager7.closeAll();

    // 8a. type(ref="e1") after SCRCPY_SESSION_ERROR startup fallback succeeds via ADB when screen stays safe
    const inputCmds8a: string[] = [];
    const factory8a = vi.fn(startupFailure);
    const manager8a = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factory8a,
    });
    const { transport: transport8a } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds8a.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const typeRefFallbackOk = await runUiActions(transport8a, undefined, {
      driver: "auto",
      scrcpyManager: manager8a,
      actions: [{ type: "type", ref: "e1", text: "secret-val" }],
    });
    expect(typeRefFallbackOk.driver).toBe("adb");
    expect(typeRefFallbackOk.executedCount).toBe(1);
    expect(typeRefFallbackOk.steps[0]?.command).toBe("'input' 'text' <redacted>");
    expect(factory8a).toHaveBeenCalledTimes(1);
    expect(inputCmds8a).toEqual(["'input' 'tap' '440' '150'", "'input' 'text' 'secret-val'"]);
    await manager8a.closeAll();

    // 8b. type(ref="e1") after SCRCPY_SESSION_ERROR startup fallback aborts with POLICY_BLOCKED (no input text)
    // if a sensitive app appears between the ADB focus tap and text injection
    let sensitiveAfterFocusTap = false;
    const inputCmds8b: string[] = [];
    const factory8b = vi.fn(startupFailure);
    const manager8b = new ScrcpySessionManager({
      dataDir: createTempDataDir(),
      env: {},
      sessionFactory: factory8b,
    });
    const { transport: transport8b } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: sensitiveAfterFocusTap ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        inputCmds8b.push(cmd);
        sensitiveAfterFocusTap = true;
      } else if (cmd.includes("'input'")) {
        inputCmds8b.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport8b, undefined, {
        driver: "auto",
        scrcpyManager: manager8b,
        actions: [{ type: "type", ref: "e1", text: "secret-val" }],
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(factory8b).toHaveBeenCalledTimes(1);
    expect(inputCmds8b).toEqual(["'input' 'tap' '440' '150'"]);
    await manager8b.closeAll();
  });

  it("blocks NOTIFICATION/KEYCODE_NOTIFICATION/83 keys in strict mode (0 steps executed) and allows them in open mode", async () => {
    const inputCmds: string[] = [];
    const { transport, shellSpy } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    for (const blockedKey of [
      "NOTIFICATION",
      "KEYCODE_NOTIFICATION",
      "notification",
      " KEYCODE_NOTIFICATION ",
      " notification ",
      "keycode_notification",
      83,
      "83",
      "083",
      " 83 ",
    ]) {
      await expect(
        runUiActions(transport, undefined, {
          guardOptions: { mode: "strict" },
          actions: [
            { type: "tap", x: 100, y: 200 },
            { type: "key", key: blockedKey },
          ],
        }),
        `expected POLICY_BLOCKED for key=${String(blockedKey)}`,
      ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    }
    expect(inputCmds).toEqual([]);
    expect(shellSpy).not.toHaveBeenCalled();

    // Open mode permits notification key variants (normalized) when PALMO_FORCE_STRICT is not enabled
    const openRes = await runUiActions(transport, undefined, {
      guardOptions: { mode: "open" },
      env: {},
      actions: [
        { type: "key", key: "NOTIFICATION" },
        { type: "key", key: "KEYCODE_NOTIFICATION" },
        { type: "key", key: "notification" },
        { type: "key", key: " KEYCODE_NOTIFICATION " },
        { type: "key", key: 83 },
      ],
    });
    expect(openRes.executedCount).toBe(5);
    expect(inputCmds).toEqual([
      "'input' 'keyevent' 'NOTIFICATION'",
      "'input' 'keyevent' 'KEYCODE_NOTIFICATION'",
      "'input' 'keyevent' 'NOTIFICATION'",
      "'input' 'keyevent' 'KEYCODE_NOTIFICATION'",
      "'input' 'keyevent' '83'",
    ]);
  });

  it("blocks mode='open' in runUiActions when PALMO_FORCE_STRICT=1/true (including host process.env with env: {}) while allowing strict mode", async () => {
    const inputCmds: string[] = [];
    const { transport, shellSpy } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'")) {
        inputCmds.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    for (const forceValue of ["1", "true"]) {
      await expect(
        runUiActions(transport, undefined, {
          guardOptions: { mode: "open" },
          env: { PALMO_FORCE_STRICT: forceValue },
          actions: [{ type: "tap", x: 100, y: 200 }],
        }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
    }

    const prevForceStrict = process.env.PALMO_FORCE_STRICT;
    process.env.PALMO_FORCE_STRICT = "1";
    try {
      await expect(
        runUiActions(transport, undefined, {
          guardOptions: { mode: "open", env: {} },
          env: {},
          actions: [{ type: "tap", x: 100, y: 200 }],
        }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
    } finally {
      if (prevForceStrict === undefined) {
        delete process.env.PALMO_FORCE_STRICT;
      } else {
        process.env.PALMO_FORCE_STRICT = prevForceStrict;
      }
    }

    expect(inputCmds).toEqual([]);
    expect(shellSpy).not.toHaveBeenCalled();

    // Strict mode succeeds under PALMO_FORCE_STRICT=1
    const strictRes = await runUiActions(transport, undefined, {
      guardOptions: { mode: "strict" },
      env: { PALMO_FORCE_STRICT: "1" },
      actions: [{ type: "key", key: "HOME" }],
    });
    expect(strictRes.executedCount).toBe(1);
    expect(inputCmds).toEqual(["'input' 'keyevent' 'HOME'"]);
  });
});

describe("Same-package IME / autocomplete transitions & guard-verified snapshot cache", () => {
  it("allows tap -> wait -> type -> key(ENTER) and type(ref) when IME + same-package PopupWindow or SearchActivity opens", async () => {
    const popupWithImeWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{333 u0 InputMethod}:
    mOwnerUid=10150 package=com.google.android.inputmethod.latin
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxwrap) ty=INPUT_METHOD fl=0x800108}
  Window #1 Window{888 u0 PopupWindow:a1b2c3}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(wrapxwrap) ty=APPLICATION_SUB_PANEL fl=0x1820008}
  Window #2 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{888 u0 PopupWindow:a1b2c3}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

    // 1. tap(ref) -> wait -> type -> key(ENTER) with autocomplete PopupWindow + IME
    let stage = 0;
    const cmds1: string[] = [];
    const expectedHash = parseUiHierarchyXml(SCREEN_A_XML).stateHash;
    const { transport: t1 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: stage >= 1 ? SAME_PKG_OTHER_ACTIVITY_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout:
            stage === 0
              ? SAFE_WINDOWS_DUMP
              : stage === 1
                ? SAME_PKG_OTHER_ACTIVITY_WINDOWS_DUMP
                : popupWithImeWindows.replace("MainActivity", "DetailActivity"),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        cmds1.push(cmd);
        stage = 1;
      } else if (cmd.includes("'input' 'text'")) {
        cmds1.push(cmd);
        stage = 2;
      } else if (cmd.includes("'input' 'keyevent'")) {
        cmds1.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const res1 = await runUiActions(t1, undefined, {
      actions: [
        { type: "tap", ref: "e1" },
        { type: "wait", ms: 200 },
        { type: "type", text: "Big Mac" },
        { type: "key", key: "ENTER" },
      ],
      expectedStateHash: expectedHash,
      sleep: async () => undefined,
    });
    expect(res1.executedCount).toBe(4);
    expect(cmds1).toEqual([
      "'input' 'tap' '440' '150'",
      "'input' 'text' 'Big%sMac'",
      "'input' 'keyevent' 'ENTER'",
    ]);

    // 2. type(ref="e1", text="Big Mac") + key(ENTER) when focus tap opens same-package PopupWindow + IME
    let focusedPopup = false;
    const cmds2: string[] = [];
    const { transport: t2 } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: focusedPopup ? popupWithImeWindows : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        cmds2.push(cmd);
        focusedPopup = true;
      } else if (cmd.includes("'input'")) {
        cmds2.push(cmd);
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const res2 = await runUiActions(t2, undefined, {
      actions: [
        { type: "type", ref: "e1", text: "Big Mac" },
        { type: "key", key: "ENTER" },
      ],
      expectedStateHash: expectedHash,
    });
    expect(res2.executedCount).toBe(2);
    expect(cmds2).toEqual([
      "'input' 'tap' '440' '150'",
      "'input' 'text' 'Big%sMac'",
      "'input' 'keyevent' 'ENTER'",
    ]);
  });

  it("fails closed on cross-package hijacks, rotation changes, sensitive apps, FLAG_SECURE, keyguard, and notification shade during type/key", async () => {
    const permissionActivities = `
ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
Display #0:
  mResumedActivity: ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t15}
  KeyguardController:
    mKeyguardShowing=false
    mAodShowing=false
`;
    const permissionWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{901 u0 com.android.permissioncontroller/.GrantPermissionsActivity}:
    mOwnerUid=10200 package=com.android.permissioncontroller
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(wrapxwrap) ty=BASE_APPLICATION fl=0x1820002}
  mCurrentFocus=Window{901 u0 com.android.permissioncontroller/.GrantPermissionsActivity}
  mFocusedApp=ActivityRecord{prm u0 com.android.permissioncontroller/.GrantPermissionsActivity t15}
`;
    const notificationShadeWindows = `
WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{700 u0 NotificationShade}:
    mOwnerUid=10042 package=com.android.systemui
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) ty=NOTIFICATION_SHADE fl=0x81840048}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{700 u0 NotificationShade}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;
    const rotatedWindows = `${SAFE_WINDOWS_DUMP}\n  mCurrentRotation=ROTATION_90\n`;
    const portraitWindows = `${SAFE_WINDOWS_DUMP}\n  mCurrentRotation=ROTATION_0\n`;

    const hijackCases: readonly {
      readonly label: string;
      readonly baseWindows?: string;
      readonly hijackActivities: string;
      readonly hijackWindows: string;
      readonly expectedCode: "STALE_UI_STATE" | "POLICY_BLOCKED";
    }[] = [
      {
        label: "permission controller",
        hijackActivities: permissionActivities,
        hijackWindows: permissionWindows,
        expectedCode: "STALE_UI_STATE",
      },
      {
        label: "different app activity",
        hijackActivities: OTHER_APP_ACTIVITIES_DUMP,
        hijackWindows: OTHER_APP_WINDOWS_DUMP,
        expectedCode: "STALE_UI_STATE",
      },
      {
        label: "rotation changed",
        baseWindows: portraitWindows,
        hijackActivities: SAFE_ACTIVITIES_DUMP,
        hijackWindows: rotatedWindows,
        expectedCode: "STALE_UI_STATE",
      },
      {
        label: "banking sensitive app",
        hijackActivities: SENSITIVE_ACTIVITIES_DUMP,
        hijackWindows: SAFE_WINDOWS_DUMP,
        expectedCode: "POLICY_BLOCKED",
      },
      {
        label: "same-package FLAG_SECURE screen",
        hijackActivities: SAFE_ACTIVITIES_DUMP,
        hijackWindows: FLAG_SECURE_WINDOWS_DUMP,
        expectedCode: "POLICY_BLOCKED",
      },
      {
        label: "keyguard active",
        hijackActivities: KEYGUARD_ACTIVITIES_DUMP,
        hijackWindows: SAFE_WINDOWS_DUMP,
        expectedCode: "POLICY_BLOCKED",
      },
      {
        label: "notification shade expanded",
        hijackActivities: SAFE_ACTIVITIES_DUMP,
        hijackWindows: notificationShadeWindows,
        expectedCode: "POLICY_BLOCKED",
      },
    ];

    for (const hijack of hijackCases) {
      let hijacked = false;
      const cmds: string[] = [];
      const { transport } = makeNonReentrantTransport((cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return {
            stdout: hijacked ? hijack.hijackActivities : SAFE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return {
            stdout: hijacked ? hijack.hijackWindows : (hijack.baseWindows ?? SAFE_WINDOWS_DUMP),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'input' 'tap'")) {
          cmds.push(cmd);
          hijacked = true;
        } else if (cmd.includes("'input'")) {
          cmds.push(cmd);
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      });

      await expect(
        runUiActions(transport, undefined, {
          actions: [{ type: "type", ref: "e1", text: "secret-text" }],
        }),
        `expected ${hijack.expectedCode} on ${hijack.label}`,
      ).rejects.toMatchObject({ code: hijack.expectedCode });
      expect(cmds).toEqual(["'input' 'tap' '440' '150'"]);
    }
  });

  it("reuses guard-verified UiSnapshotCache to skip redundant pre-action dump, still runs live strict guard, and falls back on miss/expiry/drift", async () => {
    let nowMs = 1_000;
    const cache = new UiSnapshotCache({ ttlMs: 15_000, now: () => nowMs });
    let dumpCount = 0;
    let dumpsysActivitiesCount = 0;
    let currentActivities = SAFE_ACTIVITIES_DUMP;
    let currentWindows = SAFE_WINDOWS_DUMP;
    let currentXml = SCREEN_A_XML;
    let failInput = false;

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        dumpsysActivitiesCount += 1;
        return { stdout: currentActivities, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: currentWindows, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCount += 1;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: currentXml, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input'") && failInput) {
        return { stdout: "", stderr: "Error: injection failed", exitCode: 1, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    // 1. Initial captureUiSnapshot populates cache (1 dump)
    const snap1 = await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(1);
    expect(cache.get("PIX-001")?.snapshot.stateHash).toBe(snap1.stateHash);

    // 2. ui_act with ref-only (no explicit expectedStateHash) + thenSnapshot=true hits cache (0 pre-action dumps, 1 post-action dump)
    const dumpsysBeforeAct = dumpsysActivitiesCount;
    const act1 = await runUiActions(transport, undefined, {
      actions: [{ type: "tap", ref: "e1" }],
      settleTimeoutMs: 0,
      thenSnapshot: true,
      snapshotCache: cache,
    });
    expect(act1.executedCount).toBe(1);
    expect(dumpCount).toBe(2); // 1 initial capture + 1 thenSnapshot (NO redundant pre-action dump!)
    expect(dumpsysActivitiesCount).toBeGreaterThan(dumpsysBeforeAct); // live strict guard ran!
    expect(cache.get("PIX-001")?.snapshot.stateHash).toBe(act1.snapshot?.stateHash);

    // 3. Second ref-only ui_act with thenSnapshot=false hits cache warmed by thenSnapshot (0 dumps!) and invalidates cache
    const act2 = await runUiActions(transport, undefined, {
      actions: [{ type: "tap", ref: "e2" }],
      snapshotCache: cache,
    });
    expect(act2.executedCount).toBe(1);
    expect(dumpCount).toBe(2); // still 2!
    expect(cache.get("PIX-001")).toBeUndefined(); // invalidated because thenSnapshot=false!

    // 3b. Explicit expectedStateHash MUST bypass cache and re-dump even when windowContext is identical (Audit 2B B1)
    const warmBeforeContentDrift = await captureUiSnapshot(transport, undefined, {
      snapshotCache: cache,
    });
    expect(dumpCount).toBe(3);
    currentXml = SCREEN_B_XML;
    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e1" }],
        expectedStateHash: warmBeforeContentDrift.stateHash,
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(dumpCount).toBe(4); // forced fresh tree revalidation inside the same window!
    expect(cache.get("PIX-001")).toBeUndefined();
    currentXml = SCREEN_A_XML;

    // 4. Warm cache again, then sensitive screen opens -> live strict guard in cache-reuse path MUST still block with POLICY_BLOCKED!
    await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(5);
    currentActivities = SENSITIVE_ACTIVITIES_DUMP;
    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e1" }],
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(dumpCount).toBe(5);
    expect(cache.get("PIX-001")).toBeUndefined();

    // 5. WindowContext drift during cache-reuse path (ref-only, ref e2 exists in cached SCREEN_A_XML but not SCREEN_B_XML)
    // falls back transparently to a fresh dump instead of tapping the stale cached ref!
    currentActivities = SAFE_ACTIVITIES_DUMP;
    await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(6);
    currentActivities = OTHER_APP_ACTIVITIES_DUMP;
    currentWindows = OTHER_APP_WINDOWS_DUMP;
    currentXml = SCREEN_B_XML;
    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e2" }],
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: false });
    expect(dumpCount).toBe(7); // fresh dump executed on context drift!

    // 6. TTL expiry (before AND during assertUiAllowed), maxNodes mismatch, missing ref, and mid-batch failure
    currentActivities = SAFE_ACTIVITIES_DUMP;
    currentWindows = SAFE_WINDOWS_DUMP;
    currentXml = SCREEN_A_XML;
    await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(8);

    // 6a. maxNodes mismatch falls back to fresh dump
    const maxNodesRes = await runUiActions(transport, undefined, {
      actions: [{ type: "tap", ref: "e1" }],
      maxNodes: 1,
      snapshotCache: cache,
    });
    expect(maxNodesRes.executedCount).toBe(1);
    expect(dumpCount).toBe(9);

    // 6b. Missing ref in cache falls back to fresh dump and still throws ELEMENT_NOT_FOUND
    await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(10);
    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e99" }],
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: false });
    expect(dumpCount).toBe(11);

    // 6c. Entry valid right before assertUiAllowed (14.9s) expires DURING assertUiAllowed (+200ms -> 15.1s) -> fresh dump!
    let advanceDuringGuard = false;
    const { transport: slowGuardTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        if (advanceDuringGuard) {
          nowMs += 200;
          advanceDuringGuard = false;
        }
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCount += 1;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });
    await captureUiSnapshot(slowGuardTransport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(12);
    nowMs += 14_900; // still valid before guard check
    advanceDuringGuard = true; // crosses 15_000 ms TTL while awaiting assertUiAllowed
    const expiredMidGuardRes = await runUiActions(slowGuardTransport, undefined, {
      actions: [{ type: "tap", ref: "e1" }],
      snapshotCache: cache,
    });
    expect(expiredMidGuardRes.executedCount).toBe(1);
    expect(dumpCount).toBe(13); // fell back to fresh dump instead of reusing expired entry!

    // 6d. TTL already expired before check + mid-batch failure invalidates cache
    await captureUiSnapshot(transport, undefined, { snapshotCache: cache });
    expect(dumpCount).toBe(14);
    nowMs += 15_001;
    failInput = true;
    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", ref: "e1" }],
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
    expect(dumpCount).toBe(15); // fresh dump on TTL expiry
    expect(cache.get("PIX-001")).toBeUndefined(); // invalidated on mid-batch error
  });

  it("supports adaptive settleTimeoutMs polling after thenSnapshot without breaking contract (R4)", async () => {
    const cache = new UiSnapshotCache();
    const sleeps: number[] = [];
    let xmlReads = 0;
    const settledXml = SCREEN_B_XML;
    const midXml = SCREEN_A_XML;

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        xmlReads += 1;
        // 1st capture = midXml, 2nd capture = settledXml, 3rd capture = settledXml (settled!)
        return {
          stdout: xmlReads === 1 ? midXml : settledXml,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, undefined, {
        actions: [{ type: "tap", x: 10, y: 20 }],
        settleTimeoutMs: -1,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS", retryable: false });

    const res = await runUiActions(transport, undefined, {
      actions: [{ type: "tap", x: 10, y: 20 }],
      thenSnapshot: true,
      settleTimeoutMs: 1_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      snapshotCache: cache,
    });
    expect(sleeps).toEqual([100, 150]);
    expect(xmlReads).toBe(3);
    expect(res.snapshot?.stateHash).toBe(parseUiHierarchyXml(settledXml).stateHash);
    expect(cache.get("PIX-001")?.snapshot.stateHash).toBe(res.snapshot?.stateHash);

    // Budget ceiling returns latest snapshot cleanly even when screen keeps changing
    const ceilingSleeps: number[] = [];
    let flip = 0;
    const { transport: flippingTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        flip += 1;
        return {
          stdout: flip % 2 === 1 ? SCREEN_A_XML : SCREEN_B_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const ceilingRes = await runUiActions(flippingTransport, undefined, {
      actions: [{ type: "tap", x: 10, y: 20 }],
      thenSnapshot: true,
      settleTimeoutMs: 220,
      sleep: async (ms) => {
        ceilingSleeps.push(ms);
      },
    });
    expect(ceilingSleeps).toEqual([100, 120]);
    expect(ceilingRes.snapshot?.stateHash).toBe(parseUiHierarchyXml(SCREEN_A_XML).stateHash);

    // POLICY_BLOCKED during settle poll propagates immediately and leaves cache empty
    let guardCalls = 0;
    const { transport: blockedDuringSettle } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        guardCalls += 1;
        // 1=initial pre-tap, 2=snap1 pre, 3=snap1 post, 4=snap2 pre (sensitive!)
        return {
          stdout: guardCalls >= 4 ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(blockedDuringSettle, undefined, {
        actions: [{ type: "tap", x: 10, y: 20 }],
        thenSnapshot: true,
        settleTimeoutMs: 500,
        sleep: async () => undefined,
        snapshotCache: cache,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(cache.get("PIX-001")).toBeUndefined();

    // Transient dump failure during settleTimeoutMs keeps the last valid snapshot (no retry double-tap risk)
    let dumpCalls = 0;
    const { transport: transientSettleTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'uiautomator' 'dump'")) {
        dumpCalls += 1;
        if (dumpCalls === 2) {
          return { stdout: "ERROR: could not get idle state.", stderr: "", exitCode: 0, truncated: false };
        }
      }
      if (cmd.includes("'cat'")) {
        return { stdout: SCREEN_B_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const transientRes = await runUiActions(transientSettleTransport, undefined, {
      actions: [{ type: "tap", x: 10, y: 20 }],
      thenSnapshot: true,
      settleTimeoutMs: 500,
      sleep: async () => undefined,
      snapshotCache: cache,
    });
    expect(transientRes.executedCount).toBe(1);
    expect(transientRes.snapshot?.stateHash).toBe(parseUiHierarchyXml(SCREEN_B_XML).stateHash);
    expect(dumpCalls).toBe(2);
    expect(cache.get("PIX-001")).toBeUndefined();

    // runUiActions invalidates warm scrcpy display cache at batch start and after wait steps (B-1)
    const invalidateDisplayCache = vi.fn();
    const warmSession: FastUiSession = {
      serial: "PIX-001",
      isOpen: true,
      tap: vi.fn(async () => undefined),
      swipe: vi.fn(async () => undefined),
      type: vi.fn(async () => undefined),
      key: vi.fn(async () => undefined),
      invalidateDisplayCache,
      close: vi.fn(async () => undefined),
    };
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir("palmo-ui-act-cache-inv-"),
      env: {},
      sessionFactory: async () => warmSession,
    });
    const { transport: scrcpyTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });
    await scrcpyManager.getSession(scrcpyTransport, "PIX-001");
    await runUiActions(scrcpyTransport, "PIX-001", {
      actions: [
        { type: "tap", x: 10, y: 20 },
        { type: "wait", ms: 50 },
        { type: "tap", x: 30, y: 40 },
      ],
      driver: "scrcpy",
      scrcpyManager,
      sleep: async () => undefined,
    });
    // 1x at batch start + 1x after wait = 2 invalidations (no extra invalidation between consecutive taps)
    expect(invalidateDisplayCache).toHaveBeenCalledTimes(2);
    await scrcpyManager.closeAll();
  });
});

describe("semantic UI actions: tapText, typeInto, waitForText & daemon wait_settle (Phase 3)", () => {
  const BANNER_SCREEN_1_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.TextView" text="Banner Promo A" bounds="[0,0][1080,200]" clickable="false" enabled="true" />
  <node class="android.widget.LinearLayout" text="" bounds="[40,300][500,420]" clickable="true" enabled="true">
    <node class="android.widget.TextView" text="Promoções" bounds="[60,320][260,380]" clickable="false" enabled="true" />
  </node>
  <node class="android.widget.Button" text="Buscar restaurantes" content-desc="Abrir busca" bounds="[40,500][1000,620]" clickable="true" enabled="true" />
  <node class="android.widget.Button" text="Pizza" bounds="[40,700][240,780]" clickable="true" enabled="true" />
  <node class="android.widget.Button" text="Pizzaria do Bairro" bounds="[260,700][640,780]" clickable="true" enabled="true" />
</hierarchy>`;

  const SEARCH_FOCUSED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" text="rascunho" bounds="[40,120][1000,220]" clickable="true" editable="true" focused="true" enabled="true" />
</hierarchy>`;

  it("validates schemas for tapText, typeInto, and waitForText", () => {
    expect(UiActionSchema.safeParse({ type: "tapText", text: "Buscar" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "tapText", text: "   " }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "waitForText", text: "Pronto", timeoutMs: 199 }).success).toBe(false);
    expect(UiActionSchema.safeParse({ type: "waitForText", text: "Pronto", timeoutMs: 250 }).success).toBe(true);
    expect(
      UiActionSchema.safeParse({ type: "typeInto", text: "pizza", textMatch: "Buscar", submit: true }).success,
    ).toBe(true);
    expect(
      UiActionSchema.safeParse({ type: "typeInto", text: "pizza", ref: "e1", textMatch: "Buscar" }).success,
    ).toBe(false);
    expect(UiActionSchema.safeParse({ type: "typeInto", text: "pizza" }).success).toBe(true);
    expect(UiActionSchema.safeParse({ type: "typeInto", text: "pizza", exact: false }).success).toBe(false);
    expect(
      UiActionSchema.safeParse({ type: "typeInto", text: "pizza", ref: "e1", exact: true }).success,
    ).toBe(false);
  });

  it("matches diacritics, ranks exact non-clickable before clickable substring, and taps matched text bounds (not full-screen ancestor)", () => {
    const parsed = parseUiHierarchyXml(BANNER_SCREEN_1_XML);
    const promoMatches = findUiTextMatches(parsed.elements, "promocoes");
    expect(promoMatches[0]?.class).toBe("TextView");
    expect(promoMatches[0]?.center).toEqual({ x: 160, y: 350 });

    // B-1 regression: "Continuar" at (220,2250) inside full-screen clickable FrameLayout
    // must tap (220,2250), NEVER the container center (540,1200).
    const fullScreenXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.FrameLayout" text="" bounds="[0,0][1080,2400]" clickable="true" enabled="true">
    <node class="android.widget.TextView" text="Continuar" bounds="[120,2200][320,2300]" clickable="false" enabled="true" />
  </node>
</hierarchy>`;
    const fullParsed = parseUiHierarchyXml(fullScreenXml);
    const contMatches = findUiTextMatches(fullParsed.elements, "continuar");
    expect(contMatches[0]?.class).toBe("TextView");
    expect(contMatches[0]?.center).toEqual({ x: 220, y: 2250 });

    // Adjustment #4: exact normalized non-clickable "Sair" beats clickable substring "Sair sem salvar".
    const exitXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.Button" text="Sair sem salvar" bounds="[40,100][500,200]" clickable="true" enabled="true" />
  <node class="android.widget.TextView" text="Sair" bounds="[40,260][200,320]" clickable="false" enabled="true" />
</hierarchy>`;
    const exitParsed = parseUiHierarchyXml(exitXml);
    expect(findUiTextMatches(exitParsed.elements, "sair").map((el) => el.text)).toEqual([
      "Sair",
      "Sair sem salvar",
    ]);

    const pizzaMatches = findUiTextMatches(parsed.elements, "pizza");
    expect(pizzaMatches.map((el) => el.text)).toEqual(["Pizza", "Pizzaria do Bairro"]);

    expect(findUiTextMatches(parsed.elements, "pizza", { exact: true }).map((el) => el.text)).toEqual([
      "Pizza",
    ]);
  });

  it("executes tapText via scrcpy immune to animated banners, always reads live tree (not cached ref snapshot), and fails with ELEMENT_NOT_FOUND", async () => {
    const tapSpy = vi.fn(async () => undefined);
    const scrcpySession: FastUiSession = {
      serial: "PIX-001",
      isOpen: true,
      tap: tapSpy,
      swipe: vi.fn(async () => undefined),
      type: vi.fn(async () => undefined),
      key: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir("palmo-ui-taptext-"),
      env: {},
      sessionFactory: async () => scrcpySession,
    });
    let catReads = 0;
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        catReads += 1;
        return { stdout: BANNER_SCREEN_1_XML, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const res = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapText", text: "promocoes" }],
      driver: "scrcpy",
      scrcpyManager,
    });
    expect(res.executedCount).toBe(1);
    expect(res.steps[0]).toMatchObject({
      type: "tapText",
      command: "scrcpy:tap(160,350)",
    });
    expect(tapSpy).toHaveBeenCalledWith(160, 350, { rotation: 0 });

    // Adjustment #5: tapText in a batch with a cached ref action must still capture live XML.
    const cache = new UiSnapshotCache();
    await captureUiSnapshot(transport, "PIX-001", { snapshotCache: cache });
    const readsBeforeBatch = catReads;
    await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "tapText", text: "Pizza" },
        { type: "tap", ref: "e2" },
      ],
      driver: "scrcpy",
      scrcpyManager,
      snapshotCache: cache,
    });
    expect(catReads).toBeGreaterThan(readsBeforeBatch);

    await expect(
      runUiActions(transport, "PIX-001", {
        actions: [{ type: "tapText", text: "Inexistente" }],
        driver: "scrcpy",
        scrcpyManager,
      }),
    ).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: true });
    await scrcpyManager.closeAll();
  });

  it("B-2 regression: rejects typeInto when tapping a label leaves another field focused (or package drifts) without clearing or typing", async () => {
    const formWithNomeFocusedXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/nome" text="Maria" bounds="[40,120][1000,220]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.TextView" text="Endereço" bounds="[40,300][400,360]" clickable="false" enabled="true" />
</hierarchy>`;

    const cmds: string[] = [];
    const { transport } = makeNonReentrantTransport((cmd) => {
      cmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return { stdout: formWithNomeFocusedXml, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(transport, "PIX-001", {
        actions: [
          {
            type: "typeInto",
            textMatch: "Endereço",
            text: "Rua das Flores",
            clearFirst: true,
            submit: true,
          },
        ],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: true });
    expect(cmds.some((c) => c.includes("keycombination") || c.includes("KEYCODE_DEL"))).toBe(false);
    expect(cmds.some((c) => c.includes("'input' 'text'"))).toBe(false);
    expect(cmds.some((c) => c.includes("ENTER"))).toBe(false);

    // Cross-package drift during focus wait aborts with STALE_UI_STATE before clearing/typing.
    let dumpsysCalls = 0;
    const driftCmds: string[] = [];
    const { transport: driftTransport } = makeNonReentrantTransport((cmd) => {
      driftCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        dumpsysCalls += 1;
        return {
          stdout: dumpsysCalls >= 5 ? OTHER_APP_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: dumpsysCalls >= 5 ? OTHER_APP_WINDOWS_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: dumpsysCalls >= 5 ? SEARCH_FOCUSED_XML : BANNER_SCREEN_1_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(driftTransport, "PIX-001", {
        actions: [
          {
            type: "typeInto",
            textMatch: "Buscar restaurantes",
            text: "Pizza",
            clearFirst: true,
            submit: true,
          },
        ],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(driftCmds.some((c) => c.includes("keycombination") || c.includes("'input' 'text'"))).toBe(false);
  });

  it("R2-1 & R2-2 regressions: keyboard resize, shifted pre-focused fields (with/without resourceId), and re-checked pre-focused target", async () => {
    // R2-1: unique resourceId editable rises from y=2250 to y=1400 when keyboard opens -> succeeds!
    const chatBeforeXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.chat:id/entry" text="" content-desc="Mensagem" bounds="[40,2200][900,2300]" clickable="true" editable="true" focused="false" enabled="true" />
</hierarchy>`;
    const chatAfterXml = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.chat:id/entry" text="" content-desc="Mensagem" bounds="[40,1350][900,1450]" clickable="true" editable="true" focused="true" enabled="true" />
</hierarchy>`;
    let chatTapped = false;
    const { transport: chatTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        chatTapped = true;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: chatTapped ? chatAfterXml : chatBeforeXml, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const chatRes = await runUiActions(chatTransport, "PIX-001", {
      actions: [{ type: "typeInto", textMatch: "Mensagem", text: "Oi", submit: true }],
      sleep: async () => undefined,
    });
    expect(chatRes.executedCount).toBe(1);
    expect(chatRes.steps[0]?.command).toBe("'input' 'text' <redacted>+'input' 'keyevent' 'ENTER'");

    // NOTE 1: editable focus wait budget tolerates >200ms (up to 600ms) before giving up.
    let slowFocusPolls = 0;
    const slowSleeps: number[] = [];
    const { transport: slowTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        slowFocusPolls += 1;
        // 1=pre-tap, 2 (80ms)=unfocused, 3 (200ms)=unfocused, 4 (360ms)=focused!
        return { stdout: slowFocusPolls >= 4 ? chatAfterXml : chatBeforeXml, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });
    const slowRes = await runUiActions(slowTransport, "PIX-001", {
      actions: [{ type: "typeInto", textMatch: "Mensagem", text: "Oi" }],
      sleep: async (ms) => {
        slowSleeps.push(ms);
      },
    });
    expect(slowRes.executedCount).toBe(1);
    expect(slowSleeps.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(200);

    // R2-2(a) with resourceId: "Nome" focused at y=1400 shifts down to y=2250 when tapping label "Endereço".
    const nomeWithIdBefore = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/nome" text="Maria" bounds="[40,1350][900,1450]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.TextView" text="Endereço" bounds="[40,300][400,360]" clickable="false" enabled="true" />
</hierarchy>`;
    const nomeWithIdAfter = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/nome" text="Maria" bounds="[40,2200][900,2300]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.TextView" text="Endereço" bounds="[40,300][400,360]" clickable="false" enabled="true" />
</hierarchy>`;
    let tappedIdLabel = false;
    const idCmds: string[] = [];
    const { transport: idShiftTransport } = makeNonReentrantTransport((cmd) => {
      idCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        tappedIdLabel = true;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: tappedIdLabel ? nomeWithIdAfter : nomeWithIdBefore, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(idShiftTransport, "PIX-001", {
        actions: [{ type: "typeInto", textMatch: "Endereço", text: "Rua X", clearFirst: true, submit: true }],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: true });
    expect(idCmds.some((c) => c.includes("keycombination") || c.includes("'input' 'text'"))).toBe(false);

    // R2-2(a) without resourceId: sole EditText without resourceId shifts down y=1400 -> y=2250.
    const nomeNoIdBefore = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="" text="Maria" bounds="[40,1350][900,1450]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.TextView" text="Endereço" bounds="[40,300][400,360]" clickable="false" enabled="true" />
</hierarchy>`;
    const nomeNoIdAfter = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="" text="Maria" bounds="[40,2200][900,2300]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.TextView" text="Endereço" bounds="[40,300][400,360]" clickable="false" enabled="true" />
</hierarchy>`;
    let tappedNoIdLabel = false;
    const noIdCmds: string[] = [];
    const { transport: noIdShiftTransport } = makeNonReentrantTransport((cmd) => {
      noIdCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        tappedNoIdLabel = true;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: tappedNoIdLabel ? nomeNoIdAfter : nomeNoIdBefore, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(noIdShiftTransport, "PIX-001", {
        actions: [{ type: "typeInto", textMatch: "Endereço", text: "Rua X", clearFirst: true, submit: true }],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: true });
    expect(noIdCmds.some((c) => c.includes("keycombination") || c.includes("'input' 'text'"))).toBe(false);

    // R2-2(b): target editable was already focused pre-tap, but tap shifts focus to another field -> fails before clearing/typing!
    const preFocusedBefore = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/campo_a" text="Alpha" content-desc="Campo A" bounds="[40,200][900,300]" clickable="true" editable="true" focused="true" enabled="true" />
  <node class="android.widget.EditText" resource-id="com.example.notes:id/campo_b" text="Beta" content-desc="Campo B" bounds="[40,400][900,500]" clickable="true" editable="true" focused="false" enabled="true" />
</hierarchy>`;
    const focusMovedToB = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/campo_a" text="Alpha" content-desc="Campo A" bounds="[40,200][900,300]" clickable="true" editable="true" focused="false" enabled="true" />
  <node class="android.widget.EditText" resource-id="com.example.notes:id/campo_b" text="Beta" content-desc="Campo B" bounds="[40,400][900,500]" clickable="true" editable="true" focused="true" enabled="true" />
</hierarchy>`;
    let tappedA = false;
    const movedCmds: string[] = [];
    const { transport: movedTransport } = makeNonReentrantTransport((cmd) => {
      movedCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'input' 'tap'")) {
        tappedA = true;
      }
      if (cmd.includes("'cat'")) {
        return { stdout: tappedA ? focusMovedToB : preFocusedBefore, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(movedTransport, "PIX-001", {
        actions: [{ type: "typeInto", ref: "e1", text: "Segredo", clearFirst: true, submit: true }],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: true });
    expect(movedCmds.some((c) => c.includes("keycombination") || c.includes("'input' 'text'"))).toBe(false);
  });

  it("B-3 regression: retries UiDaemon wait_settle within focus budget (passes on 2nd attempt, fails before typing if focus never appears)", async () => {
    const makeDaemonNodeList = (focused: boolean) => [
      focused
        ? {
            class: "android.widget.EditText",
            text: "",
            contentDesc: "",
            resourceId: "com.example.notes:id/search",
            bounds: [40, 120, 1000, 220] as const,
            clickable: true,
            editable: true,
            scrollable: false,
            focused: true,
            enabled: true,
            password: false,
            checkable: false,
            checked: false,
          }
        : {
            class: "android.widget.Button",
            text: "Buscar restaurantes",
            contentDesc: "",
            resourceId: "",
            bounds: [40, 500, 1000, 620] as const,
            clickable: true,
            editable: false,
            scrollable: false,
            focused: false,
            enabled: true,
            password: false,
            checkable: false,
            checked: false,
          },
    ];

    let attemptPass = 0;
    const waitSettlePass = vi.fn(async () => {
      attemptPass += 1;
      return {
        ok: true as const,
        op: "wait_settle" as const,
        package: "com.example.notes",
        activity: "",
        rotation: 0,
        totalNodes: 1,
        settled: true,
        timedOut: false,
        eventsEnabled: true,
        elapsedMs: 120,
        nodes: makeDaemonNodeList(attemptPass >= 2),
      };
    });
    const fakeDaemonPass = {
      isAvailable: vi.fn(async () => true),
      waitSettle: waitSettlePass,
      captureTree: vi.fn(async () => ({
        ok: true as const,
        op: "tree" as const,
        package: "com.example.notes",
        activity: "",
        rotation: 0,
        totalNodes: 1,
        elapsedMs: 5,
        nodes: makeDaemonNodeList(false),
      })),
    } as unknown as UiDaemonManager;

    const passCmds: string[] = [];
    const { transport: passTransport } = makeNonReentrantTransport((cmd) => {
      passCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const okRes = await runUiActions(passTransport, "PIX-001", {
      actions: [{ type: "typeInto", textMatch: "Buscar restaurantes", text: "Sushi" }],
      uiDaemonManager: fakeDaemonPass,
      sleep: async () => undefined,
    });
    expect(waitSettlePass).toHaveBeenCalledTimes(2);
    expect(okRes.executedCount).toBe(1);
    expect(passCmds.some((c) => c.includes("'input' 'text'"))).toBe(true);

    // Never focuses -> exhausts budget and fails BEFORE clearing or typing!
    const waitSettleFail = vi.fn(async () => ({
      ok: true as const,
      op: "wait_settle" as const,
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 1,
      settled: true,
      timedOut: false,
      eventsEnabled: true,
      elapsedMs: 120,
      nodes: makeDaemonNodeList(false),
    }));
    const fakeDaemonFail = {
      isAvailable: vi.fn(async () => true),
      waitSettle: waitSettleFail,
      captureTree: vi.fn(async () => ({
        ok: true as const,
        op: "tree" as const,
        package: "com.example.notes",
        activity: "",
        rotation: 0,
        totalNodes: 1,
        elapsedMs: 5,
        nodes: makeDaemonNodeList(false),
      })),
    } as unknown as UiDaemonManager;

    const failCmds: string[] = [];
    const { transport: failTransport } = makeNonReentrantTransport((cmd) => {
      failCmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(failTransport, "PIX-001", {
        actions: [
          {
            type: "typeInto",
            textMatch: "Buscar restaurantes",
            text: "Sushi",
            clearFirst: true,
            submit: true,
          },
        ],
        uiDaemonManager: fakeDaemonFail,
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: true });
    expect(waitSettleFail.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(failCmds.some((c) => c.includes("keycombination") || c.includes("'input' 'text'"))).toBe(false);
  });

  it("executes typeInto with focus transition, clearFirst (with SDK 30 fallback), Unicode scrcpy typing, submit, and full redaction", async () => {
    const typedTexts: string[] = [];
    const pressedKeys: string[] = [];
    let tapped = false;
    const tapSpy = vi.fn(async () => {
      tapped = true;
    });
    const scrcpySession: FastUiSession = {
      serial: "PIX-001",
      isOpen: true,
      tap: tapSpy,
      swipe: vi.fn(async () => undefined),
      type: vi.fn(async (text) => {
        typedTexts.push(text);
      }),
      key: vi.fn(async (key) => {
        pressedKeys.push(key);
      }),
      close: vi.fn(async () => undefined),
    };
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir("palmo-ui-typeinto-"),
      env: {},
      sessionFactory: async () => scrcpySession,
    });

    const cmds: string[] = [];
    const { transport } = makeNonReentrantTransport((cmd) => {
      cmds.push(cmd);
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        return {
          stdout: tapped ? SEARCH_FOCUSED_XML : BANNER_SCREEN_1_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("keycombination")) {
        // Simulate Android 11 returning Unknown command with exit 0!
        return { stdout: "Unknown command: keycombination\n", stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const secretQuery = "Açaí com granola SEGREDO_123";
    const res = await runUiActions(transport, "PIX-001", {
      actions: [
        {
          type: "typeInto",
          textMatch: "Buscar restaurantes",
          text: secretQuery,
          clearFirst: true,
          submit: true,
        },
      ],
      driver: "scrcpy",
      scrcpyManager,
      sleep: async () => undefined,
    });

    expect(tapSpy).toHaveBeenCalledWith(520, 560, { rotation: 0 });
    expect(typedTexts).toEqual([secretQuery]);
    expect(pressedKeys).toEqual(["ENTER"]);
    expect(cmds.some((c) => c.includes("KEYCODE_MOVE_END"))).toBe(true);
    expect(cmds.some((c) => c.includes("KEYCODE_DEL"))).toBe(true);
    expect(res.steps[0]).toMatchObject({
      type: "typeInto",
      command: "scrcpy:type(<redacted>)+scrcpy:key(ENTER)",
    });
    expect(JSON.stringify(res)).not.toContain("SEGREDO_123");
    await scrcpyManager.closeAll();
  });

  it("executes waitForText adaptively, times out cleanly, and aborts immediately on POLICY_BLOCKED", async () => {
    const sleeps: number[] = [];
    let reads = 0;
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("'cat'")) {
        reads += 1;
        return {
          stdout: reads >= 3 ? SCREEN_B_XML : SCREEN_A_XML,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const targetLabel = parseUiHierarchyXml(SCREEN_B_XML).elements[0]?.text ?? "";
    const okRes = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "waitForText", text: targetLabel, timeoutMs: 1_000 }],
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(sleeps).toEqual([100, 150]);
    expect(okRes.steps[0]).toMatchObject({ type: "waitForText", waitMs: 250 });

    // Timeout
    await expect(
      runUiActions(transport, "PIX-001", {
        actions: [{ type: "waitForText", text: "Nunca Aparece", timeoutMs: 220 }],
        sleep: async () => undefined,
      }),
    ).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: true });

    // POLICY_BLOCKED stops immediately
    let checks = 0;
    const blockedSleeps: number[] = [];
    const { transport: sensitiveTransport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        checks += 1;
        return {
          stdout: checks >= 2 ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: SCREEN_A_XML, stderr: "", exitCode: 0, truncated: false };
    });

    await expect(
      runUiActions(sensitiveTransport, "PIX-001", {
        actions: [{ type: "waitForText", text: "Algo", timeoutMs: 5_000 }],
        sleep: async (ms) => {
          blockedSleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(blockedSleeps).toEqual([]);
  });

  it.each([undefined, 1_500])("uses UiDaemon wait_settle for thenSnapshot (timeout %s)", async (timeout) => {
    const sleeps: number[] = [];
    const waitSettleSpy = vi.fn(async () => ({
      ok: true as const,
      op: "wait_settle" as const,
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 1,
      settled: true,
      timedOut: false,
      eventsEnabled: true,
      elapsedMs: 185,
      nodes: [
        {
          class: "android.widget.Button",
          text: "Carregado",
          contentDesc: "",
          resourceId: "",
          bounds: [10, 20, 200, 80] as const,
          clickable: true,
          scrollable: false,
          focused: false,
          enabled: true,
          password: false,
          checkable: false,
          checked: false,
        },
      ],
    }));

    const fakeDaemonManager = {
      isAvailable: vi.fn(async () => true),
      waitSettle: waitSettleSpy,
      captureTree: vi.fn(async () => {
        throw new Error("should not call captureTree when wait_settle succeeds");
      }),
    } as unknown as UiDaemonManager;

    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.includes("dumpsys window windows")) {
        return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const res = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tap", x: 10, y: 20 }],
      thenSnapshot: true,
      ...(timeout === undefined ? {} : { settleTimeoutMs: timeout }),
      uiDaemonManager: fakeDaemonManager,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(waitSettleSpy).toHaveBeenCalledExactlyOnceWith(
      transport, "PIX-001", expect.objectContaining({ timeoutMs: timeout ?? 2_500 }),
    );
    expect(sleeps).toEqual([]);
    expect(res.snapshot?.elements[0]?.text).toBe("Carregado");
  });
});

describe("waitSettle and same-package semantic batches (Phase 4)", () => {
  interface FakeScreen {
    readonly activities: string;
    readonly windows: string;
    readonly xml: string;
  }

  const HOME_XML = `<hierarchy rotation="0">
  <node class="android.widget.Button" text="Busca" bounds="[40,500][1000,620]" clickable="true" enabled="true" />
</hierarchy>`;
  const SEARCH_XML = `<hierarchy rotation="0">
  <node class="android.widget.EditText" resource-id="com.example.notes:id/query" text="Buscar itens" bounds="[40,120][1000,220]" clickable="true" editable="true" focused="true" enabled="true" />
</hierarchy>`;
  const RESULTS_XML = `<hierarchy rotation="0">
  <node class="android.widget.TextView" text="Resultado Big Mac" bounds="[40,300][1000,400]" clickable="true" enabled="true" />
</hierarchy>`;

  const HOME: FakeScreen = {
    activities: SAFE_ACTIVITIES_DUMP,
    windows: SAFE_WINDOWS_DUMP,
    xml: HOME_XML,
  };
  const SEARCH: FakeScreen = {
    activities: SAME_PKG_OTHER_ACTIVITY_ACTIVITIES_DUMP,
    windows: SAME_PKG_OTHER_ACTIVITY_WINDOWS_DUMP,
    xml: SEARCH_XML,
  };
  const RESULTS: FakeScreen = { ...HOME, xml: RESULTS_XML };
  const OTHER_APP: FakeScreen = {
    activities: OTHER_APP_ACTIVITIES_DUMP,
    windows: OTHER_APP_WINDOWS_DUMP,
    xml: SEARCH_XML,
  };
  const withRotation = (screen: FakeScreen, rotation: number): FakeScreen => ({
    ...screen,
    windows: `${screen.windows}  mRotation=${rotation}\n`,
  });

  /** Stateful mock device: input and captures may move it to another screen. */
  function makeDevice(
    initial: FakeScreen,
    hooks: {
      readonly onInput?: (cmd: string) => FakeScreen | undefined;
      readonly wmSize?: string;
      readonly afterSize?: FakeScreen;
      readonly onCat?: (read: number) => FakeScreen | undefined;
    } = {},
  ) {
    const state = { screen: initial, reads: 0, guardChecks: 0 };
    const inputs: string[] = [];
    const ok = (stdout: string): ShellExecResult => ({
      stdout,
      stderr: "",
      exitCode: 0,
      truncated: false,
    });
    const { transport } = makeNonReentrantTransport((cmd) => {
      if (cmd.includes("wm") && cmd.includes("size") && hooks.wmSize) {
        state.screen = hooks.afterSize ?? state.screen;
        return ok(hooks.wmSize);
      }
      if (cmd.includes("dumpsys activity activities")) {
        state.guardChecks += 1;
        return ok(state.screen.activities);
      }
      if (cmd.includes("dumpsys window windows")) {
        return ok(state.screen.windows);
      }
      if (cmd.includes("'cat'")) {
        state.reads += 1;
        const { xml } = state.screen;
        // Switching after the read lands between pre- and post-flight guards.
        state.screen = hooks.onCat?.(state.reads) ?? state.screen;
        return ok(xml);
      }
      if (cmd.startsWith("'input'")) {
        inputs.push(cmd);
        state.screen = hooks.onInput?.(cmd) ?? state.screen;
      }
      return ok("");
    });
    return { transport, state, inputs };
  }

  const noSleep = async (): Promise<void> => undefined;

  it("types into the unique focused field without another tap and settles after submit", async () => {
    const { transport, inputs, state } = makeDevice(SEARCH, {
      onInput: cmd => cmd.includes("'ENTER'") ? RESULTS : undefined,
    });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", text: "ABC", clearFirst: true, submit: true }],
      thenSnapshot: true, sleep: noSleep,
    });
    expect(inputs).toEqual([
      "'input' 'keycombination' 'KEYCODE_CTRL_LEFT' 'KEYCODE_A'",
      "'input' 'keyevent' 'KEYCODE_DEL'",
      "'input' 'text' 'ABC'",
      "'input' 'keyevent' 'ENTER'",
    ]);
    expect(result.steps).toEqual([{ index: 0, type: "typeInto", ref: "e1",
      command: "'input' 'text' <redacted>+'input' 'keyevent' 'ENTER'" }]);
    expect(result.snapshot?.elements[0]?.text).toBe("Resultado Big Mac");
    expect(state.reads).toBe(3);
  });

  it.each(["auto", "scrcpy"] as const)("resolves a cold %s connection failure before clearing focus", async driver => {
    const { transport, inputs } = makeDevice(SEARCH);
    const sessionFactory = vi.fn(async () => {
      throw new PalmoError({ code: "SCRCPY_SESSION_ERROR", message: "connection failed", retryable: true });
    });
    const scrcpyManager = new ScrcpySessionManager({ dataDir: createTempDataDir(), env: {}, sessionFactory });
    onTestFinished(() => scrcpyManager.closeAll());
    const run = runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", text: "ABC", clearFirst: true }], driver, scrcpyManager,
    });
    if (driver === "auto") {
      await expect(run).resolves.toMatchObject({ driver: "adb" });
      expect(inputs).toEqual([
        "'input' 'keycombination' 'KEYCODE_CTRL_LEFT' 'KEYCODE_A'",
        "'input' 'keyevent' 'KEYCODE_DEL'", "'input' 'text' 'ABC'",
      ]);
    } else {
      await expect(run).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
      expect(inputs).toEqual([]);
    }
    expect(sessionFactory).toHaveBeenCalledOnce();
  });

  it.each([
    ["changed", SEARCH_XML.replace("id/query", "id/other")],
    ["lost", SEARCH_XML.replace('focused="true"', 'focused="false"')],
    ["ambiguous", SEARCH_XML.replace("</hierarchy>", '<node class="android.widget.EditText" bounds="[10,300][500,400]" focused="true" editable="true" enabled="true" /></hierarchy>')],
    ["unchanged", SEARCH_XML],
  ])("revalidates %s focus before clearing and redacts typing errors", async (scenario, xml) => {
    const { transport, inputs, state } = makeDevice(SEARCH);
    const type = vi.fn(async (text: string) => { throw new Error(text); });
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir(), env: {},
      sessionFactory: async () => {
        state.screen = { ...SEARCH, xml };
        return { serial: "PIX-001", isOpen: true, tap: noSleep, swipe: noSleep, key: noSleep, close: noSleep, type };
      },
    });
    onTestFinished(() => scrcpyManager.closeAll());
    const run = runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", text: "private-password", clearFirst: true }],
      driver: "scrcpy", scrcpyManager,
    });
    if (scenario === "unchanged") {
      await expect(run).rejects.toMatchObject({
        code: "SCRCPY_SESSION_ERROR", message: expect.not.stringContaining("private-password"),
      });
      expect(type).toHaveBeenCalledOnce();
    } else {
      await expect(run).rejects.toMatchObject({ code: "STALE_UI_STATE" });
      expect(inputs).toEqual([]);
      expect(type).not.toHaveBeenCalled();
    }
  });

  it("reuses waitSettle for focused typing and permits navigation after submit", async () => {
    const { transport, inputs, state } = makeDevice(HOME, {
      onInput: cmd => cmd.includes("'ENTER'") ? OTHER_APP : SEARCH,
    });
    await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "tapText", text: "Busca" }, { type: "waitSettle" },
        { type: "typeInto", text: "lo-fi hip hop", submit: true }, { type: "waitSettle" },
      ], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'tap' '520' '560'", "'input' 'text' 'lo-fi%ship%shop'", "'input' 'keyevent' 'ENTER'"]);
    expect(state.reads).toBe(5); // One tapText read and two samples per waitSettle.
  });

  it.each([
    [SEARCH_XML.replace('focused="true"', 'focused="false"'), "ELEMENT_NOT_FOUND"],
    [SEARCH_XML.replace('enabled="true"', 'enabled="false"'), "ELEMENT_NOT_FOUND"],
    [SEARCH_XML.replace("</hierarchy>", '<node class="android.widget.EditText" bounds="[10,300][500,400]" focused="true" editable="true" enabled="true" /></hierarchy>'), "UI_ACTION_FAILED"],
  ])("blocks focused typing before any input on %s", async (xml, code) => {
    const { transport, inputs } = makeDevice({ ...SEARCH, xml });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", text: "ABC", clearFirst: true, submit: true }],
    })).rejects.toMatchObject({
      code, retryable: true,
      ...(code === "ELEMENT_NOT_FOUND" ? { details: {
        reason: "target_disappeared", stepIndex: 0, actionType: "typeInto",
      } } : {}),
    });
    expect(inputs).toEqual([]);
  });

  it.each([
    ["package", OTHER_APP], ["rotation", withRotation(SEARCH, 1)],
  ] as const)("blocks focused typing on %s drift during capture", async (_name, next) => {
    const { transport, inputs } = makeDevice(withRotation(SEARCH, 0), { onCat: () => next });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", text: "ABC", clearFirst: true }],
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual([]);
  });

  it("rejects focused typing if the pinned tree changes before input", async () => {
    const { transport, inputs } = makeDevice(SEARCH, {
      onCat: () => ({ ...SEARCH, xml: SEARCH_XML.replace("Buscar itens", "Changed") }),
    });
    await expect(runUiActions(transport, "PIX-001", {
      expectedStateHash: parseUiHierarchyXml(SEARCH_XML).stateHash,
      actions: [{ type: "typeInto", text: "ABC" }],
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual([]);
  });

  it("accepts guarded semantic navigation across packages and retires initial refs", async () => {
    const actions = [{ type: "tapText", text: "Busca" }, { type: "waitSettle" }] as const;
    const device = makeDevice(HOME, { onInput: () => OTHER_APP });
    const result = await runUiActions(device.transport, "PIX-001", {
      actions: [...actions, { type: "tapText", text: "Buscar itens" }],
      sleep: noSleep,
    });
    expect(result.executedCount).toBe(3);
    expect(device.inputs[1]).toBe("'input' 'tap' '520' '170'");

    const drift = makeDevice(HOME, { onInput: () => ({ ...OTHER_APP, xml: HOME_XML }) });
    await expect(runUiActions(drift.transport, "PIX-001", {
      actions: [...actions, { type: "tap", ref: "e1" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE", message: expect.stringContaining("step 3") });
    expect(drift.inputs).toHaveLength(1);
  });

  it("never revives an initial ref even after returning to an identical screen", async () => {
    let inputsSent = 0;
    const { transport, inputs } = makeDevice(HOME, {
      onInput: () => ++inputsSent === 1 ? OTHER_APP : HOME,
    });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [
        { type: "tapText", text: "Busca" },
        { type: "tapText", text: "Buscar itens" },
        { type: "waitSettle" },
        { type: "tapAndWaitChange", ref: "e1" },
      ],
      sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE", message: expect.stringContaining("step 4") });
    expect(inputs).toHaveLength(2);
  });

  it.each([
    { type: "tap", ref: "e1" },
    { type: "tap", x: 5, y: 5 },
    { type: "swipe", x1: 5, y1: 5, x2: 10, y2: 10 },
  ] as const)("keeps package pinned after $type", async action => {
    const { transport, inputs } = makeDevice(HOME, { onInput: () => OTHER_APP });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [action, { type: "waitSettle" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(inputs).toHaveLength(1);
  });

  it("auto-settles type only with submit", () => {
    expect(shouldAutoSettle({ type: "type", text: "x", submit: true })).toBe(true);
    expect(shouldAutoSettle({ type: "type", text: "x" })).toBe(false);
    expect(UiActionSchema.safeParse({ type: "type", text: "x", submit: "true" }).success).toBe(false);
  });

  it("submits via ADB and permits semantic navigation with an unchanged GestureStub", async () => {
    const stub = "\n  Window #5 Window{777 u0 GestureStubRight}:\n    package=com.android.systemui\n    mAttrs={(0,0)(fillxfill) ty=APPLICATION_OVERLAY fl=0x800108}\n    isVisible=true\n";
    const { transport, inputs } = makeDevice({ ...SEARCH, windows: SEARCH.windows + stub }, {
      onInput: cmd => cmd.includes("ENTER") ? { ...OTHER_APP, windows: OTHER_APP.windows + stub } : undefined,
    });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "type", text: "secret", submit: true }, { type: "waitForText", text: "Buscar itens" }],
      driver: "adb", sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'text' 'secret'", "'input' 'keyevent' 'ENTER'"]);
    expect(result.executedCount).toBe(2);
    expect(result.steps[0]?.command).toBe("'input' 'text' <redacted>+'input' 'keyevent' 'ENTER'");
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("rechecks the guard before ENTER and redacts thrown ADB errors", async () => {
    for (const drift of [true, false]) {
      const { transport, inputs } = makeDevice(SEARCH, { onInput: cmd => {
        if (cmd.includes("ENTER")) throw new Error("secret");
        return drift ? OTHER_APP : undefined;
      } });
      await expect(runUiActions(transport, "PIX-001", {
        actions: [{ type: "type", text: "secret", submit: true }], driver: "adb", sleep: noSleep,
      })).rejects.toMatchObject({
        code: drift ? "STALE_UI_STATE" : "ADB_COMMAND_FAILED", message: expect.not.stringContaining("secret"),
      });
      expect(inputs).toHaveLength(drift ? 1 : 2);
    }
  });

  it("does not recheck the initial hash when scrcpy reconnects between type and ENTER", async () => {
    const { transport, state } = makeDevice(SEARCH);
    const events: string[] = [];
    let connections = 0;
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir(), env: {},
      sessionFactory: async () => {
        const id = ++connections;
        let open = true;
        return {
          serial: "PIX-001", get isOpen() { return open; },
          tap: noSleep, swipe: noSleep, close: noSleep,
          type: async (text) => {
            events.push(`${id}:type`);
            state.screen = { ...SEARCH, xml: SEARCH_XML.replace("Buscar itens", text) };
            open = false;
          },
          key: async (key) => { events.push(`${id}:${key}`); },
        };
      },
    });
    onTestFinished(() => scrcpyManager.closeAll());
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "type", text: "query", submit: true }],
      expectedStateHash: parseUiHierarchyXml(SEARCH_XML).stateHash,
      driver: "scrcpy", scrcpyManager, sleep: noSleep,
    });
    expect(result.executedCount).toBe(1);
    expect(events).toEqual(["1:type", "2:ENTER"]);
  });

  it("submits type via scrcpy with redacted commands and errors", async () => {
    const { transport, inputs } = makeDevice(SEARCH);
    const key = vi.fn(async (_key: string) => undefined);
    const type = vi.fn(async (_text: string) => undefined);
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir(), env: {},
      sessionFactory: async () => ({
        serial: "PIX-001", isOpen: true, tap: noSleep, swipe: noSleep, type, key, close: noSleep,
      }),
    });
    onTestFinished(() => scrcpyManager.closeAll());
    const submit = () => runUiActions(transport, "PIX-001", {
      actions: [{ type: "type", text: "secret", submit: true }], driver: "scrcpy", scrcpyManager, sleep: noSleep,
    });
    const result = await submit();
    expect(type).toHaveBeenCalledWith("secret");
    expect(key).toHaveBeenCalledWith("ENTER");
    expect(result.steps[0]?.command).toBe("scrcpy:type(<redacted>)+scrcpy:key(ENTER)");
    key.mockRejectedValueOnce(new Error("secret"));
    await expect(submit()).rejects.toThrow(/input text redacted/);
    expect(inputs).toEqual([]);
  });

  it("allows a guarded package transition on semantic submit", async () => {
    const { transport, inputs } = makeDevice(SEARCH, {
      onInput: cmd => cmd.includes("ENTER") ? OTHER_APP : undefined,
    });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "typeInto", textMatch: "Buscar itens", text: "ABC", submit: true },
        { type: "waitForText", text: "Buscar itens" },
      ],
      sleep: noSleep,
    });
    expect(result.executedCount).toBe(2);
    expect(inputs.at(-1)).toContain("ENTER");
  });

  it.each(["TAB", "KEYCODE_TAB", 61])("changes focus without settling for %s", async key => {
    const { transport, state } = makeDevice(HOME);
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "key", key }], thenSnapshot: true, sleep: noSleep,
    });
    expect(state.reads).toBe(1);
  });

  it.each([
    { type: "scrollToText", text: "Busca", tapOnFound: true },
    { type: "tapAndWaitChange", ref: "e1" },
    { type: "tapAndWaitChange", text: "Busca" },
  ] as const)("allows one guarded package change after $type", async action => {
    const { transport, inputs } = makeDevice(HOME, { onInput: () => OTHER_APP });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [action, { type: "waitSettle" }], sleep: noSleep,
    });
    expect(result.executedCount).toBe(2);
    expect(inputs).toHaveLength(1);
  });

  it.each([{ ref: "e1" }, { text: "Busca" }])("allows delayed navigation at waitSettle for %o", async selector => {
    const { transport, state } = makeDevice(HOME, { onInput: () => RESULTS });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", ...selector }, { type: "waitSettle" }],
      sleep: async () => { if (state.reads >= 5) state.screen = OTHER_APP; },
    });
    expect(state.screen).toBe(OTHER_APP);
    expect(result.executedCount).toBe(2);
  });

  it.each([{ ref: "e1" }, { text: "Busca" }])("never authorizes a second package change for %o", async selector => {
    const { transport, state, inputs } = makeDevice(HOME, { onInput: () => OTHER_APP });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", ...selector }, { type: "waitSettle" }],
      sleep: async () => { if (state.reads >= 5) state.screen = HOME; },
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toHaveLength(1);
  });

  it("refuses to guess coordinates if neither XML nor wm supplies bounds", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: '<hierarchy rotation="0"></hierarchy>' });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
    expect(inputs).toEqual([]);
  });

  it("prefers a horizontal carousel over a taller list when scrolling right", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: `<hierarchy rotation="0">
      <node class="ListView" scrollable="true" bounds="[0,0][1200,400]" />
      <node class="ListView" scrollable="true" bounds="[100,400][900,1600]" />
    </hierarchy>` }, { onInput: () => HOME });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", direction: "right" }], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'swipe' '900' '200' '300' '200' '300'"]);
  });

  it("keeps a downward swipe inside the only wide list above a tall footer", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: `<hierarchy rotation="0">
      <node class="ListView" scrollable="true" bounds="[0,200][1080,900]" />
      <node class="TextView" text="Footer" bounds="[0,900][1080,2400]" />
    </hierarchy>` }, { onInput: () => HOME });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", direction: "down" }], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'swipe' '540' '725' '540' '375' '300'"]);
  });

  it("prefers a vertical list over a larger carousel", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: `<hierarchy rotation="0">
      <node class="ListView" scrollable="true" bounds="[0,0][1200,400]" />
      <node class="ListView" scrollable="true" bounds="[100,400][500,1200]" />
    </hierarchy>` }, { onInput: () => HOME });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca" }], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'swipe' '300' '1000' '300' '600' '300'"]);
  });

  it("rejects same-package window drift during the display probe before scrolling", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: '<hierarchy rotation="0"></hierarchy>' },
      { afterSize: SEARCH, wmSize: "Physical size: 720x1280" });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual([]);
  });

  it("pins the display probe to the post-tap activity even when the original activity returns", async () => {
    const emptySearch = { ...SEARCH, xml: '<hierarchy rotation="0"></hierarchy>' };
    const { transport, inputs } = makeDevice(HOME, {
      onInput: () => emptySearch, afterSize: HOME, wmSize: "Physical size: 720x1280",
    });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapText", text: "Busca" }, { type: "scrollToText", text: "Resultado" }],
      sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE", message: expect.stringContaining("display size") });
    expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
  });

  function displaySession() {
    const tap = vi.fn(async () => undefined);
    const manager = new ScrcpySessionManager({
      dataDir: createTempDataDir("palmo-hints-"), env: {},
      sessionFactory: async () => ({
        serial: "PIX-001", isOpen: true, tap, swipe: vi.fn(), type: vi.fn(), key: vi.fn(), close: vi.fn(),
      }),
    });
    return { tap, manager };
  }

  it.each([false, true])("uses only unambiguous guard rotation without a tree (conflict=%s)", async conflict => {
    const { transport, state } = makeDevice({
      ...withRotation(HOME, 1),
      activities: HOME.activities + (conflict ? "  mCurrentRotation=2\n" : ""),
    });
    const { tap, manager } = displaySession();
    try {
      await manager.getSession(transport, "PIX-001");
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "tap", x: 5, y: 6 }], driver: "scrcpy", scrcpyManager: manager,
      });
      expect(state.reads).toBe(0);
      if (conflict) expect(tap).toHaveBeenCalledWith(5, 6);
      else expect(tap).toHaveBeenCalledWith(5, 6, { rotation: 1 });
    } finally {
      await manager.closeAll();
    }
  });

  it("prefers the latest rotated tree and replaces it on ref revalidation", async () => {
    const landscape = { ...HOME, xml: HOME_XML.replace('rotation="0"', 'rotation="1"') };
    const { transport } = makeDevice(HOME, { onCat: read => read === 1 ? landscape : HOME });
    const { tap, manager } = displaySession();
    try {
      await manager.getSession(transport, "PIX-001");
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "waitSettle", timeoutMs: 0 }, { type: "tapText", text: "Busca" },
          { type: "tap", ref: "e1" }],
        driver: "scrcpy", scrcpyManager: manager, guardOptions: { mode: "open" }, sleep: noSleep,
      });
      expect(tap).toHaveBeenNthCalledWith(1, 520, 560, { rotation: 1 });
      expect(tap).toHaveBeenNthCalledWith(2, 520, 560, { rotation: 0 });
    } finally {
      await manager.closeAll();
    }
  });

  it("passes rotated display dimensions and the subsequent live rotation to scrcpy", async () => {
    const { transport, state } = makeDevice({ ...HOME, xml: '<hierarchy rotation="1"></hierarchy>' },
      { wmSize: "Override size: 720x1280" });
    const swipe = vi.fn(async () => { state.screen = HOME; });
    const tap = vi.fn(async () => undefined);
    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDataDir("palmo-display-"), env: {},
      sessionFactory: async () => ({
        serial: "PIX-001", isOpen: true, tap, swipe, type: vi.fn(), key: vi.fn(), close: vi.fn(),
      }),
    });
    try {
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }],
        driver: "scrcpy", scrcpyManager, guardOptions: { mode: "open" }, sleep: noSleep,
      });
      expect(swipe).toHaveBeenCalledWith(640, 540, 640, 180, 300, { width: 1280, height: 720, rotation: 1 });
      expect(tap).toHaveBeenCalledWith(520, 560, { rotation: 0 });
      expect(state.guardChecks).toBe(0);

      state.screen = { ...SEARCH, xml: SEARCH_XML.replace('rotation="0"', 'rotation="3"') };
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "type", ref: "e1", text: "test" },
          { type: "swipe", x1: 30, y1: 40, x2: 30, y2: 10, durationMs: 150 }],
        driver: "scrcpy", scrcpyManager, guardOptions: { mode: "open" }, sleep: noSleep,
      });
      expect(tap).toHaveBeenLastCalledWith(520, 170, { rotation: 3 });
      expect(swipe).toHaveBeenLastCalledWith(30, 40, 30, 10, 150, { rotation: 3 });
    } finally {
      await scrcpyManager.closeAll();
    }
  });

  it("uses the rotated display override when the snapshot has no bounds", async () => {
    const { transport, inputs } = makeDevice({ ...HOME, xml: '<hierarchy rotation="1"></hierarchy>' },
      { onInput: () => HOME, wmSize: "Physical size: 900x1600\nOverride size: 720x1280" });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca" }], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'swipe' '640' '540' '640' '180' '300'"]);
  });

  it.each(["com.android.systemui:id/clock", ""])("ignores status clock ticks (%s) and reuses post-flight checks", async id => {
    const screen = (tick: number) => ({ ...HOME, xml: HOME_XML.replace("</hierarchy>",
      `<node text="12:0${tick}" class="TextView" resource-id="${id}" bounds="[0,0][100,50]" /></hierarchy>`) });
    const { transport, inputs, state } = makeDevice(screen(0), { onCat: read => screen(read) });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "missing" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND" });
    expect(inputs).toHaveLength(2);
    expect(state.reads).toBe(5);
    expect(state.guardChecks).toBe(1 + 2 * state.reads);
  });

  it("caps stabilization pauses at timeoutMs even for a moving target", async () => {
    const { transport, inputs, state } = makeDevice(RESULTS);
    let elapsed = 0;
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }], timeoutMs: 170,
      sleep: async ms => {
        elapsed += ms;
        state.screen = { ...HOME, xml: HOME_XML.replace("620]", (620 + elapsed) + "]") };
      },
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(elapsed).toBe(170);
    expect(inputs).toHaveLength(1);
  });

  it.each([
    { shift: 400, label: "Email" }, { shift: 400, label: "" },
    { shift: -400, label: "Email" }, { shift: -400, label: "" },
  ])("rejects a scrolled form with unchanged field count (shift=$shift, label='$label')", async ({ shift, label }) => {
    const positions = shift > 0 ? [100, 500] : [100, 500, 900];
    const form = (offset: number) => {
      const trigger = HOME_XML.replace("[40,500][1000,620]", `[40,${500 + offset}][1000,${620 + offset}]`);
      const fields = positions.map(y =>
        `<node text="${label}" class="android.widget.EditText" editable="true" focused="${y === 500 - shift + offset}" bounds="[40,${y}][1000,${y + 120}]" />`);
      return { ...HOME, xml: trigger.replace("</hierarchy>", fields.join("") + "</hierarchy>") };
    };
    const { transport, inputs } = makeDevice(form(0), { onInput: () => form(shift) });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", textMatch: "Busca", text: "secret" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
    expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
  });

  it.each(["textMatch", "ref"] as const)("rejects repeated row triggers after scrolling (%s)", async mode => {
    const trigger = mode === "ref" ? 'class="android.widget.LinearLayout"' :
      'class="android.widget.Button" text="Contato"';
    const row = (y: number, focused: boolean) => {
      const bounds = `[40,${y}][1000,${y + 120}]`;
      return `<node ${trigger} clickable="true" bounds="${bounds}">
        <node class="android.widget.EditText" text="Email" editable="true" focused="${focused}" bounds="${bounds}" />
      </node>`;
    };
    // The second row moves under the tap and keeps focus while a new row enters below it.
    const form = (scrolled: boolean) => ({
      ...HOME, xml: `<hierarchy rotation="0">${row(100, scrolled)}${row(500, !scrolled)}</hierarchy>`,
    });
    const { transport, inputs } = makeDevice(form(false), { onInput: () => form(true) });
    const target = mode === "ref" ? { ref: "e1" } : { textMatch: "Contato" };
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", ...target, text: "secret" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
    expect(inputs).toEqual(["'input' 'tap' '520' '160'"]);
  });

  it.each([
    { mode: "textMatch", label: "", before: 2, after: 2 },
    { mode: "ref", label: "", before: 2, after: 2 },
    { mode: "textMatch", label: "Email", before: 1, after: 2 },
    { mode: "textMatch", label: "Email", before: 2, after: 1 },
  ])("requires unique row triggers ($mode, $before -> $after)", async ({ mode, label, before, after }) => {
    const trigger = mode === "ref" ? 'class="android.widget.LinearLayout"' :
      'class="android.widget.Button" text="Contato"';
    const row = (y: number, focused: boolean, matches: boolean) => {
      const bounds = `[40,${y}][1000,${y + 120}]`;
      const attributes = matches ? trigger : 'class="android.widget.Button" text="Outro"';
      return `<node ${attributes} clickable="true" bounds="${bounds}">
        <node class="android.widget.EditText" resource-id="" text="${label}" content-desc=""
          editable="true" focused="${focused}" bounds="${bounds}" />
      </node>`;
    };
    const form = (count: number, scrolled: boolean) => ({
      ...HOME,
      xml: `<hierarchy rotation="0">${row(100, scrolled, true)}${row(500, !scrolled, count === 2)}</hierarchy>`,
    });
    const { transport, inputs } = makeDevice(form(before, false), { onInput: () => form(after, true) });
    const target = mode === "ref" ? { ref: "e1" } : { textMatch: "Contato" };
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", ...target, text: "secret" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
    expect(inputs).toEqual(["'input' 'tap' '520' '160'"]);
  });

  it.each(['text="Outro"', 'text="Busca" content-desc="Outro"'])(
    "rejects a replacement trigger at the same coordinates (%s)", async replacement => {
      const form = (after: boolean) => ({
        ...HOME,
        xml: HOME_XML.replace('text="Busca"', after ? replacement : 'text="Busca"').replace("</hierarchy>", `
          <node class="android.widget.EditText" editable="true" focused="${!after}" bounds="[40,100][1000,220]" />
          <node class="android.widget.EditText" editable="true" focused="${after}" bounds="[40,500][1000,620]" />
        </hierarchy>`),
      });
      const { transport, inputs } = makeDevice(form(false), { onInput: () => form(true) });
      await expect(runUiActions(transport, "PIX-001", {
        actions: [{ type: "typeInto", textMatch: "Busca", text: "secret" }], sleep: noSleep,
      })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
      expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
    },
  );

  it.each(["inserted", "before overlap", "after overlap", "original label", "old label", "third focused",
    "moved target", "missing old position", "two focused", "candidate outside tap"])(
    "refuses ambiguous anonymous Email fields (%s)", async scenario => {
      const field = (y: number, focused = false, text = "Email", height = 120) =>
        `<node text="${text}" class="android.widget.EditText" editable="true" focused="${focused}" bounds="[40,${y}][1000,${y + height}]" />`;
      const form = (...fields: string[]) => ({ ...HOME, xml: HOME_XML.replace("</hierarchy>", fields.join("") + "</hierarchy>") });
      const outside = scenario === "candidate outside tap";
      const before = form(field(100, true),
        outside ? field(550, false, "Email", 20) :
          field(500, false, scenario === "original label" ? "Other" : "Email", scenario === "moved target" ? 300 : 120),
        scenario === "before overlap" ? field(505, false, "Other") : "",
        scenario === "original label" || scenario === "third focused" ? field(900) : "");
      const after = form(field(scenario === "missing old position" ? 300 : 100,
        scenario === "two focused", scenario === "old label" ? "Other" : "Email"),
        outside ? field(565, true, "Email", 20) + field(550, false, "Other", 20) : field(500, true),
        scenario === "after overlap" ? field(505, false, "Other") : "",
        scenario === "third focused" ? field(900, true) :
          scenario === "inserted" || scenario === "old label" ? field(900) : "");
      // By text, a partially overlapping input is refused before the tap; a ref still reaches the focus check.
      const target = scenario === "before overlap" ? { ref: "e1" } : { textMatch: "Busca" };
      const { transport, inputs } = makeDevice(before, { onInput: () => after });
      await expect(runUiActions(transport, "PIX-001", {
        actions: [{ type: "typeInto", ...target, text: "secret" }], sleep: noSleep,
      })).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
      expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
    },
  );

  it.each(["distinct", "overlap", "single", "placeholder", "ambiguous"] as const)("checks anonymous focus geometry (%s)", async scenario => {
    const label = scenario === "placeholder" || scenario === "ambiguous" ? "Email" : "";
    const field = (y: number, focused: boolean) =>
      `<node text="${label}" class="android.widget.EditText" editable="true" focused="${focused}" bounds="[40,${y}][1000,${y + 120}]" />`;
    const form = (after: boolean) => ({ ...HOME, xml: HOME_XML.replace("</hierarchy>",
      (scenario === "single" ? "" : field(100, !after)) + field(500, after || scenario === "single") +
      (scenario === "overlap" || scenario === "ambiguous" ? field(505, false) : "") + "</hierarchy>") });
    const { transport, inputs } = makeDevice(form(false), { onInput: () => form(true) });
    const target = scenario === "overlap" || scenario === "ambiguous" ? { ref: "e1" } : { textMatch: "Busca" };
    const run = runUiActions(transport, "PIX-001", {
      actions: [{ type: "typeInto", ...target, text: "hello" }], sleep: noSleep,
    });
    if (scenario === "distinct" || scenario === "placeholder") {
      await run;
      expect(inputs.at(-1)).toContain("hello");
    } else {
      await expect(run).rejects.toMatchObject({ code: "UI_ACTION_FAILED" });
      expect(inputs).toHaveLength(1);
    }
  });

  it.each([" keycode_back ", "Enter", "SEARCH", "HOME", 66, 4, 3, 84])(
    "settles by default after navigation key %s", async (key) => {
      const { transport, state } = makeDevice(HOME);
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "key", key }], thenSnapshot: true, sleep: noSleep,
      });
      expect(state.reads).toBe(2);
    },
  );

  it("skips implicit settle for typing and explicit zero for taps", async () => {
    const { transport, state } = makeDevice(HOME);
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "type", text: "abc" }], thenSnapshot: true, sleep: noSleep,
    });
    expect(state.reads).toBe(1);
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tap", x: 2, y: 3 }], thenSnapshot: true, settleTimeoutMs: 0, sleep: noSleep,
    });
    expect(state.reads).toBe(2);
  });

  it("validates compound actions, including exclusive tap selectors", () => {
    for (const fields of [{}, { ref: "e1", text: "A" }, { text: " " }, { ref: "e0" },
      { text: "A", waitForText: " " }, { text: "A", timeoutMs: 199 }, { text: "A", index: 101 }]) {
      expect(UiActionSchema.safeParse({ type: "tapAndWaitChange", ...fields }).success).toBe(false);
    }
    for (const fields of [{ text: " " }, { maxSwipes: 16 }, { swipeDurationMs: 0 }, { direction: "x" }]) {
      expect(UiActionSchema.safeParse({ type: "scrollToText", text: "A", ...fields }).success).toBe(false);
    }
    expect(UiActionSchema.parse({ type: "scrollToText", text: " A " })).toMatchObject({
      text: "A", direction: "down", maxSwipes: 6, swipeDurationMs: 300, tapOnFound: false, exact: false,
    });
  });

  it("finds visible text without scrolling or tapping", async () => {
    const { transport, inputs, state } = makeDevice(HOME);
    await runUiActions(transport, "PIX-001", { actions: [{ type: "scrollToText", text: "bus" }] });
    expect(inputs).toEqual([]);
    expect(state.reads).toBe(1);
  });

  it.each([
    ["down", "'500' '800' '500' '400'"],
    ["up", "'500' '400' '500' '800'"],
    ["right", "'700' '600' '300' '600'"],
    ["left", "'300' '600' '700' '600'"],
  ] as const)("scrolls %s in the largest container and taps after two swipes", async (direction, coords) => {
    const list = { ...HOME, xml: `<hierarchy rotation="0">
      <node class="android.widget.ListView" scrollable="true" bounds="[100,200][900,1000]" />
      <node class="android.widget.ListView" scrollable="true" bounds="[0,0][100,100]" />
    </hierarchy>` };
    let count = 0;
    const { transport, inputs } = makeDevice(list, { onInput: () => ++count === 2 ? HOME : undefined });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", direction, tapOnFound: true, maxSwipes: 2 }],
      sleep: noSleep,
    });
    const swipe = "'input' 'swipe' " + coords + " '300'";
    expect(inputs).toEqual([swipe, swipe, "'input' 'tap' '520' '560'"]);
    expect(result.executedCount).toBe(1);
  });

  it("stops after two unchanged swipes", async () => {
    const { transport, inputs, state } = makeDevice(HOME);
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "missing" }], sleep: noSleep,
    })).rejects.toMatchObject({ code: "ELEMENT_NOT_FOUND", retryable: false });
    expect(inputs).toHaveLength(2);
    expect(state.reads).toBe(5);
  });

  it("compares two post-swipe captures even when each dump takes 1000 ms", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { transport, inputs, state } = makeDevice(RESULTS, {
        onInput: () => HOME,
        onCat: () => {
          vi.setSystemTime(Date.now() + 1000);
          return undefined;
        },
      });
      const result = await runUiActions(transport, "PIX-001", {
        actions: [{ type: "scrollToText", text: "Busca", maxSwipes: 1 }],
      });
      expect(result.executedCount).toBe(1);
      expect(state.reads).toBe(3);
      expect(inputs).toEqual([expect.stringContaining("'swipe'")]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues past a changing counter when the target is still absent", async () => {
    let swipes = 0;
    const { transport, inputs, state } = makeDevice(RESULTS, {
      onInput: () => ++swipes === 2 ? HOME : RESULTS,
      onCat: read => swipes === 1
        ? { ...RESULTS, xml: RESULTS_XML.replace("Big Mac", String(read)) }
        : undefined,
    });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", maxSwipes: 2 }], sleep: noSleep,
    });
    expect(result.executedCount).toBe(1);
    expect(state.reads).toBe(1 + 6 + 2);
    expect(inputs).toEqual([expect.stringContaining("'swipe'"), expect.stringContaining("'swipe'")]);
  });

  it("does not attribute a later step failure to a completed tapAndWaitChange", async () => {
    const { transport, inputs } = makeDevice(HOME, { onInput: () => RESULTS });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", text: "Busca" }, { type: "tapText", text: "missing" }],
      sleep: noSleep,
    })).rejects.toMatchObject({
      code: "ELEMENT_NOT_FOUND", retryable: true, message: expect.not.stringContaining("The tap was sent"),
    });
    expect(inputs).toHaveLength(1);
  });

  it.each([true, false])("only taps stable scroll targets (stabilizes=%s)", async stable => {
    const list = { ...HOME, xml: '<hierarchy rotation="0"><node class="ListView" scrollable="true" bounds="[-500,-800][900,1000]" /></hierarchy>' };
    const { transport, inputs, state } = makeDevice(list);
    let y = 500;
    const sleep = async () => {
      if (!stable || y > 300) y -= 50;
      state.screen = { ...HOME, xml: HOME_XML.replace("500]", y + "]").replace("620]", (y + 120) + "]") };
    };
    const run = runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }], sleep,
    });
    if (stable) await run;
    else await expect(run).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual(["'input' 'swipe' '450' '750' '450' '250' '300'",
      ...(stable ? ["'input' 'tap' '520' '360'"] : [])]);
  });

  it.each([
    ["waitSettle", undefined, 2], ["tapAndWaitChange", undefined, 4],
    ["waitSettle", 0, 2], ["waitSettle", 500, 2], ["waitSettle", 1000, 4],
  ] as const)("returns the guarded %s tree for thenSnapshot budget %s", async (type, budget, reads) => {
    const { transport, state } = makeDevice(HOME, { onInput: () => RESULTS });
    const snapshotCache = new UiSnapshotCache();
    const result = await runUiActions(transport, "PIX-001", {
      actions: [type === "waitSettle" ? { type, timeoutMs: 500 } : { type, ref: "e1" }],
      thenSnapshot: true, sleep: noSleep, snapshotCache,
      ...(budget !== undefined ? { settleTimeoutMs: budget } : {}),
    });
    expect(state.reads).toBe(reads);
    expect(result.snapshot?.elements[0]?.text).toBe(type === "waitSettle" ? "Busca" : "Resultado Big Mac");
    expect(snapshotCache.get("PIX-001")?.snapshot).toEqual(result.snapshot);
  });

  it.each([undefined, 0, 100])("only retries an unready final tree for a positive explicit budget (%s)", async budget => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    onTestFinished(() => { clock.mockRestore(); });
    const splash = { ...HOME, xml: '<hierarchy rotation="0"></hierarchy>' };
    const { transport, state } = makeDevice(splash, { onCat: read => read === 2 ? RESULTS : undefined });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "waitSettle", timeoutMs: 100 }], sleep: noSleep, thenSnapshot: true,
      ...(budget !== undefined ? { settleTimeoutMs: budget } : {}),
    });
    expect(state.reads).toBe(budget ? 4 : 2);
    expect(result.snapshot?.elements.map(el => el.text)).toEqual(budget ? ["Resultado Big Mac"] : []);
  });

  it.each([true, false])("honors automatic settling after tapText and a short wait (ready=%s)", async ready => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    onTestFinished(() => { clock.mockRestore(); });
    const splash = { ...HOME, xml: '<hierarchy rotation="0"></hierarchy>' };
    const { transport, state } = makeDevice(HOME, {
      onInput: () => ready ? RESULTS : splash,
      // The short wait polls at 120, 290 and 300 ms. Only the next capture sees the result.
      onCat: read => read === 5 ? RESULTS : undefined,
    });
    const snapshotCache = new UiSnapshotCache();
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapText", text: "Busca" }, { type: "waitSettle", timeoutMs: 300 }],
      thenSnapshot: true, sleep: noSleep, snapshotCache,
    });
    expect(result.snapshot?.elements[0]?.text).toBe("Resultado Big Mac");
    expect(snapshotCache.get("PIX-001")?.snapshot).toEqual(result.snapshot);
    expect(state.reads).toBe(ready ? 3 : 7);
  });

  it("recaptures for thenSnapshot after a failed settle poll", async () => {
    const { transport, state } = makeDevice(HOME, { onCat: read => {
      if (read === 2) throw new PalmoError({ code: "UI_DUMP_FAILED", retryable: true, message: "poll failed" });
      return undefined;
    } });
    const sleep = async () => { state.screen = RESULTS; };
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "waitSettle" }], thenSnapshot: true, settleTimeoutMs: 0, sleep,
    });
    expect(state.reads).toBe(3);
    expect(result.snapshot?.elements[0]?.text).toBe("Resultado Big Mac");
  });

  it.each([false, true])("resamples a guarded mid-read ref transition and retires refs (next ref=%s)", async next => {
    const { transport, inputs, state } = makeDevice(HOME, {
      onCat: read => read === 2 ? OTHER_APP : undefined,
    });
    const run = runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", ref: "e1" }, ...(next ? [{ type: "tap", ref: "e1" }] : [])],
      sleep: noSleep, thenSnapshot: true,
    });
    if (next) await expect(run).rejects.toMatchObject({ code: "STALE_UI_STATE", message: expect.stringContaining("step 2") });
    else expect((await run).snapshot?.elements[0]?.text).toBe("Buscar itens");
    expect(inputs).toHaveLength(1);
    expect(state.reads).toBeGreaterThan(2);
  });

  it.each(["hash", "overlay", "rotation"])("rejects unauthorized package drift during post-tap capture without retry (%s)", async scenario => {
    const overlay = [
      "  Window #1 Window{778 u0 Overlay}:",
      "    mOwnerUid=10999 package=com.example.overlay",
      "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
      "    mAttrs={(0,0)(fillxfill) ty=APPLICATION_OVERLAY fl=0x800108}",
    ].join("\n");
    const target = scenario === "overlay" ? { ...OTHER_APP, windows: OTHER_APP.windows + overlay }
      : scenario === "rotation" ? withRotation(OTHER_APP, 1) : OTHER_APP;
    const { transport, inputs, state } = makeDevice(HOME, {
      onCat: read => read === 2 ? target : undefined,
    });
    await expect(runUiActions(transport, "PIX-001", {
      ...(scenario === "hash" ? { expectedStateHash: parseUiHierarchyXml(HOME_XML).stateHash } : {}),
      actions: [{ type: "tapAndWaitChange", ref: "e1" }], sleep: noSleep,
    })).rejects.toMatchObject({
      code: "STALE_UI_STATE", retryable: false, message: expect.stringContaining("The tap was sent"),
    });
    expect(inputs).toHaveLength(1);
    expect(state.reads).toBe(2);
  });

  it.each(["activity", "dump", "settle", "timeout"])("retries post-tap %s without another tap", async scenario => {
    const { transport, inputs, state } = makeDevice(HOME, {
      onInput: () => RESULTS,
      onCat: read => {
        if (scenario === "activity" && read === 2) return { ...SEARCH, xml: RESULTS_XML };
        if (scenario !== "activity" && read === (scenario === "settle" ? 3 : 2)) {
          const code = scenario === "timeout" ? "ADB_TIMEOUT" : "UI_DUMP_FAILED";
          throw new PalmoError({ code, retryable: true, message: "read failed" });
        }
        return undefined;
      },
    });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", text: "Busca" }], sleep: noSleep,
    });
    expect(inputs).toHaveLength(1);
    expect(state.reads).toBeGreaterThanOrEqual(5);
  });

  it.each([{ ref: "e1" }, { text: "Busca" }])("taps %o and settles the changed tree", async selector => {
    const { transport, inputs, state } = makeDevice(HOME, { onInput: () => RESULTS });
    const result = await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", ...selector }], sleep: noSleep,
    });
    expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
    expect(state.reads).toBeGreaterThanOrEqual(4);
    expect(result.steps).toMatchObject([{ type: "tapAndWaitChange", ref: "e1" }]);
  });

  it("waits through intermediate changes for requested text", async () => {
    const { transport, state } = makeDevice(HOME, { onInput: () => OTHER_APP });
    const sleep = vi.fn(async () => { state.screen = { ...OTHER_APP, xml: RESULTS_XML }; });
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "tapAndWaitChange", text: "Busca", waitForText: "Big Mac" }], sleep,
    });
    expect(sleep.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it.each([undefined, "missing", "Busca"])("times out without the requested change (%s)", async waitForText => {
    const { transport, inputs } = makeDevice(HOME, { onInput: () => waitForText === "missing" ? RESULTS : HOME });
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "wait", ms: 0 }, { type: "tapAndWaitChange", text: "Busca", timeoutMs: 200, waitForText }],
      sleep: noSleep,
    })).rejects.toMatchObject({ code: "UI_ACTION_FAILED", retryable: false, message: expect.stringMatching(/after 1 executed.*The tap was sent/) });
    expect(inputs).toHaveLength(1);
  });

  it.each([
    [{ type: "tapText", text: "Busca" }, { type: "waitSettle" }],
    [{ type: "scrollToText", text: "missing" }],
    [{ type: "tapAndWaitChange", text: "Busca" }],
  ] as const)("aborts immediately on blocked screen after input %j", async (...actions) => {
    const { transport, inputs, state } = makeDevice(HOME, {
      onInput: () => ({ ...HOME, windows: FLAG_SECURE_WINDOWS_DUMP }),
    });
    await expect(runUiActions(transport, "PIX-001", { actions, sleep: noSleep }))
      .rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(inputs).toHaveLength(1);
    expect(state.reads).toBe(1);
  });

  it("validates the waitSettle schema strictly", () => {
    const valid = [
      { type: "waitSettle" },
      { type: "waitSettle", quietMs: 50, timeoutMs: 0 },
      { type: "waitSettle", quietMs: 1_000, timeoutMs: 10_000 },
    ];
    const invalid = [
      { type: "waitSettle", quietMs: 49 },
      { type: "waitSettle", quietMs: 1_001 },
      { type: "waitSettle", quietMs: 80.5 },
      { type: "waitSettle", timeoutMs: -1 },
      { type: "waitSettle", timeoutMs: 10_001 },
      { type: "waitSettle", ms: 100 },
    ];
    for (const action of valid) {
      expect(UiActionSchema.safeParse(action).success).toBe(true);
      expect(UiActionBatchSchema.safeParse([action]).success).toBe(true);
    }
    for (const action of invalid) {
      expect(UiActionSchema.safeParse(action).success).toBe(false);
    }
  });

  it.each([
    { type: "tap", x: 100, y: 200 },
    { type: "tap", ref: "e1" },
    { type: "swipe", x1: 100, y1: 200, x2: 100, y2: 400, durationMs: 200 },
    { type: "tapText", text: "Busca" },
  ] as const)("keeps exact targets pinned across waitSettle ($type)", async action => {
    const { transport, state, inputs } = makeDevice(HOME);
    const result = runUiActions(transport, "PIX-001", {
      actions: [{ type: "waitSettle" }, action],
      sleep: async () => { state.screen = { ...SEARCH, xml: HOME_XML }; },
    });
    if (action.type === "tapText") {
      await expect(result).resolves.toMatchObject({ executedCount: 2 });
      expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
    } else {
      await expect(result).rejects.toMatchObject({ code: "STALE_UI_STATE" });
      expect(inputs).toEqual([]);
    }
  });

  it("runs a multi-screen same-package batch in one call", async () => {
    const { transport, inputs } = makeDevice(HOME, {
      onInput: (cmd) =>
        cmd.includes("'ENTER'") ? RESULTS : cmd === "'input' 'tap' '520' '560'" ? SEARCH : undefined,
    });

    const res = await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "tapText", text: "Busca" },
        { type: "waitSettle" },
        { type: "typeInto", textMatch: "Buscar itens", text: "Big Mac", submit: true },
        { type: "waitSettle" },
      ],
      expectedStateHash: parseUiHierarchyXml(HOME_XML).stateHash,
      thenSnapshot: true,
      sleep: noSleep,
    });

    expect(res.steps.map((step) => step.type)).toEqual([
      "tapText",
      "waitSettle",
      "typeInto",
      "waitSettle",
    ]);
    expect(res.steps[1]).toEqual({ index: 1, type: "waitSettle", waitMs: expect.any(Number) });
    expect(inputs).toEqual([
      "'input' 'tap' '520' '560'",
      "'input' 'tap' '520' '170'",
      "'input' 'text' 'Big%sMac'",
      "'input' 'keyevent' 'ENTER'",
    ]);
    expect(res.snapshot?.elements[0]?.text).toBe("Resultado Big Mac");
  });

  it.each([
    ["waitSettle", { type: "waitSettle" as const }],
    ["tapText", { type: "tapText" as const, text: "Buscar itens" }],
    ["typeInto", { type: "typeInto" as const, textMatch: "Buscar itens", text: "x" }],
    ["waitForText", { type: "waitForText" as const, text: "Buscar itens" }],
  ])("pins %s across packages with expectedStateHash", async (_name, action) => {
    const { transport, inputs } = makeDevice(HOME, { onInput: () => OTHER_APP });
    await expect(
      runUiActions(transport, "PIX-001", {
        actions: [{ type: "tapText", text: "Busca" }, action],
        expectedStateHash: parseUiHierarchyXml(HOME_XML).stateHash,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE", retryable: true });
    expect(inputs).toHaveLength(1);
  });

  it.each(["waitSettle", "waitForText"] as const)(
    "aborts %s with STALE_UI_STATE on rotation or context change during capture",
    async (type) => {
      const action =
        type === "waitSettle"
          ? { type, timeoutMs: 0 }
          : { type, text: "Buscar itens", timeoutMs: 200 };

      const rotated = makeDevice(withRotation(HOME, 0), {
        onInput: () => withRotation(SEARCH, 1),
      });
      await expect(
        runUiActions(rotated.transport, "PIX-001", {
          actions: [{ type: "tapText", text: "Busca" }, action],
          sleep: noSleep,
        }),
      ).rejects.toMatchObject({ code: "STALE_UI_STATE", message: expect.stringContaining("before step 2") });

      // Same package on both sides, but the capture itself straddles the transition.
      const straddled = makeDevice(HOME, { onCat: () => SEARCH });
      await expect(
        runUiActions(straddled.transport, "PIX-001", { actions: [action], sleep: noSleep }),
      ).rejects.toMatchObject({
        code: "STALE_UI_STATE",
        message: expect.stringContaining("during live snapshot capture"),
      });
    },
  );

  it.each([
    ["FLAG_SECURE", { ...HOME, windows: FLAG_SECURE_WINDOWS_DUMP }],
    ["sensitive app", { ...HOME, activities: SENSITIVE_ACTIVITIES_DUMP }],
    ["KEYGUARD_ACTIVE", { ...HOME, activities: KEYGUARD_ACTIVITIES_DUMP }],
  ])("propagates POLICY_BLOCKED (%s) that appears during waitSettle", async (_name, blocked) => {
    const sleeps: number[] = [];
    const { transport, inputs } = makeDevice(HOME, { onCat: () => blocked });
    await expect(
      runUiActions(transport, "PIX-001", {
        actions: [{ type: "waitSettle" }, { type: "tapText", text: "Busca" }],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(sleeps).toEqual([]);
    expect(inputs).toEqual([]);
  });

  const settledHome = async () => ({
      ok: true as const,
      op: "wait_settle" as const,
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 1,
      settled: true,
      timedOut: false,
      eventsEnabled: true,
      elapsedMs: 90,
      nodes: [
        {
          class: "android.widget.Button",
          text: "Busca",
          contentDesc: "",
          resourceId: "",
          bounds: [40, 500, 1000, 620] as const,
          clickable: true,
          scrollable: false,
          focused: false,
          enabled: true,
          password: false,
          checkable: false,
          checked: false,
        },
      ],
    });

  it.each([300, 300.5, 1500])("uses a single event-driven capture after a swipe (timeout %s)", async timeoutMs => {
    const waitSettle = vi.fn(settledHome);
    const captureTree = vi.fn(async () => { throw new Error("initial XML fallback"); });
    const uiDaemonManager = { isAvailable: async () => true, waitSettle, captureTree } as unknown as UiDaemonManager;
    const { transport, inputs, state } = makeDevice(RESULTS);
    const sleep = vi.fn(noSleep);
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true, maxSwipes: 1 }],
      uiDaemonManager, timeoutMs, sleep,
    });
    expect(waitSettle).toHaveBeenCalledExactlyOnceWith(transport, "PIX-001", {
      timeoutMs: Math.floor(Math.min(timeoutMs, 600)), quietMs: 120, includeInvisible: false,
      rpcTimeoutMs: Math.floor(Math.min(timeoutMs, 600)) + 2000,
    });
    expect(captureTree).toHaveBeenCalledTimes(1);
    expect(state.reads).toBe(1);
    expect(inputs[1]).toBe("'input' 'tap' '520' '560'");
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    { timedOut: true, settled: true, eventsEnabled: true },
    { timedOut: false, settled: false, eventsEnabled: false },
  ])("never taps a moving target after an unconfirmed settle %j", async flags => {
    const { transport, inputs, state } = makeDevice(RESULTS);
    const waitSettle = vi.fn(async () => ({ ...await settledHome(), ...flags }));
    const uiDaemonManager = {
      isAvailable: async () => true, waitSettle,
      captureTree: async () => { throw new Error("use XML"); },
    } as unknown as UiDaemonManager;
    let y = 500;
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }],
      uiDaemonManager, timeoutMs: 300, sleep: async () => {
        y -= 50;
        state.screen = { ...HOME, xml: HOME_XML.replace("500]", y + "]").replace("620]", (y + 120) + "]") };
      },
    })).rejects.toMatchObject({ code: "STALE_UI_STATE", details: { reason: "target_shifted" } });
    expect(waitSettle).toHaveBeenCalledOnce();
    expect(inputs).toEqual([expect.stringContaining("'swipe'")]);
  });

  it("rejects a package switch during event-driven scroll before tapping", async () => {
    const { transport, inputs, state } = makeDevice(RESULTS);
    const uiDaemonManager = {
      isAvailable: async () => true,
      captureTree: async () => { throw new Error("initial XML fallback"); },
      waitSettle: async () => {
        state.screen = OTHER_APP;
        return settledHome();
      },
    } as unknown as UiDaemonManager;
    await expect(runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }],
      uiDaemonManager, sleep: noSleep,
    })).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual([expect.stringContaining("'swipe'")]);
  });

  it.each(["off", "unavailable", "failed"])("preserves scroll polling when daemon is %s", async mode => {
    const waitSettle = vi.fn(async () => { throw new Error("daemon disconnected"); });
    const uiDaemonManager = {
      isAvailable: async () => mode !== "unavailable", waitSettle,
      captureTree: async () => { throw new Error("use XML"); },
    } as unknown as UiDaemonManager;
    const { transport, inputs } = makeDevice(RESULTS, { onInput: () => HOME });
    const sleep = vi.fn(async (_ms: number) => undefined);
    await runUiActions(transport, "PIX-001", {
      actions: [{ type: "scrollToText", text: "Busca", tapOnFound: true }],
      uiDaemonManager, uiDaemonMode: mode === "off" ? "off" : "auto", sleep,
    });
    expect(waitSettle).toHaveBeenCalledTimes(mode === "failed" ? 1 : 0);
    expect(sleep.mock.calls.slice(-2)).toEqual([[120], [120]]);
    if (mode !== "failed") expect(sleep).toHaveBeenCalledTimes(2);
    expect(inputs[1]).toBe("'input' 'tap' '520' '560'");
  });

  it("passes settle parameters to UiDaemon and reuses its capture for the next semantic step", async () => {
    const waitSettle = vi.fn(settledHome);
    const captureTree = vi.fn(async () => {
      throw new Error("the settled capture should be reused");
    });
    const uiDaemonManager = {
      isAvailable: vi.fn(async () => true),
      waitSettle,
      captureTree,
    } as unknown as UiDaemonManager;
    const { transport, state, inputs } = makeDevice(HOME);

    await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "waitSettle", quietMs: 90, timeoutMs: 700 },
        { type: "tapText", text: "Busca" },
      ],
      uiDaemonManager,
    });

    expect(waitSettle).toHaveBeenCalledExactlyOnceWith(
      transport,
      "PIX-001",
      expect.objectContaining({
        quietMs: 90,
        timeoutMs: 700,
        expectedPackage: "com.example.notes",
      }),
    );
    expect(captureTree).not.toHaveBeenCalled();
    expect(state.reads).toBe(0);
    // Batch start + waitSettle pre-flight + waitSettle post-flight.
    expect(state.guardChecks).toBe(3);
    expect(inputs).toEqual(["'input' 'tap' '520' '560'"]);
  });

  it("does not reuse a settled capture across an intermediate wait", async () => {
    const { transport, state } = makeDevice(HOME);
    await runUiActions(transport, "PIX-001", {
      actions: [
        { type: "waitSettle", timeoutMs: 0 },
        { type: "wait", ms: 10 },
        { type: "tapText", text: "Busca" },
      ],
      sleep: noSleep,
    });
    expect(state.reads).toBe(2);
  });

  it("keeps the live strict guard for coordinate taps right after waitSettle", async () => {
    const { transport, state, inputs } = makeDevice(HOME);
    const shell = transport.shell;
    const blockAfterSettle: AdbTransport = {
      ...transport,
      shell: async (serial, command, opts) => {
        // Checks: 1 = batch start, 2-3 = waitSettle pre/post-flight, 4 = tap guard.
        if (state.guardChecks === 3) {
          state.screen = SEARCH;
        }
        return shell(serial, command, opts);
      },
    };
    await expect(
      runUiActions(blockAfterSettle, "PIX-001", {
        actions: [
          { type: "waitSettle", timeoutMs: 0 },
          { type: "tap", x: 10, y: 20 },
        ],
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: "STALE_UI_STATE" });
    expect(inputs).toEqual([]);
  });

  it("falls back to adaptive polling when UiDaemon does not support wait_settle", async () => {
    const waitSettle = vi.fn(async () => {
      throw new PalmoError({
        code: "UI_DAEMON_UNSUPPORTED_OP",
        message: "UiDaemon v1 does not support wait_settle.",
        retryable: false,
      });
    });
    const uiDaemonManager = {
      isAvailable: vi.fn(async () => true),
      waitSettle,
      captureTree: vi.fn(async () => {
        throw new PalmoError({
          code: "UI_DAEMON_UNAVAILABLE",
          message: "tree unavailable",
          retryable: true,
        });
      }),
    } as unknown as UiDaemonManager;

    for (const manager of [uiDaemonManager, undefined]) {
      const sleeps: number[] = [];
      const { transport, state } = makeDevice(HOME);
      const res = await runUiActions(transport, "PIX-001", {
        actions: [{ type: "waitSettle" }],
        ...(manager !== undefined ? { uiDaemonManager: manager } : {}),
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(res.steps).toEqual([{ index: 0, type: "waitSettle", waitMs: expect.any(Number) }]);
      expect(state.reads).toBe(2);
      expect(sleeps).toEqual([100]);
    }
    expect(waitSettle).toHaveBeenCalledTimes(1);
  });

  it("pins hash and exact window context for waitSettle before any mutation when expectedStateHash is set", async () => {
    const expectedStateHash = parseUiHierarchyXml(HOME_XML).stateHash;
    const actions = [
      { type: "waitSettle" as const, timeoutMs: 0 },
      { type: "tapText" as const, text: "Busca" },
    ];

    const matching = makeDevice(HOME);
    const res = await runUiActions(matching.transport, "PIX-001", {
      actions,
      expectedStateHash,
      sleep: noSleep,
    });
    expect(res.executedCount).toBe(2);

    // Content diverges in the same window.
    const { transport, inputs, state } = makeDevice(HOME);
    const shell = transport.shell;
    const divergeContent: AdbTransport = {
      ...transport,
      shell: async (serial, command, opts) => {
        if (state.reads === 1 && state.guardChecks === 2) {
          state.screen = RESULTS;
        }
        return shell(serial, command, opts);
      },
    };
    await expect(
      runUiActions(divergeContent, "PIX-001", { actions, expectedStateHash, sleep: noSleep }),
    ).rejects.toMatchObject({
      code: "STALE_UI_STATE",
      message: expect.stringContaining("(waitSettle)"),
    });
    expect(inputs).toEqual([]);

    // Same content, but a different activity of the same package: no same-package relaxation.
    const moved = makeDevice(HOME);
    const movedShell = moved.transport.shell;
    const moveActivity: AdbTransport = {
      ...moved.transport,
      shell: async (serial, command, opts) => {
        const cmd = Array.isArray(command) ? command.join(" ") : String(command);
        if (moved.state.guardChecks === 2 && cmd.includes("dumpsys activity activities")) {
          moved.state.screen = { ...SEARCH, xml: HOME_XML };
        }
        return movedShell(serial, command, opts);
      },
    };
    await expect(
      runUiActions(moveActivity, "PIX-001", { actions, expectedStateHash, sleep: noSleep }),
    ).rejects.toMatchObject({
      code: "STALE_UI_STATE",
      message: expect.stringContaining("context changed before step 1 (waitSettle)"),
    });
    expect(moved.inputs).toEqual([]);
  });

  describe("ref self-healing and target failure taxonomy", () => {
    interface NodeOptions {
      readonly id?: string;
      readonly text?: string;
      readonly desc?: string;
      readonly cls?: string;
      readonly clickable?: boolean;
      readonly enabled?: boolean;
      readonly extra?: string;
    }
    const node = (bounds: string, o: NodeOptions = {}) =>
      `<node class="android.widget.${o.cls ?? "Button"}" resource-id="${o.id ?? ""}" text="${o.text ?? ""}" content-desc="${o.desc ?? ""}" clickable="${o.clickable ?? true}" enabled="${o.enabled ?? true}" ${o.extra ?? ""} bounds="${bounds}" />`;
    const screen = (nodes: readonly string[], rotation = 0): FakeScreen => ({
      ...HOME,
      xml: `<hierarchy rotation="${rotation}">${nodes.join("")}</hierarchy>`,
    });

    const OPEN = node("[0,0][200,100]", { id: "app:id/open", text: "Open" });
    const SAVE = { id: "app:id/save", text: "Private label" };
    const AT = "[100,400][300,500]";
    const MOVED = "[100,520][300,620]";
    const FIRST_TAP = "'input' 'tap' '100' '50'";
    const HEALED_TAP = "'input' 'tap' '200' '570'";

    const tapBoth = [{ type: "tap", ref: "e1" }, { type: "tap", ref: "e2" }] as const;

    /** Taps e1 (which swaps the screen) and then e2, returning the error and sent inputs. */
    async function failSecondTap(
      before: readonly string[],
      after: FakeScreen,
      options: Partial<Parameters<typeof runUiActions>[2]> = {},
    ): Promise<PalmoError> {
      const { transport, inputs } = makeDevice(screen(before), { onInput: () => after });
      const error: unknown = await runUiActions(transport, "PIX-001", {
        actions: [...tapBoth], sleep: noSleep, ...options,
      }).then(() => undefined, (reason: unknown) => reason);
      expect(inputs).toEqual([FIRST_TAP]);
      expect(error).toBeInstanceOf(PalmoError);
      expect((error as PalmoError).code).toBe("STALE_UI_STATE");
      expect((error as PalmoError).retryable).toBe(true);
      expect(JSON.stringify((error as PalmoError).details ?? {})).not.toMatch(/Private|PIX-001/);
      return error as PalmoError;
    }

    it.each([
      ["resourceId", { id: "app:id/save" }],
      ["text", { text: "Save" }],
      ["contentDesc", { desc: "Save" }],
      ["editable resourceId", { id: "app:id/q", cls: "EditText" }],
    ] as const)("recovers a unique target displaced by 120px (%s)", async (_label, target) => {
      const { transport, inputs } = makeDevice(screen([OPEN, node(AT, target)]), {
        onInput: () => screen([node("[0,110][1000,220]", { text: "Banner" }), OPEN, node(MOVED, target)]),
      });
      const result = await runUiActions(transport, "PIX-001", { actions: [...tapBoth] });
      expect(inputs).toEqual([FIRST_TAP, HEALED_TAP]);
      expect(result.steps[1]).toMatchObject({ ref: "e2", command: HEALED_TAP });
    });

    it("recovers a displaced field for type(ref) and typeInto(ref)", async () => {
      const field = (bounds: string, focused: boolean) =>
        node(bounds, { id: "app:id/q", cls: "EditText", extra: `focused="${focused}"` });
      for (const type of ["type", "typeInto"] as const) {
        let taps = 0;
        const { transport, inputs } = makeDevice(screen([OPEN, field(AT, false)]), {
          onInput: () => screen([OPEN, field(MOVED, ++taps > 1)]),
        });
        await runUiActions(transport, "PIX-001", {
          actions: [{ type: "tap", ref: "e1" }, { type, ref: "e2", text: "hello" }], sleep: noSleep,
        });
        expect(inputs).toEqual([FIRST_TAP, HEALED_TAP, "'input' 'text' 'hello'"]);
      }
    });

    it("keeps children that were already on top of the target from blocking recovery", async () => {
      const label = { cls: "TextView", text: "Label", clickable: false };
      const { transport, inputs } = makeDevice(screen([OPEN, node(AT, SAVE), node(AT, label)]), {
        onInput: () => screen([OPEN, node(MOVED, SAVE), node(MOVED, label)]),
      });
      await runUiActions(transport, "PIX-001", { actions: [...tapBoth] });
      expect(inputs).toEqual([FIRST_TAP, HEALED_TAP]);
    });

    it.each([
      ["two displaced twins", [node(AT, SAVE)], [node(MOVED, SAVE), node("[100,700][300,800]", SAVE)], 2],
      ["two twins within tolerance", [node(AT, SAVE)], [node("[100,390][300,490]", SAVE), node(AT, SAVE)], 2],
      ["survivor of two initial twins", [node(AT, SAVE), node("[100,700][300,800]", SAVE)], [node(MOVED, SAVE)], 1],
      ["anonymous target", [node(AT)], [node(MOVED)], 1],
      ["blank label only", [node(AT, { text: " " })], [node(MOVED, { text: " " })], 1],
      ["blank resourceId only", [node(AT, { id: " " })], [node(MOVED, { id: " " })], 1],
      ["size beyond tolerance", [node(AT, SAVE)], [node("[100,520][360,620]", SAVE)], 1],
      ["disabled and displaced", [node(AT, SAVE)], [node(MOVED, { ...SAVE, enabled: false })], 1],
      ["disabled in place", [node(AT, SAVE)], [node(AT, { ...SAVE, enabled: false })], 1],
      ["no longer clickable", [node(AT, SAVE)], [node(MOVED, { ...SAVE, clickable: false })], 1],
      ["displaced field with new text", [node(AT, { ...SAVE, cls: "EditText" })],
        [node(MOVED, { ...SAVE, cls: "EditText", text: "Private other" })], 1],
    ] as const)("fails closed as target_shifted: %s", async (_label, before, after, candidateCount) => {
      const error = await failSecondTap([OPEN, ...before], screen([OPEN, ...after]));
      expect(error.details).toEqual({
        reason: "target_shifted", ref: "e2", stepIndex: 1, actionType: "tap", candidateCount,
      });
    });

    it("does not recover from a truncated tree, where uniqueness cannot be proven", async () => {
      const error = await failSecondTap([OPEN, node(AT, SAVE)],
        screen([OPEN, node(MOVED, SAVE), node("[100,700][300,800]", SAVE)]), { maxNodes: 2 });
      expect(error.details).toMatchObject({ reason: "target_shifted" });
    });

    it("does not recover in open mode, where the window is not verified", async () => {
      const error = await failSecondTap([OPEN, node(AT, SAVE)], screen([OPEN, node(MOVED, SAVE)]),
        { guardOptions: { mode: "open" } });
      expect(error.details).toMatchObject({ reason: "target_shifted" });
    });

    it("never relaxes window, rotation, or package guards for a recoverable target", async () => {
      const before = [OPEN, node(AT, SAVE)];
      const moved = screen([OPEN, node(MOVED, SAVE)]);

      const drift = await failSecondTap(before, { ...SEARCH, xml: moved.xml });
      expect(drift.message).toContain("context changed");
      expect(drift.details).toBeUndefined();

      const rotated = await failSecondTap(before, screen([OPEN, node(MOVED, SAVE)], 1));
      expect(rotated.message).toContain("rotation changed");
      expect(rotated.details).toEqual({
        reason: "target_shifted", ref: "e2", stepIndex: 1, actionType: "tap",
      });

      const expired = await failSecondTap(before, { ...OTHER_APP, xml: moved.xml }, {
        actions: [{ type: "tapText", text: "Open" }, { type: "waitSettle" }, { type: "tap", ref: "e2" }],
      });
      expect(expired.message).toContain("refs expired after package change");
      expect(expired.details).toBeUndefined();
    });

    it("never relaxes expectedStateHash before the first mutation", async () => {
      const before = screen([OPEN, node(AT, SAVE)]);
      const { transport, state, inputs } = makeDevice(before);
      await expect(runUiActions(transport, "PIX-001", {
        actions: [{ type: "wait", ms: 1 }, { type: "tap", ref: "e2" }],
        expectedStateHash: parseUiHierarchyXml(before.xml).stateHash,
        sleep: async () => {
          state.screen = screen([OPEN, node(MOVED, SAVE)]);
        },
      })).rejects.toMatchObject({
        code: "STALE_UI_STATE", message: expect.stringContaining("UI state changed from"),
      });
      expect(inputs).toEqual([]);
    });

    it.each([
      ["target is gone", [], []],
      ["only a non-interactive label is there", [],
        [node(AT, { cls: "TextView", text: "Private", clickable: false })]],
      ["only its original container is there", [node("[0,300][1000,600]", { cls: "LinearLayout" })],
        [node("[0,300][1000,600]", { cls: "LinearLayout" })]],
    ] as const)("reports target_disappeared when %s", async (_label, siblings, after) => {
      const error = await failSecondTap([OPEN, node(AT, SAVE), ...siblings], screen([OPEN, ...after]));
      expect(error.details).toEqual({
        reason: "target_disappeared", ref: "e2", stepIndex: 1, actionType: "tap",
      });
    });

    it.each([
      ["a dialog replaces the target", [], AT],
      ["a dialog covers the displaced target", [node(MOVED, SAVE)], MOVED],
    ] as const)("reports target_occupied without screen text when %s", async (_label, target, bounds) => {
      const dialog = node(bounds, { id: "app:id/dialog", cls: "FrameLayout", text: "Private", desc: "Private" });
      const error = await failSecondTap([OPEN, node(AT, SAVE)], screen([OPEN, ...target, dialog]));
      expect(error.details).toEqual({
        reason: "target_occupied", ref: "e2", stepIndex: 1, actionType: "tap",
      });
    });

    it("refuses recovery under a non-clickable overlay", async () => {
      const error = await failSecondTap([OPEN, node(AT, SAVE)], screen([OPEN, node(MOVED, SAVE),
        node(MOVED, { cls: "TextView", text: "Private snackbar", clickable: false })]));
      expect(error.details).toMatchObject({ reason: "target_occupied" });
    });

    it.each([
      { type: "tap", ref: "e99" },
      { type: "tapText", text: "Private missing" },
      { type: "tapAndWaitChange", text: "Private missing" },
      { type: "scrollToText", text: "Private missing" },
      { type: "typeInto", textMatch: "Private missing", text: "Private typed" },
    ] as const)("reports target_disappeared with ELEMENT_NOT_FOUND for a missing $type target", async (action) => {
      const { transport } = makeDevice(HOME);
      const error: unknown = await runUiActions(transport, "PIX-001", {
        actions: [action], sleep: noSleep,
      }).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ code: "ELEMENT_NOT_FOUND" });
      expect((error as PalmoError).details).toEqual({
        reason: "target_disappeared", stepIndex: 0, actionType: action.type,
        ...("ref" in action ? { ref: action.ref } : {}),
      });
    });

    /** Taps e1 and then e2, expecting both taps to be sent. */
    async function secondTap(
      before: readonly string[],
      after: readonly string[],
      options: Partial<Parameters<typeof runUiActions>[2]> = {},
    ): Promise<string | undefined> {
      const { transport, inputs } = makeDevice(screen(before), { onInput: () => screen(after) });
      await runUiActions(transport, "PIX-001", { actions: [...tapBoth], ...options });
      expect(inputs).toHaveLength(2);
      return inputs[1];
    }

    it("recovers a unique target displaced by 300px", async () => {
      expect(await secondTap([OPEN, node(AT, SAVE)], [OPEN, node("[100,700][300,800]", SAVE)]))
        .toBe("'input' 'tap' '200' '750'");
    });

    it("accepts 24px without recovery and requires recovery from 25px", async () => {
      // Open mode never recovers, which isolates the plain center tolerance.
      const open = { guardOptions: { mode: "open" } } as const;
      const before = [OPEN, node(AT, SAVE)];
      expect(await secondTap(before, [OPEN, node("[100,424][300,524]", SAVE)], open))
        .toBe("'input' 'tap' '200' '474'");
      const past = [OPEN, node("[100,425][300,525]", SAVE)];
      const error = await failSecondTap(before, screen(past), open);
      expect(error.details).toMatchObject({ reason: "target_shifted" });
      expect(await secondTap(before, past)).toBe("'input' 'tap' '200' '475'");
    });

    it.each([["in place", 400], ["displaced", 520]] as const)(
      "accepts exactly 25%% size drift and rejects more (%s)", async (_label, top) => {
        const before = [OPEN, node(AT, SAVE)];
        const resized = (right: number, height: number) =>
          [OPEN, node(`[75,${top}][${right},${top + height}]`, SAVE)];
        expect(await secondTap(before, resized(325, 125))).toBe(`'input' 'tap' '200' '${top + 62}'`);
        for (const after of [resized(326, 100), resized(325, 126)]) {
          const error = await failSecondTap(before, screen(after));
          expect(error.details).toMatchObject({ reason: "target_shifted", candidateCount: 1 });
        }
      },
    );

    it("keeps preferring the only nearby match over a distant twin", async () => {
      expect(await secondTap([OPEN, node(AT, SAVE)],
        [OPEN, node("[100,410][300,510]", SAVE), node("[100,700][300,800]", SAVE)]))
        .toBe("'input' 'tap' '200' '460'");
    });

    const WIDE = "[50,300][900,700]";
    const PARTIAL = "[150,300][900,700]";
    const DIALOG = { id: "app:id/dialog", cls: "FrameLayout" };

    it.each([
      ["after it, enclosing it", [], [node(AT, SAVE), node(WIDE, DIALOG)]],
      ["after it, inside it", [], [node(AT, SAVE), node("[180,430][220,470]", DIALOG)]],
      ["before it, enclosing it", [], [node(WIDE, DIALOG), node(AT, SAVE)]],
      ["before it, partially covering it", [], [node(PARTIAL, DIALOG), node(AT, SAVE)]],
      ["as a second copy of its container", [node(WIDE, DIALOG)],
        [node(WIDE, DIALOG), node(WIDE, DIALOG), node(AT, SAVE)]],
      ["as a layer that became clickable", [node(PARTIAL, { ...DIALOG, text: "Private", clickable: false })],
        [node(PARTIAL, { ...DIALOG, text: "Private" }), node(AT, SAVE)]],
      ["as a layer that became clickable over a missing target",
        [node(PARTIAL, { ...DIALOG, text: "Private", clickable: false })],
        [node(PARTIAL, { ...DIALOG, text: "Private" })]],
    ] as const)("sends no tap when a control covers the unmoved target: %s", async (_label, layers, after) => {
      // e1 is always the trigger, so look the target up by its position in the initial tree.
      const ref = `e${layers.length + 2}`;
      const error = await failSecondTap([OPEN, ...layers, node(AT, SAVE)], screen([OPEN, ...after]), {
        actions: [{ type: "tap", ref: "e1" }, { type: "tap", ref }],
      });
      expect(error.details).toEqual({
        reason: "target_occupied", ref, stepIndex: 1, actionType: "tap",
      });
    });

    it("does not mistake the target's own container, label, or child for an occupier", async () => {
      const row = (desc: string) => node(WIDE, { cls: "LinearLayout", desc });
      const label = node(AT, { cls: "TextView", text: "Label", clickable: false });
      const child = node("[180,430][220,470]", { id: "app:id/child" });
      const { transport, inputs } = makeDevice(screen([OPEN, row("1 item"), node(AT, SAVE), label, child]), {
        onInput: () => screen([OPEN, row("2 items"), node(AT, SAVE), label, child]),
      });
      await runUiActions(transport, "PIX-001", {
        actions: [{ type: "tap", ref: "e1" }, { type: "tap", ref: "e3" }],
      });
      expect(inputs).toEqual([FIRST_TAP, "'input' 'tap' '200' '450'"]);
    });

    it("never exposes raw UI identifiers or classes in details", async () => {
      const secret = "PRIVATE-SERIAL-123";
      const dialog = node(WIDE, { id: secret, cls: secret, text: secret, desc: secret });
      for (const after of [[dialog], [node(AT, SAVE), dialog], [node(MOVED, SAVE), dialog]]) {
        const error = await failSecondTap([OPEN, node(AT, SAVE)], screen([OPEN, ...after]));
        expect(error.details).toMatchObject({ reason: "target_occupied" });
        expect(JSON.stringify(error)).not.toContain(secret);
      }
    });

    const semanticActions = [
      { type: "tapText", text: "Target" },
      { type: "tapAndWaitChange", text: "Target" },
      { type: "scrollToText", text: "Target", tapOnFound: true },
      { type: "typeInto", textMatch: "Target", text: "typed" },
    ] as const;
    const LABEL = node(AT, { cls: "TextView", text: "Target", clickable: false });

    describe.each(semanticActions)("semantic $type", (action) => {
      it.each([
        ["enclosing dialog", [LABEL, node(WIDE, DIALOG)]],
        ["dialog listed first", [node(PARTIAL, DIALOG), LABEL]],
        ["smaller control", [LABEL, node("[180,430][220,470]", DIALOG)]],
      ] as const)("sends no tap under another control (%s)", async (_label, nodes) => {
        const { transport, inputs } = makeDevice(screen(nodes));
        const error: unknown = await runUiActions(transport, "PIX-001", {
          actions: [action], sleep: noSleep,
        }).catch((reason: unknown) => reason);
        expect(error).toMatchObject({ code: "STALE_UI_STATE", retryable: true });
        expect((error as PalmoError).details).toEqual({
          reason: "target_occupied", stepIndex: 0, actionType: action.type,
        });
        expect((error as PalmoError).message).not.toContain("Target");
        expect(inputs).toEqual([]);
      });

      it("sends no tap when a control appears while scrcpy connects", async () => {
        const { transport, state } = makeDevice(screen([LABEL]));
        const tap = vi.fn(async () => undefined);
        const manager = new ScrcpySessionManager({
          dataDir: createTempDataDir(),
          env: {},
          sessionFactory: async ({ serial }) => {
            state.screen = screen([LABEL, node(WIDE, DIALOG)]);
            return {
              serial, isOpen: true, tap,
              swipe: async () => undefined, type: async () => undefined,
              key: async () => undefined, close: async () => undefined,
            };
          },
        });
        await expect(runUiActions(transport, "PIX-001", {
          actions: [action], driver: "scrcpy", scrcpyManager: manager, sleep: noSleep,
        })).rejects.toMatchObject({ code: "STALE_UI_STATE", details: { reason: "target_occupied" } });
        expect(tap).not.toHaveBeenCalled();
        await manager.closeAll();
      });

      it("taps through its own clickable container and plain children", async () => {
        const { transport, inputs } = makeDevice(screen([
          node(WIDE, { cls: "LinearLayout" }), LABEL,
          node("[180,430][220,470]", { cls: "TextView", text: "Hint", clickable: false }),
        ]), {
          onInput: () => screen([node(AT, { cls: "EditText", text: "Changed", extra: 'focused="true"' })]),
        });
        await runUiActions(transport, "PIX-001", { actions: [action], sleep: noSleep });
        expect(inputs[0]).toBe("'input' 'tap' '200' '450'");
      });
    });

    describe("typeInto on a label under an unrelated input", () => {
      const other = (focused: boolean) => node("[150,420][900,700]",
        { id: "app:id/other", cls: "EditText", extra: `focused="${focused}"` });
      const byRef = { type: "typeInto", ref: "e2", text: "typed" } as const;
      const byText = { type: "typeInto", textMatch: "Target", text: "typed" } as const;

      it("sends no tap or text by ref", async () => {
        // The input would take focus if tapped, which the focus check alone would accept.
        const error = await failSecondTap([OPEN, LABEL], screen([OPEN, LABEL, other(false)]), {
          actions: [{ type: "tap", ref: "e1" }, byRef],
        });
        expect(error.details).toEqual({
          reason: "target_occupied", ref: "e2", stepIndex: 1, actionType: "typeInto",
        });
      });

      it("sends no tap or text by textMatch", async () => {
        const { transport, inputs } = makeDevice(screen([OPEN, LABEL, other(false)]), {
          onInput: () => screen([OPEN, LABEL, other(true)]),
        });
        await expect(runUiActions(transport, "PIX-001", { actions: [byText], sleep: noSleep }))
          .rejects.toMatchObject({
            code: "STALE_UI_STATE",
            details: { reason: "target_occupied", stepIndex: 0, actionType: "typeInto" },
          });
        expect(inputs).toEqual([]);
      });

      it.each([["ref", byRef], ["textMatch", byText]] as const)(
        "sends no tap or text when it appears while scrcpy connects (%s)", async (_label, action) => {
          const { transport, state, inputs } = makeDevice(screen([OPEN, LABEL]));
          const tap = vi.fn(async () => undefined);
          const type = vi.fn(async () => undefined);
          const manager = new ScrcpySessionManager({
            dataDir: createTempDataDir(),
            env: {},
            sessionFactory: async ({ serial }) => {
              state.screen = screen([OPEN, LABEL, other(false)]);
              return {
                serial, isOpen: true, tap, type,
                swipe: async () => undefined, key: async () => undefined, close: async () => undefined,
              };
            },
          });
          await expect(runUiActions(transport, "PIX-001", {
            actions: [action], driver: "scrcpy", scrcpyManager: manager, sleep: noSleep,
          })).rejects.toMatchObject({ code: "STALE_UI_STATE", details: { reason: "target_occupied" } });
          expect(tap).not.toHaveBeenCalled();
          expect(type).not.toHaveBeenCalled();
          expect(inputs).toEqual([]);
          await manager.closeAll();
        },
      );

      it.each([["enclosing the label", "[50,380][900,520]"], ["inside the bar", "[110,410][290,490]"]] as const)(
        "still accepts its own input %s", async (_label, bounds) => {
          const own = (focused: boolean) =>
            node(bounds, { id: "app:id/own", cls: "EditText", extra: `focused="${focused}"` });
          const { transport, inputs } = makeDevice(screen([OPEN, LABEL, own(false)]), {
            onInput: () => screen([OPEN, LABEL, own(true)]),
          });
          await runUiActions(transport, "PIX-001", { actions: [byText], sleep: noSleep });
          expect(inputs).toEqual(["'input' 'tap' '200' '450'", "'input' 'text' 'typed'"]);
        },
      );
    });

    it("treats a wrapper and its same-label clickable child as one control", async () => {
      const { transport, inputs } = makeDevice(screen([
        node(AT, { cls: "ViewGroup", desc: "Home", clickable: false }), node(AT, { desc: "Home" }),
      ]));
      await runUiActions(transport, "PIX-001", { actions: [{ type: "tapText", text: "Home" }] });
      expect(inputs).toEqual(["'input' 'tap' '200' '450'"]);
    });

    it("serializes details only when defined", () => {
      const base = { code: "STALE_UI_STATE", message: "m", retryable: true };
      const plain = new PalmoError(base).toJSON();
      expect(Object.keys(plain)).toEqual(["code", "message", "retryable"]);
      const details = { reason: "target_shifted", stepIndex: 0 };
      expect(JSON.parse(JSON.stringify(new PalmoError({ ...base, details })))).toEqual({ ...base, details });
    });
  });
});
