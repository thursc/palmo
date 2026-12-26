import { mockGuardShell } from "../helpers/guard-mock.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
} from "@yume-chan/adb";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  TangoAdbTransport,
  type AdbServerClientLike,
  type AdbSessionLike,
  type AdbTransport,
  type ShellBinaryResult,
  type ShellExecResult,
} from "../../src/core/adb/transport.js";
import {
  captureScreenshot,
  encodePng,
  hasPngMagicHeader,
  parsePngDimensions,
  resizePngBuffer,
} from "../../src/core/ui/screenshot.js";
import {
  UiSnapshotCache,
  assessUiReadiness,
  captureUiSnapshot,
  captureSettledUiSnapshot,
  captureSettledUiSnapshotInQueue,
  computeUiStateHash,
  decodeXmlEntities,
  formatCompactUiSnapshot,
  formatDeltaUiSnapshot,
  formatUiSnapshotWithDelta,
  parseUiBounds,
  parseUiHierarchyXml,
  resolveUiAccessOptions,
  simplifyAndroidClassName,
  type UiElement,
  type UiSnapshot,
} from "../../src/core/ui/snapshot.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-ui-snap-test-"));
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
  Window #0 Window{111 u0 StatusBar}:
    mOwnerUid=10042 package=com.android.systemui
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillx84) fl=0x81840048}
  Window #1 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:
    mOwnerUid=10123 package=com.example.notes
    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true
    mAttrs={(0,0)(fillxfill) fl=0x81810100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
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
    mAttrs={(0,0)(fillxfill) fl=0x81812100}
  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}
  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}
`;

const SAMPLE_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.example.notes" content-desc="" checkable="false" checked="false" clickable="false" enabled="true" focusable="false" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[0,0][1080,2400]">
    <node index="0" text="" resource-id="" class="android.widget.LinearLayout" package="com.example.notes" content-desc="" clickable="false" enabled="true" scrollable="false" bounds="[0,0][1080,2400]">
      <node index="0" text="Café &amp; Résumé &amp;lt;ok&amp;gt; 10 > 5" resource-id="com.example.notes:id/btn_enter" class="android.widget.Button" package="com.example.notes" content-desc="Open &quot;Café&quot; &#x2713;" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,500][980,620]" />
      <node index="1" text="" resource-id="com.example.notes:id/input_search" class="android.widget.EditText" package="com.example.notes" content-desc="Search notes" clickable="true" enabled="true" focusable="true" focused="true" scrollable="false" bounds="[40,120][1040,220]" />
      <node index="2" text="" resource-id="com.example.notes:id/list" class="androidx.recyclerview.widget.RecyclerView" package="com.example.notes" content-desc="" clickable="false" enabled="true" scrollable="true" bounds="[0,240][1080,2200]" />
      <node index="3" text="Zero width hidden" resource-id="" class="android.widget.TextView" clickable="true" enabled="true" bounds="[100,300][100,400]" />
      <node index="4" text="Offscreen left" resource-id="" class="android.widget.TextView" clickable="true" enabled="true" bounds="[-300,100][-10,200]" />
      <node index="5" text="Read-only &#65;" resource-id="com.example.notes:id/label" class="android.widget.TextView" clickable="false" enabled="false" scrollable="false" bounds="[40,700][600,760]" />
    </node>
  </node>
</hierarchy>`;

function makeSyntheticPng(width = 640, height = 960): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      pixels[idx] = (x * 255) / Math.max(1, width - 1);
      pixels[idx + 1] = (y * 255) / Math.max(1, height - 1);
      pixels[idx + 2] = 0x42;
      pixels[idx + 3] = 0xff;
    }
  }
  return encodePng(width, height, 4, pixels);
}

function makeBinaryChunkStream(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

function makeHangingBinaryStream(onCancel?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Never emits or closes until cancelled.
    },
    cancel() {
      onCancel?.();
    },
  });
}

function makeUiMockTransport(options: {
  shellHandler: (command: string) => Promise<ShellExecResult> | ShellExecResult;
  shellBinaryHandler?: (command: string) => Promise<ShellBinaryResult> | ShellBinaryResult;
  omitShellBinary?: boolean;
}): {
  readonly transport: AdbTransport;
  readonly shellSpy: ReturnType<typeof vi.fn>;
  readonly shellBinarySpy: ReturnType<typeof vi.fn>;
  readonly enqueueSpy: ReturnType<typeof vi.fn>;
} {
  const shellSpy = vi.fn(async (_serial: string, command: string | readonly string[]) => {
    const cmd = Array.isArray(command) ? command.join(" ") : command;
    return mockGuardShell(cmd, options.shellHandler);
  });

  const shellBinarySpy = vi.fn(async (_serial: string, command: string | readonly string[]) => {
    const cmd = Array.isArray(command) ? command.join(" ") : command;
    if (options.shellBinaryHandler !== undefined) {
      return await options.shellBinaryHandler(cmd);
    }
    return {
      stdout: makeSyntheticPng(),
      stderr: "",
      exitCode: 0,
      truncated: false,
    };
  });

  const enqueueSpy = vi.fn(async <T>(_serial: string, task: () => Promise<T>): Promise<T> => task());

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => [{ serial: "PIX-001", state: "device" as const }]),
    shell: shellSpy,
    ...(options.omitShellBinary === true ? {} : { shellBinary: shellBinarySpy }),
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: enqueueSpy,
  };

  return { transport, shellSpy, shellBinarySpy, enqueueSpy };
}

describe("XML parsing, pruning, entities, bounds, and stateHash", () => {
  it("decodes XML entities in a single pass without double-decoding", () => {
    expect(decodeXmlEntities("A &amp; B &lt;tag&gt; &quot;hi&quot; &apos;ok&apos;")).toBe(
      `A & B <tag> "hi" 'ok'`,
    );
    expect(decodeXmlEntities("&amp;lt;not-a-tag&amp;gt;")).toBe("&lt;not-a-tag&gt;");
    expect(decodeXmlEntities("&#65; &#x2713; &#x1F600;")).toBe("A ✓ 😀");
    // Lone surrogate / out-of-range numeric entities stay untouched safely.
    expect(decodeXmlEntities("&#xD800; &#x110000;")).toBe("&#xD800; &#x110000;");
  });

  it("parses bounds and simplifies Android class names", () => {
    expect(parseUiBounds("[100,500][980,620]")).toEqual({
      left: 100,
      top: 500,
      right: 980,
      bottom: 620,
    });
    expect(parseUiBounds("invalid")).toBeNull();
    expect(simplifyAndroidClassName("android.widget.Button")).toBe("Button");
    expect(simplifyAndroidClassName("androidx.recyclerview.widget.RecyclerView")).toBe(
      "RecyclerView",
    );
    expect(simplifyAndroidClassName("View")).toBe("View");
    expect(simplifyAndroidClassName("")).toBe("");
  });

  it("preserves legacy hash and delta and tracks each semantic attribute", () => {
    const parse = (attrs: string) => makeSnapshot(parseUiHierarchyXml(
      `<hierarchy><node text="Name" bounds="[0,0][40,40]" ${attrs}/></hierarchy>`,
    ).elements);
    const plain = parse("");
    const blank = parse('error-text="" pane-title=" " heading="false"');
    expect(blank.elements).toStrictEqual(plain.elements);
    expect(plain.stateHash).toBe("f7ee6e1b8a5a5b21");
    expect(blank.stateHash).toBe(plain.stateHash);
    expect(formatDeltaUiSnapshot(plain, blank).changed).toEqual([]);
    for (const [attrs, token] of [
      ['error="Invalid"', 'err="Invalid"'], ['pane-title="Name"', 'pane="Name"'], ['heading="true"', " h "],
    ] as const) {
      const current = parse(attrs);
      expect(current.stateHash).not.toBe(plain.stateHash);
      expect(formatCompactUiSnapshot(current).elements[0]).toContain(token);
      expect(formatDeltaUiSnapshot(plain, current).changed).toEqual([expect.stringContaining(token)]);
    }
    const password = parse('editable="true" password="true" error-text="secret"');
    expect(password.elements[0]).not.toHaveProperty("errorText");
    expect(password.elements[0]?.text).toBe("");
  });

  it("prunes non-useful containers and invalid bounds while assigning compact e1..eN refs", () => {
    const parsed = parseUiHierarchyXml(SAMPLE_XML);

    expect(parsed.rotation).toBe(0);
    expect(parsed.totalNodes).toBe(8);
    expect(parsed.elementCount).toBe(4);
    expect(parsed.truncated).toBe(false);
    expect(parsed.stateHash).toMatch(/^[0-9a-f]{16}$/);

    expect(parsed.elements[0]).toEqual({
      ref: "e1",
      class: "Button",
      text: "Café & Résumé &lt;ok&gt; 10 > 5",
      contentDesc: 'Open "Café" ✓',
      resourceId: "com.example.notes:id/btn_enter",
      bounds: { left: 100, top: 500, right: 980, bottom: 620 },
      center: { x: 540, y: 560 },
      clickable: true,
      editable: false,
      scrollable: false,
      enabled: true,
      focused: false,
      checked: false,
      selected: false,
      checkable: false,
      longClickable: false,
    });

    expect(parsed.elements[1]).toMatchObject({
      ref: "e2",
      class: "EditText",
      contentDesc: "Search notes",
      center: { x: 540, y: 170 },
      clickable: true,
      editable: true,
      focused: true,
    });

    expect(parsed.elements[2]).toMatchObject({
      ref: "e3",
      class: "RecyclerView",
      scrollable: true,
      clickable: false,
    });

    expect(parsed.elements[3]).toMatchObject({
      ref: "e4",
      class: "TextView",
      text: "Read-only A",
      enabled: false,
    });
  });

  it("enforces maxNodes limit and sets truncated=true when useful nodes exceed cap", () => {
    const nodes = Array.from({ length: 5 }, (_, idx) => {
      const top = idx * 100;
      const bottom = top + 80;
      return `<node text="Item ${idx + 1}" class="android.widget.Button" clickable="true" bounds="[0,${top}][400,${bottom}]" />`;
    }).join("\n");
    const xml = `<hierarchy rotation="1">${nodes}</hierarchy>`;

    const capped = parseUiHierarchyXml(xml, { maxNodes: 3 });
    expect(capped.rotation).toBe(1);
    expect(capped.totalNodes).toBe(5);
    expect(capped.elementCount).toBe(3);
    expect(capped.truncated).toBe(true);
    expect(capped.elements.map((el) => el.ref)).toEqual(["e1", "e2", "e3"]);
  });

  it("rejects empty, malformed, mismatched, or truncated XML hierarchies with UI_DUMP_FAILED", () => {
    expect(() => parseUiHierarchyXml("")).toThrowError(/hierarchy/i);
    expect(() => parseUiHierarchyXml('<hierarchy rotation="0"><node text="ok"')).toThrowError();
    expect(() =>
      parseUiHierarchyXml('<hierarchy rotation="0"><node text="ok" bounds="[0,0][10,10]" />'),
    ).toThrowError(/incomplete/i);
    // Unclosed <node> inside </hierarchy> must be rejected (no refs emitted from invalid XML).
    expect(() =>
      parseUiHierarchyXml(
        '<hierarchy><node clickable="true" bounds="[0,0][100,100]"></hierarchy>',
      ),
    ).toThrowError(/mismatched/i);
    expect(() =>
      parseUiHierarchyXml(
        '<hierarchy><node clickable="true" bounds="[0,0][100,100]"></other></node></hierarchy>',
      ),
    ).toThrowError(/mismatched/i);
    expect(() =>
      parseUiHierarchyXml(
        '<hierarchy></hierarchy><node clickable="true" bounds="[0,0][100,100]" />',
      ),
    ).toThrowError(/outside <hierarchy>/i);
    expect(() =>
      parseUiHierarchyXml("<hierarchy><hierarchy></hierarchy></hierarchy>"),
    ).toThrowError(/duplicate or nested/i);
  });

  it("computes deterministic 16-hex stateHash sensitive to UI changes", () => {
    const parsed1 = parseUiHierarchyXml(SAMPLE_XML);
    const parsed2 = parseUiHierarchyXml(SAMPLE_XML);
    expect(parsed1.stateHash).toBe(parsed2.stateHash);

    const modifiedElements: UiElement[] = parsed1.elements.map((el, index) =>
      index === 0 ? { ...el, text: "Different text" } : el,
    );
    expect(computeUiStateHash(modifiedElements)).not.toBe(parsed1.stateHash);
  });
});

describe("captureUiSnapshot (strict/open, lockUiByDefault, cleanup, TOCTOU)", () => {
  it("runs pre-flight guard -> uiautomator dump -> cat -> post-flight guard and always cleans up temp XML", async () => {
    const { transport, enqueueSpy, shellSpy } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return {
            stdout: "UI hierchary dumped to: /data/local/tmp/palmo-ui-test.xml\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_XML, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'rm'")) {
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    const snap = await captureUiSnapshot(transport);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(snap.serial).toBe("PIX-001");
    expect(snap.elementCount).toBe(4);
    expect(snap.stateHash).toMatch(/^[0-9a-f]{16}$/);

    const commands = shellSpy.mock.calls.map(([, command]) => String(command));
    expect(commands).toHaveLength(5);
    for (const index of [0, 3]) {
      expect(commands[index]).toContain("dumpsys activity activities");
      expect(commands[index]).toContain("dumpsys window windows");
    }
    expect(commands[1]).toContain("'uiautomator' 'dump'");
    expect(commands[2]).toContain("'cat'");
    expect(commands[4]).toContain("'rm' '-f'");
  });

  it("blocks on post-flight TOCTOU when a sensitive app opens mid-dump, discards XML, and cleans up remote file", async () => {
    let activitiesChecks = 0;
    const commands: string[] = [];

    const { transport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        commands.push(cmd);
        if (cmd.includes("dumpsys activity activities")) {
          activitiesChecks += 1;
          return {
            stdout: activitiesChecks === 1 ? SAFE_ACTIVITIES_DUMP : SENSITIVE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_XML, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    await expect(captureUiSnapshot(transport)).rejects.toMatchObject({
      name: "PalmoError",
      code: "POLICY_BLOCKED",
      retryable: false,
    });
    expect(activitiesChecks).toBe(2);
    expect(commands.some((cmd) => cmd.includes("'rm' '-f'"))).toBe(true);
  });

  it("blocks on pre-flight lockUiByDefault unless allowUi is true, and bypasses dumpsys in open mode", async () => {
    const { transport, shellSpy } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_XML, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    await expect(
      captureUiSnapshot(transport, undefined, {
        guardOptions: { mode: "strict", lockUiByDefault: true },
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(shellSpy).not.toHaveBeenCalled();

    const allowed = await captureUiSnapshot(transport, undefined, {
      guardOptions: { mode: "strict", lockUiByDefault: true, allowUi: true },
    });
    expect(allowed.elementCount).toBe(4);

    shellSpy.mockClear();
    const openSnap = await captureUiSnapshot(transport, undefined, {
      guardOptions: { mode: "open", lockUiByDefault: true },
    });
    expect(openSnap.elementCount).toBe(4);
    const openCalls = shellSpy.mock.calls.map((call) => String(call[1]));
    expect(openCalls.some((c) => c.includes("dumpsys"))).toBe(false);
    expect(openCalls.some((c) => c.includes("'rm' '-f'"))).toBe(true);
  });

  it("blocks mode='open' in captureUiSnapshot and captureScreenshot when process.env.PALMO_FORCE_STRICT=1 even if caller passes env: {}", async () => {
    const { transport, shellSpy } = makeUiMockTransport({
      shellHandler: () => ({ stdout: "", stderr: "", exitCode: 0, truncated: false }),
      shellBinaryHandler: () => ({
        stdout: makeSyntheticPng(),
        exitCode: 0,
        truncated: false,
      }),
    });

    // When guardOptions.env={} is combined with env={ PALMO_FORCE_STRICT: "1" }, strict MUST win
    const mergedAccess = resolveUiAccessOptions(
      { mode: "open", env: {} },
      { PALMO_FORCE_STRICT: "1" },
    );
    expect(mergedAccess.env?.PALMO_FORCE_STRICT).toBe("1");

    await expect(
      captureUiSnapshot(transport, undefined, {
        guardOptions: { mode: "open", env: {} },
        env: { PALMO_FORCE_STRICT: "1" },
      }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });
    expect(shellSpy).not.toHaveBeenCalled();

    // Host process.env.PALMO_FORCE_STRICT=1 MUST NOT be bypassed by env: {}
    const prevForceStrict = process.env.PALMO_FORCE_STRICT;
    process.env.PALMO_FORCE_STRICT = "1";
    try {
      await expect(
        captureUiSnapshot(transport, undefined, {
          guardOptions: { mode: "open", env: {} },
          env: {},
        }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });

      await expect(
        captureScreenshot(transport, undefined, {
          guardOptions: { mode: "open", env: {} },
          env: {},
        }),
      ).rejects.toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(shellSpy).not.toHaveBeenCalled();
    } finally {
      if (prevForceStrict === undefined) {
        delete process.env.PALMO_FORCE_STRICT;
      } else {
        process.env.PALMO_FORCE_STRICT = prevForceStrict;
      }
    }
  });

  it("cleans up temp file and throws UI_DUMP_FAILED if uiautomator reports ERROR", async () => {
    const commands: string[] = [];
    const { transport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        commands.push(cmd);
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return {
            stdout: "ERROR: could not get idle state.\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    await expect(captureUiSnapshot(transport)).rejects.toMatchObject({
      code: "UI_DUMP_FAILED",
      retryable: true,
    });
    expect(commands.some((cmd) => cmd.includes("'rm' '-f'"))).toBe(true);
  });

  it("never leaks partial XML stdout in UI_DUMP_FAILED error when cat exits non-zero with empty stderr", async () => {
    const { transport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return {
            stdout: '<hierarchy><node text="SECRET_PIN_987654" bounds="[0,0][10,10]" />',
            stderr: "",
            exitCode: 1,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    try {
      await captureUiSnapshot(transport);
      expect.unreachable("Expected captureUiSnapshot to fail");
    } catch (error) {
      expect(error).toMatchObject({ code: "UI_DUMP_FAILED", retryable: true });
      const msg = (error as Error).message;
      expect(msg).not.toContain("SECRET_PIN_987654");
      expect(msg).not.toContain("<hierarchy");
      expect(msg).toContain("exit code 1");
    }
  });
});

describe("TangoAdbTransport.shellBinary", () => {
  it("preserves raw PNG bytes (including 0x0A, 0x00, 0x89) via shellProtocol and noneProtocol", async () => {
    const rawPng = makeSyntheticPng(720, 1600);
    const part1 = rawPng.subarray(0, 12);
    const part2 = rawPng.subarray(12);

    const shellProc: AdbShellProtocolProcess = {
      stdin: new WritableStream(),
      stdout: makeBinaryChunkStream([part1, part2]) as unknown as AdbShellProtocolProcess["stdout"],
      stderr: makeBinaryChunkStream([]) as unknown as AdbShellProtocolProcess["stderr"],
      exited: Promise.resolve(0),
      kill: vi.fn(),
    };

    const sessionV2: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () => shellProc),
        },
        noneProtocol: {
          spawn: vi.fn(),
        },
      },
      close: vi.fn(async () => undefined),
    };

    const clientV2: AdbServerClientLike = {
      getDevices: vi.fn(async () => []),
      createAdb: vi.fn(async () => sessionV2),
    };

    const transportV2 = new TangoAdbTransport({ client: clientV2 });
    const resV2 = await transportV2.shellBinary("SER-1", ["screencap", "-p"]);
    expect(resV2.exitCode).toBe(0);
    expect(resV2.truncated).toBe(false);
    expect(resV2.stdout).toEqual(rawPng);
    expect(hasPngMagicHeader(resV2.stdout)).toBe(true);
    expect(parsePngDimensions(resV2.stdout)).toEqual({ width: 720, height: 1600 });

    // Fallback to noneProtocol (`exec:` / exec-out) when shellProtocol is unavailable.
    const noneProc: AdbNoneProtocolProcess = {
      stdin: new WritableStream(),
      output: makeBinaryChunkStream([rawPng]) as unknown as AdbNoneProtocolProcess["output"],
      exited: Promise.resolve(undefined),
      kill: vi.fn(),
    };

    const sessionNone: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: undefined,
        noneProtocol: {
          spawn: vi.fn(async () => noneProc),
        },
      },
      close: vi.fn(async () => undefined),
    };

    const transportNone = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => []),
        createAdb: vi.fn(async () => sessionNone),
      },
    });
    const resNone = await transportNone.shellBinary("SER-1", ["screencap", "-p"]);
    expect(resNone.exitCode).toBeNull();
    expect(resNone.truncated).toBe(false);
    expect(resNone.stdout).toEqual(rawPng);
  });

  it("enforces maxOutputBytes truncation and timeoutMs in shellBinary", async () => {
    const killSpy = vi.fn();
    const bigPayload = new Uint8Array(64).fill(0xab);

    const sessionTrunc: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () => ({
            stdin: new WritableStream(),
            stdout: makeBinaryChunkStream([bigPayload]) as unknown as AdbShellProtocolProcess["stdout"],
            stderr: makeBinaryChunkStream([]) as unknown as AdbShellProtocolProcess["stderr"],
            exited: new Promise<number>(() => undefined),
            kill: killSpy,
          })),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: vi.fn(async () => undefined),
    };

    const transportTrunc = new TangoAdbTransport({
      client: { getDevices: vi.fn(async () => []), createAdb: vi.fn(async () => sessionTrunc) },
    });

    const truncRes = await transportTrunc.shellBinary("SER-1", ["screencap", "-p"], {
      maxOutputBytes: 16,
    });
    expect(truncRes.truncated).toBe(true);
    expect(truncRes.stdout.byteLength).toBe(16);
    expect(killSpy).toHaveBeenCalled();

    const timeoutKill = vi.fn();
    const sessionTimeout: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () => ({
            stdin: new WritableStream(),
            stdout: makeHangingBinaryStream() as unknown as AdbShellProtocolProcess["stdout"],
            stderr: makeHangingBinaryStream() as unknown as AdbShellProtocolProcess["stderr"],
            exited: new Promise<number>(() => undefined),
            kill: timeoutKill,
          })),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: vi.fn(async () => undefined),
    };

    const transportTimeout = new TangoAdbTransport({
      client: { getDevices: vi.fn(async () => []), createAdb: vi.fn(async () => sessionTimeout) },
    });

    await expect(
      transportTimeout.shellBinary("SER-1", ["screencap", "-p"], { timeoutMs: 30 }),
    ).rejects.toMatchObject({
      code: "SHELL_TIMEOUT",
      retryable: true,
    });
    expect(timeoutKill).toHaveBeenCalled();
  });

  it("aborts, kills process, and cancels sibling streams when a binary read rejects in shellProtocol or noneProtocol", async () => {
    const shellKill = vi.fn();
    const stderrCancelled = vi.fn();
    const failingStdout = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("stdout pipe broken"));
      },
    });

    const sessionV2: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () => ({
            stdin: new WritableStream(),
            stdout: failingStdout as unknown as AdbShellProtocolProcess["stdout"],
            stderr: makeHangingBinaryStream(stderrCancelled) as unknown as AdbShellProtocolProcess["stderr"],
            exited: new Promise<number>(() => undefined),
            kill: shellKill,
          })),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: vi.fn(async () => undefined),
    };

    const transportV2 = new TangoAdbTransport({
      client: { getDevices: vi.fn(async () => []), createAdb: vi.fn(async () => sessionV2) },
    });

    await expect(transportV2.shellBinary("SER-1", ["screencap", "-p"])).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: expect.stringContaining("stdout pipe broken"),
    });
    expect(shellKill).toHaveBeenCalled();
    expect(stderrCancelled).toHaveBeenCalled();

    const noneKill = vi.fn();
    const failingNoneOutput = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("exec stream reset"));
      },
    });
    const sessionNone: AdbSessionLike = {
      disconnected: new Promise(() => undefined),
      subprocess: {
        shellProtocol: undefined,
        noneProtocol: {
          spawn: vi.fn(async () => ({
            stdin: new WritableStream(),
            output: failingNoneOutput as unknown as AdbNoneProtocolProcess["output"],
            exited: new Promise<undefined>(() => undefined),
            kill: noneKill,
          })),
        },
      },
      close: vi.fn(async () => undefined),
    };

    const transportNone = new TangoAdbTransport({
      client: { getDevices: vi.fn(async () => []), createAdb: vi.fn(async () => sessionNone) },
    });

    await expect(transportNone.shellBinary("SER-1", ["screencap", "-p"])).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED",
      message: expect.stringContaining("exec stream reset"),
    });
    expect(noneKill).toHaveBeenCalled();
  });
});

describe("captureScreenshot (proportional resize, TOCTOU, disk write safety, PNG integrity)", () => {
  it("resizes oversized PNG proportionally for file output and base64, and leaves smaller PNGs unscaled", async () => {
    const dir = createTempDir();
    const outFile = path.join(dir, "nested", "screen.png");
    const largePortrait = makeSyntheticPng(1080, 2400);

    const { transport } = makeUiMockTransport({
      shellHandler: (cmd) => ({
        stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
      shellBinaryHandler: () => ({
        stdout: largePortrait,
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    const saved = await captureScreenshot(transport, undefined, { outputPath: outFile });
    expect(saved.serial).toBe("PIX-001");
    expect(saved.mimeType).toBe("image/png");
    expect(saved.resized).toBe(true);
    expect(saved.originalWidth).toBe(1080);
    expect(saved.originalHeight).toBe(2400);
    expect(saved.width).toBe(576);
    expect(saved.height).toBe(1280);
    expect(saved.outputPath).toBe(path.resolve(outFile));
    expect(saved.base64).toBeUndefined();
    expect(existsSync(outFile)).toBe(true);

    const diskBytes = new Uint8Array(readFileSync(outFile));
    expect(diskBytes.byteLength).toBe(saved.byteLength);
    expect(hasPngMagicHeader(diskBytes)).toBe(true);
    expect(parsePngDimensions(diskBytes)).toEqual({ width: 576, height: 1280 });
    // Verify standard PNG IEND chunk CRC-32 (0xAE426082) on the re-encoded image.
    expect(Array.from(diskBytes.subarray(diskBytes.byteLength - 4))).toEqual([
      0xae, 0x42, 0x60, 0x82,
    ]);

    const inMemory = await captureScreenshot(transport, undefined, {
      guardOptions: { mode: "open" },
      maxDimension: 600,
    });
    expect(inMemory.outputPath).toBeNull();
    expect(inMemory.resized).toBe(true);
    expect(inMemory.width).toBe(270);
    expect(inMemory.height).toBe(600);
    expect(inMemory.base64).toBeDefined();
    const decodedBase64 = new Uint8Array(Buffer.from(inMemory.base64 ?? "", "base64"));
    expect(decodedBase64.byteLength).toBe(inMemory.byteLength);
    expect(parsePngDimensions(decodedBase64)).toEqual({ width: 270, height: 600 });

    // Small PNG (within maxDimension) stays unscaled with exact original bytes.
    const smallPng = makeSyntheticPng(320, 640);
    const unchanged = resizePngBuffer(smallPng, 1280);
    expect(unchanged.resized).toBe(false);
    expect(unchanged.width).toBe(320);
    expect(unchanged.height).toBe(640);
    expect(unchanged.bytes).toBe(smallPng);

    // Landscape PNG downscales proportionally preserving 2:1 aspect ratio.
    const landscapePng = makeSyntheticPng(2000, 1000);
    const resizedLandscape = resizePngBuffer(landscapePng, 1000);
    expect(resizedLandscape.resized).toBe(true);
    expect(resizedLandscape.width).toBe(1000);
    expect(resizedLandscape.height).toBe(500);
    expect(parsePngDimensions(resizedLandscape.bytes)).toEqual({ width: 1000, height: 500 });
  });

  it("NEVER creates outputPath file or parent directory when post-flight guard blocks (TOCTOU)", async () => {
    const dir = createTempDir();
    const nestedDir = path.join(dir, "must-not-exist");
    const outFile = path.join(nestedDir, "leaked.png");
    let windowsChecks = 0;

    const { transport, shellBinarySpy } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        windowsChecks += 1;
        return {
          stdout: windowsChecks === 1 ? SAFE_WINDOWS_DUMP : FLAG_SECURE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      },
      shellBinaryHandler: () => ({
        stdout: makeSyntheticPng(),
        stderr: "",
        exitCode: 0,
        truncated: false,
      }),
    });

    await expect(
      captureScreenshot(transport, undefined, { outputPath: outFile }),
    ).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });

    expect(shellBinarySpy).toHaveBeenCalledTimes(1);
    expect(windowsChecks).toBe(2);
    expect(existsSync(outFile)).toBe(false);
    expect(existsSync(nestedDir)).toBe(false);
  });

  it("rejects truncated, CRLF-corrupted, invalid-header, or non-zero-exit PNG without creating file", async () => {
    const dir = createTempDir();
    const pngBytes = makeSyntheticPng();
    // CRLF-corrupted PNG signature (0x0A replaced with 0x0D 0x0A).
    const crlfCorrupted = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0d, 0x0a, 0x1a, 0x0a]);

    const cases: readonly { label: string; res: ShellBinaryResult }[] = [
      { label: "truncated", res: { stdout: pngBytes, exitCode: 0, truncated: true } },
      { label: "crlf-corrupted", res: { stdout: crlfCorrupted, exitCode: 0, truncated: false } },
      {
        label: "not-png",
        res: { stdout: new TextEncoder().encode("not a png"), exitCode: 0, truncated: false },
      },
      {
        label: "nonzero-exit",
        res: { stdout: pngBytes, stderr: "permission denied", exitCode: 1, truncated: false },
      },
    ];

    for (const testCase of cases) {
      const outFile = path.join(dir, `${testCase.label}.png`);
      const { transport } = makeUiMockTransport({
        shellHandler: (cmd) => ({
          stdout: cmd.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
          stderr: "",
          exitCode: 0,
          truncated: false,
        }),
        shellBinaryHandler: () => testCase.res,
      });

      await expect(
        captureScreenshot(transport, undefined, { outputPath: outFile }),
      ).rejects.toMatchObject({ code: "SCREENSHOT_FAILED" });
      expect(existsSync(outFile)).toBe(false);
    }
  });

  it("throws UNSUPPORTED_TRANSPORT if transport does not implement shellBinary", async () => {
    const { transport } = makeUiMockTransport({
      shellHandler: () => ({ stdout: "", stderr: "", exitCode: 0, truncated: false }),
      omitShellBinary: true,
    });

    await expect(
      captureScreenshot(transport, undefined, { guardOptions: { mode: "open" } }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_TRANSPORT",
      retryable: false,
    });
  });
});

describe("formatCompactUiSnapshot, concurrent cleanup, and UiSnapshotCache", () => {
  it("formats a realistic 60-element screen under 4 KB while preserving stateHash and all actionable fields", () => {
    const nodes: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const top = i * 80;
      const bottom = top + 70;
      if (i === 0) {
        nodes.push(
          `<node text="" content-desc="Search restaurants" resource-id="com.example.delivery:id/search_box" class="android.widget.EditText" clickable="true" focused="true" enabled="true" bounds="[40,${top}][1040,${bottom}]" />`,
        );
      } else if (i === 1) {
        nodes.push(
          `<node text="" content-desc="" resource-id="com.example.delivery:id/results_list" class="androidx.recyclerview.widget.RecyclerView" scrollable="true" enabled="true" bounds="[0,100][1080,2200]" />`,
        );
      } else if (i === 2) {
        nodes.push(
          `<node text="Free delivery" content-desc="" resource-id="com.example.delivery:id/filter_free" class="android.widget.CheckBox" clickable="true" checkable="true" checked="true" selected="true" long-clickable="true" enabled="false" bounds="[40,${top}][400,${bottom}]" />`,
        );
      } else if (i % 3 === 0) {
        nodes.push(
          `<node text="Add item ${i}" resource-id="com.example.delivery:id/btn_add" class="android.widget.Button" clickable="true" enabled="true" bounds="[600,${top}][1000,${bottom}]" />`,
        );
      } else {
        nodes.push(
          `<node text="Item ${i} - R$ 29,90" class="android.widget.TextView" clickable="false" enabled="true" bounds="[40,${top}][560,${bottom}]" />`,
        );
      }
    }

    const parsed = parseUiHierarchyXml(`<hierarchy rotation="0">${nodes.join("\n")}</hierarchy>`);
    const snapshot: UiSnapshot = {
      serial: "PIX-001",
      stateHash: parsed.stateHash,
      capturedAt: "2026-12-19T18:00:00.000Z",
      rotation: parsed.rotation,
      totalNodes: parsed.totalNodes,
      elementCount: parsed.elementCount,
      truncated: parsed.truncated,
      elements: parsed.elements,
    };

    const fullJson = JSON.stringify(snapshot);
    const compact = formatCompactUiSnapshot(snapshot);
    const compactJson = JSON.stringify(compact);

    expect(snapshot.elementCount).toBe(60);
    expect(fullJson.length).toBeGreaterThan(15_000);
    expect(compactJson.length).toBeLessThan(4_000);
    expect(compact.format).toBe("compact");
    expect(compact.stateHash).toBe(snapshot.stateHash);
    expect(compact.elementCount).toBe(60);
    expect(compact.elements).toHaveLength(60);

    // Verify all actionable properties, short resourceId suffix, scrollable bounds, and truthy flags
    expect(compact.elements[0]).toBe(
      'e1 EditText desc="Search restaurants" #search_box @(540,35) [click,edit,focus]',
    );
    expect(compact.elements[1]).toBe(
      "e2 RecyclerView #results_list @(540,1150) [0,100,1080,2200] [scroll]",
    );
    expect(compact.elements[2]).toBe(
      'e3 CheckBox "Free delivery" #filter_free @(220,195) [click,longClick,check,checked,selected,disabled]',
    );
    expect(compact.elements[3]).toBe('e4 Button "Add item 3" #btn_add @(800,275) [click]');
    expect(compact.elements[4]).toBe('e5 TextView "Item 4 - R$ 29,90" @(300,355)');
  });

  it("runs rm -f cleanup concurrently with post-flight assertUiAllowed and only calls rm -f once", async () => {
    let postFlightActivitiesCalls = 0;
    let rmStartedBeforePostFlightResolved = false;
    let rmCalls = 0;
    let releasePostFlight: (() => void) | undefined;
    const postFlightGate = new Promise<void>((resolve) => {
      releasePostFlight = resolve;
    });

    const { transport } = makeUiMockTransport({
      shellHandler: async (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          postFlightActivitiesCalls += 1;
          if (postFlightActivitiesCalls === 2) {
            await postFlightGate;
          }
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_XML, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'rm'")) {
          rmCalls += 1;
          rmStartedBeforePostFlightResolved = true;
          releasePostFlight?.();
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    const snap = await captureUiSnapshot(transport);
    expect(snap.elementCount).toBe(4);
    expect(rmStartedBeforePostFlightResolved).toBe(true);
    expect(rmCalls).toBe(1);
  });

  it("achieves coalesced post-flight dumpsys+rm (peak=2) through real TangoAdbTransport + SerialQueue", async () => {
    let activeSpawns = 0;
    let peakPostFlightSpawns = 0;
    let postFlightEntered = 0;
    let catDone = false;
    let releasePostFlight!: () => void;
    const postFlightBarrier = new Promise<void>((resolve) => {
      releasePostFlight = resolve;
    });

    const textStream = (text: string): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (text.length > 0) {
            controller.enqueue(new TextEncoder().encode(text));
          }
          controller.close();
        },
      });

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command) => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            activeSpawns += 1;
            const isPostFlightParallel =
              catDone &&
              (cmd.includes("dumpsys") || cmd.includes("'rm'"));
            if (isPostFlightParallel) {
              peakPostFlightSpawns = Math.max(peakPostFlightSpawns, activeSpawns);
              postFlightEntered += 1;
              if (postFlightEntered === 2) {
                releasePostFlight();
              }
            }

            let stdout = "";
            if (cmd.includes("activities")) {
              stdout = (await mockGuardShell(cmd, part => ({
                stdout: part.includes("activities") ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP,
                stderr: "", exitCode: 0, truncated: false,
              }))).stdout;
            } else if (cmd.includes("uiautomator")) {
              stdout = "UI hierchary dumped\n";
            } else if (cmd.includes("'cat'")) {
              stdout = SAMPLE_XML;
              catDone = true;
            }

            return {
              stdin: new WritableStream(),
              stdout: textStream(stdout),
              stderr: textStream(""),
              exited: (isPostFlightParallel ? postFlightBarrier : Promise.resolve()).then(() => {
                activeSpawns -= 1;
                return 0;
              }),
              kill: vi.fn(),
            } as unknown as AdbShellProtocolProcess;
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: vi.fn(async () => undefined),
    };

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [
          {
            serial: "REAL-Q-1",
            state: "device",
            transportId: 1n,
          } as unknown as import("@yume-chan/adb").AdbServerClient.Device,
        ]),
        createAdb: vi.fn(async () => session),
      },
    });

    const snap = await captureUiSnapshot(transport, "REAL-Q-1");
    expect(snap.elementCount).toBe(4);
    expect(peakPostFlightSpawns).toBe(2);

    await transport.close();
  });

  it("enforces TTL, negative clock skew, maxEntries LRU eviction, and captureUiSnapshot cache lifecycle", async () => {
    expect(() => new UiSnapshotCache({ ttlMs: 0 })).toThrowError(/ttlMs/i);
    expect(() => new UiSnapshotCache({ maxEntries: 0 })).toThrowError(/maxEntries/i);

    let nowMs = 10_000;
    const cache = new UiSnapshotCache({ ttlMs: 5_000, maxEntries: 2, now: () => nowMs });
    const parsed = parseUiHierarchyXml(SAMPLE_XML);
    const makeSnap = (serial: string): UiSnapshot => ({
      serial,
      stateHash: parsed.stateHash,
      capturedAt: "2026-12-19T18:00:00.000Z",
      rotation: parsed.rotation,
      totalNodes: parsed.totalNodes,
      elementCount: parsed.elementCount,
      truncated: parsed.truncated,
      elements: parsed.elements,
    });

    cache.set("S1", { snapshot: makeSnap("S1"), maxNodes: 200, guardMode: "strict" });
    cache.set("S2", { snapshot: makeSnap("S2"), maxNodes: 200, guardMode: "strict" });
    expect(cache.size).toBe(2);
    expect(cache.get("S1")?.snapshot.serial).toBe("S1");

    // Evicts oldest (S1) when inserting S3
    cache.set("S3", { snapshot: makeSnap("S3"), maxNodes: 200, guardMode: "strict" });
    expect(cache.get("S1")).toBeUndefined();
    expect(cache.get("S2")?.snapshot.serial).toBe("S2");
    expect(cache.get("S3")?.snapshot.serial).toBe("S3");

    // TTL expiration
    nowMs += 5_001;
    expect(cache.get("S2")).toBeUndefined();

    // Negative clock skew fails closed
    cache.set("S4", { snapshot: makeSnap("S4"), maxNodes: 200, guardMode: "strict" });
    nowMs -= 1;
    expect(cache.get("S4")).toBeUndefined();

    // captureUiSnapshot populates cache in strict mode and invalidates on error or open mode
    nowMs = 50_000;
    let shouldFail = false;
    const { transport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return {
            stdout: shouldFail ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: SAMPLE_XML, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    const snap = await captureUiSnapshot(transport, undefined, {
      snapshotCache: cache,
      maxNodes: 50,
    });
    const entry = cache.get("PIX-001");
    expect(entry?.snapshot.stateHash).toBe(snap.stateHash);
    expect(entry?.maxNodes).toBe(50);
    expect(entry?.windowContext).toBeDefined();

    shouldFail = true;
    await expect(
      captureUiSnapshot(transport, undefined, { snapshotCache: cache }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(cache.get("PIX-001")).toBeUndefined();

    // Closed cache refuses future writes and returns undefined
    cache.close();
    expect(cache.isClosed).toBe(true);
    cache.set("PIX-001", { snapshot: makeSnap("PIX-001"), maxNodes: 200, guardMode: "strict" });
    expect(cache.get("PIX-001")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("reports temporary XML rm cleanup failures without leaking XML or masking primary errors (Audit 2B B3)", async () => {
    const secretXml = SAMPLE_XML.replace("Save", "SUPER_SECRET_TOKEN_XYZ");

    // 1. Non-zero exit code on rm -f reports cleanupWarning without leaking stdout/XML
    const warnings1: string[] = [];
    const { transport: exitFailTransport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: secretXml, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'rm'")) {
          return {
            stdout: secretXml,
            stderr: "Permission denied",
            exitCode: 1,
            truncated: false,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    const snap1 = await captureUiSnapshot(exitFailTransport, undefined, {
      onCleanupWarning: (w) => warnings1.push(w),
    });
    expect(snap1.cleanupWarning).toContain("exit code 1");
    expect(snap1.cleanupWarning).toContain("Permission denied");
    expect(snap1.cleanupWarning).not.toContain("SUPER_SECRET_TOKEN_XYZ");
    expect(warnings1).toEqual([snap1.cleanupWarning]);
    expect(formatCompactUiSnapshot(snap1).cleanupWarning).toBe(snap1.cleanupWarning);

    // 2. Truncated rm output emits stderr warning when no callback is provided
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { transport: truncTransport } = makeUiMockTransport({
        shellHandler: (cmd) => {
          if (cmd.includes("dumpsys activity activities")) {
            return { stdout: SAFE_ACTIVITIES_DUMP, stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("dumpsys window windows")) {
            return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("uiautomator")) {
            return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("'cat'")) {
            return { stdout: secretXml, stderr: "", exitCode: 0, truncated: false };
          }
          if (cmd.includes("'rm'")) {
            return { stdout: secretXml, stderr: "", exitCode: 0, truncated: true };
          }
          return { stdout: "", stderr: "", exitCode: 0, truncated: false };
        },
      });

      const snap2 = await captureUiSnapshot(truncTransport);
      expect(snap2.cleanupWarning).toContain("truncated");
      expect(snap2.cleanupWarning).not.toContain("SUPER_SECRET_TOKEN_XYZ");
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("[palmo] warning:"));
      expect(stderrSpy).not.toHaveBeenCalledWith(expect.stringContaining("SUPER_SECRET_TOKEN_XYZ"));
    } finally {
      stderrSpy.mockRestore();
    }

    // 3. Rejected rm during post-flight POLICY_BLOCKED reports warning without masking POLICY_BLOCKED
    let activitiesCalls = 0;
    const warnings3: string[] = [];
    const { transport: maskedTestTransport } = makeUiMockTransport({
      shellHandler: (cmd) => {
        if (cmd.includes("dumpsys activity activities")) {
          activitiesCalls += 1;
          return {
            stdout: activitiesCalls === 1 ? SAFE_ACTIVITIES_DUMP : SENSITIVE_ACTIVITIES_DUMP,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS_DUMP, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("uiautomator")) {
          return { stdout: "UI hierchary dumped", stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'cat'")) {
          return { stdout: secretXml, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("'rm'")) {
          throw new Error("rm transport failed");
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      },
    });

    await expect(
      captureUiSnapshot(maskedTestTransport, undefined, {
        onCleanupWarning: (w) => warnings3.push(w),
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(warnings3).toHaveLength(1);
    expect(warnings3[0]).toContain("rm transport failed");
    expect(warnings3[0]).not.toContain("SUPER_SECRET_TOKEN_XYZ");
  });
});

function makeElement(overrides: Partial<Omit<UiElement, "ref" | "center">> = {}): UiElement {
  const bounds = overrides.bounds ?? { left: 0, top: 0, right: 100, bottom: 50 };
  return {
    ref: "",
    class: "TextView",
    text: "",
    contentDesc: "",
    resourceId: "",
    clickable: false,
    editable: false,
    scrollable: false,
    enabled: true,
    focused: false,
    checked: false,
    selected: false,
    checkable: false,
    longClickable: false,
    ...overrides,
    bounds,
    center: {
      x: Math.floor((bounds.left + bounds.right) / 2),
      y: Math.floor((bounds.top + bounds.bottom) / 2),
    },
  };
}

function makeSnapshot(
  elements: readonly UiElement[],
  overrides: Partial<UiSnapshot> = {},
): UiSnapshot {
  const numbered = elements.map((el, i) => ({ ...el, ref: `e${i + 1}` }));
  return {
    serial: "PIX-001",
    stateHash: computeUiStateHash(numbered),
    capturedAt: "2026-12-25T12:00:00.000Z",
    rotation: 0,
    totalNodes: numbered.length,
    elementCount: numbered.length,
    truncated: false,
    elements: numbered,
    ...overrides,
  };
}

function row(i: number, overrides: Partial<UiElement> = {}): UiElement {
  return makeElement({
    class: "Button",
    text: `Row ${i}`,
    resourceId: "com.example.notes:id/row",
    clickable: true,
    bounds: { left: 0, top: i * 100, right: 1000, bottom: i * 100 + 90 },
    ...overrides,
  });
}

describe("compact noise reduction", () => {
  it("omits desc equal to text and #id on static nodes, keeping both where they inform", () => {
    const resourceId = "com.example.notes:id/thing";
    const compact = formatCompactUiSnapshot(
      makeSnapshot([
        makeElement({ text: "Title", contentDesc: " Title ", resourceId }),
        row(1, { text: "Save", contentDesc: "Save", resourceId }),
        row(2, { text: "Save", contentDesc: "Save note", resourceId }),
        row(3, { text: "", class: "EditText", clickable: false, editable: true, resourceId }),
        row(4, { text: "", class: "ListView", clickable: false, scrollable: true, resourceId }),
        row(5, { text: "", class: "Switch", clickable: false, checkable: true, resourceId }),
        row(6, { text: "", class: "View", clickable: false, longClickable: true, resourceId }),
      ]),
    );
    expect(compact.elements).toEqual([
      'e1 TextView "Title" @(50,25)',
      'e2 Button "Save" #thing @(500,145) [click]',
      'e3 Button "Save" desc="Save note" #thing @(500,245) [click]',
      "e4 EditText #thing @(500,345) [edit]",
      "e5 ListView #thing @(500,445) [0,400,1000,490] [scroll]",
      "e6 Switch #thing @(500,545) [check]",
      "e7 View #thing @(500,645) [longClick]",
    ]);
  });

  it("drops decorative nodes without renumbering refs or losing labels and interactive nodes", () => {
    const { bounds } = row(1);
    const snapshot = makeSnapshot([
      makeElement({ class: "FrameLayout", resourceId: "com.example.notes:id/container" }),
      makeElement({ text: "Row 1", bounds }), // repeats the button below
      row(1),
      row(1), // interactive duplicate stays
      makeElement({ text: "Info" }),
      makeElement({ class: "View", text: "Info" }), // repeats e5
      makeElement({ text: "Info", bounds: { left: 0, top: 900, right: 100, bottom: 950 } }),
      makeElement({ class: "View", focused: true }),
      makeElement({ class: "ImageView", contentDesc: "Offline" }),
    ]);
    const compact = formatCompactUiSnapshot(snapshot);

    expect(compact.elements.map((line) => line.split(" ")[0])).toEqual([
      "e3", "e4", "e5", "e7", "e8", "e9",
    ]);
    expect(compact.elementCount).toBe(9);
    for (const line of compact.elements) {
      const el = snapshot.elements.find((item) => item.ref === line.split(" ")[0]);
      expect(line).toContain(`@(${el?.center.x},${el?.center.y})`);
    }
  });
});

describe("formatDeltaUiSnapshot", () => {
  it("reports truncation on either side even with identical hashes", () => {
    const full = makeSnapshot([row(1)]);
    const partial = { ...full, truncated: true };
    expect(formatDeltaUiSnapshot(partial, full).truncated).toBe(true);
    expect(formatDeltaUiSnapshot(full, partial).truncated).toBe(true);
  });

  it("separates different classes at identical bounds and id", () => {
    const delta = formatDeltaUiSnapshot(makeSnapshot([row(1)]), makeSnapshot([row(1, { class: "EditText" })]));
    expect(delta.changed).toEqual([]);
    expect(delta.removed).toEqual(["e1"]);
    expect(delta.added).toEqual([expect.stringContaining("e1 EditText")]);
  });

  it("matches repeated labels by id then nearest center", () => {
    const item = (i: number, resourceId = "a") => row(i, { text: "Open", resourceId });
    const delta = formatDeltaUiSnapshot(makeSnapshot([item(0), item(9), item(10, "b")]),
      makeSnapshot([item(10), item(1, "b")]));
    expect(delta.removed).toEqual(["e1"]);
    expect(delta.refShifts).toEqual(["e2..e3\u2192e1..e2"]);
    expect(delta.changed).toHaveLength(2);
  });

  const rows = Array.from({ length: 30 }, (_, i) => row(i));

  it("splits equal offsets at removed refs", () => {
    const [a, b, c, banner, button] = ["A", "B", "C", "Banner", "NewBtn"].map(
      (text, index) => ({ ...row(index), text }),
    );
    const delta = formatDeltaUiSnapshot(makeSnapshot([a!, b!, c!]), makeSnapshot([banner!, a!, button!, c!]));
    expect(delta.removed).toEqual(["e2"]);
    expect(delta.refShifts).toEqual(["e1\u2192e2", "e3\u2192e4"]);
  });

  it("returns an empty delta for an identical screen", () => {
    const previous = makeSnapshot(rows);
    const current = makeSnapshot(rows);
    expect(formatDeltaUiSnapshot(previous, current)).toEqual({
      format: "delta",
      serial: "PIX-001",
      rotation: 0,
      baseStateHash: previous.stateHash,
      stateHash: current.stateHash,
      totalElements: 30,
      unchangedCount: 30,
      added: [],
      removed: [],
      changed: [],
    });
  });

  it("reports only the changed element and is far smaller than compact", () => {
    const current = makeSnapshot(rows.with(4, row(4, { text: "Renamed" })));
    const delta = formatDeltaUiSnapshot(makeSnapshot(rows), current);
    expect(delta).toMatchObject({ unchangedCount: 29, added: [], removed: [] });
    expect(delta.changed).toEqual(['e5 Button "Renamed" #row @(500,445) [click]']);
    expect(delta.refShifts).toBeUndefined();
    expect(JSON.stringify(delta).length).toBeLessThan(
      JSON.stringify(formatCompactUiSnapshot(current)).length / 3,
    );
  });

  it("keeps shifted elements unchanged on insertion and removal but discloses their new refs", () => {
    const banner = makeElement({ text: "Saved", bounds: { left: 0, top: 5000, right: 10, bottom: 5010 } });
    const base = makeSnapshot(rows);
    const withBanner = makeSnapshot([...rows.slice(0, 2), banner, ...rows.slice(2)]);

    const inserted = formatDeltaUiSnapshot(base, withBanner);
    expect(inserted).toMatchObject({ totalElements: 31, unchangedCount: 30, removed: [], changed: [] });
    expect(inserted.added).toEqual(['e3 TextView "Saved" @(5,5005)']);
    expect(inserted.refShifts).toEqual(["e3..e30→e4..e31"]);

    const dropped = formatDeltaUiSnapshot(withBanner, base);
    expect(dropped).toMatchObject({ unchangedCount: 30, added: [], removed: ["e3"], changed: [] });
    expect(dropped.refShifts).toEqual(["e4..e31→e3..e30"]);
  });

  it("reports moved elements as changed and a label that vanished as removed", () => {
    const status = makeElement({ text: "Error" });
    const delta = formatDeltaUiSnapshot(
      makeSnapshot([status, row(1)]),
      makeSnapshot([
        makeElement({ text: "" }),
        row(1, { bounds: { left: 0, top: 600, right: 1000, bottom: 690 } }),
      ]),
    );
    expect(delta.removed).toEqual(["e1"]);
    expect(delta.changed).toEqual(['e2 Button "Row 1" #row @(500,645) [click]']);
    expect(delta.added).toEqual([]);
  });

  it("carries truncation and cleanup warnings, and rejects snapshots of different devices", () => {
    const base = makeSnapshot(rows);
    expect(
      formatDeltaUiSnapshot(base, makeSnapshot(rows, { truncated: true, cleanupWarning: "rm failed" })),
    ).toMatchObject({ truncated: true, cleanupWarning: "rm failed" });
    expect(() => formatDeltaUiSnapshot(base, makeSnapshot(rows, { serial: "OTHER" }))).toThrowError(
      /different devices/,
    );
  });
});

describe("UiSnapshotCache history and formatUiSnapshotWithDelta", () => {
  const base = makeSnapshot([row(0), row(1)]);
  const current = makeSnapshot([row(0), row(1, { text: "Done" })]);
  const entry = { snapshot: base, maxNodes: 200, guardMode: "strict" as const };
  const request = { sinceStateHash: base.stateHash, guardMode: "strict" as const };

  it("produces a delta after the current capture was cached and the base invalidated by an action", () => {
    const cache = new UiSnapshotCache();
    cache.set("PIX-001", entry);
    cache.invalidate("PIX-001");
    cache.set("PIX-001", { ...entry, snapshot: current });
    expect(formatUiSnapshotWithDelta(current, { ...request, cache })).toMatchObject({
      format: "delta",
      baseStateHash: base.stateHash,
      stateHash: current.stateHash,
      unchangedCount: 1,
    });
  });

  it("never serves another serial, guardMode or maxNodes, nor an expired, cleared or closed base", () => {
    let nowMs = 1_000;
    const cache = new UiSnapshotCache({ ttlMs: 5_000, now: () => nowMs });
    const miss = { format: "compact", deltaFallback: "cache_miss" };
    expect(formatUiSnapshotWithDelta(current, { ...request, cache })).toMatchObject(miss);

    cache.set("PIX-001", { ...entry, guardMode: "open" });
    expect(cache.getByStateHash("PIX-001", base.stateHash, 200, "open")?.snapshot).toBe(base);
    expect(cache.getByStateHash("PIX-001", base.stateHash, 200, "strict")).toBeUndefined();
    expect(cache.getByStateHash("PIX-001", base.stateHash, 50, "open")).toBeUndefined();
    expect(cache.getByStateHash("OTHER", base.stateHash, 200, "open")).toBeUndefined();
    expect(formatUiSnapshotWithDelta(current, { ...request, cache })).toMatchObject(miss);

    cache.set("PIX-001", entry);
    expect(formatUiSnapshotWithDelta(current, { ...request, cache, maxNodes: 50 })).toMatchObject(miss);
    expect(
      formatUiSnapshotWithDelta(makeSnapshot(current.elements, { serial: "OTHER" }), { ...request, cache }),
    ).toMatchObject(miss);

    nowMs += 5_001;
    cache.set("PIX-001", { ...entry, snapshot: current });
    expect(formatUiSnapshotWithDelta(current, { ...request, cache })).toMatchObject(miss);

    cache.set("PIX-001", entry);
    cache.clear();
    expect(cache.getByStateHash("PIX-001", base.stateHash, 200, "strict")).toBeUndefined();
    cache.set("PIX-001", entry);
    cache.close();
    expect(cache.getByStateHash("PIX-001", base.stateHash, 200, "strict")).toBeUndefined();
  });

  it("falls back explicitly on an unknown hash and on rotation", () => {
    const cache = new UiSnapshotCache();
    cache.set("PIX-001", entry);
    const { elements } = formatCompactUiSnapshot(current);
    expect(
      formatUiSnapshotWithDelta(current, { ...request, cache, sinceStateHash: "feedfacefeedface" }),
    ).toMatchObject({ format: "compact", deltaFallback: "hash_mismatch", elements });
    expect(
      formatUiSnapshotWithDelta(makeSnapshot(current.elements, { rotation: 1 }), { ...request, cache }),
    ).toMatchObject({ format: "compact", deltaFallback: "rotation_changed", elements });
  });

  it("bounds history per serial and across serials", () => {
    const cache = new UiSnapshotCache({ maxEntries: 1 });
    const snaps = Array.from({ length: 5 }, (_, i) => makeSnapshot([row(i)]));
    for (const snapshot of snaps) {
      cache.set("PIX-001", { ...entry, snapshot });
    }
    expect(cache.getHistory("PIX-001", 200, "strict").map((item) => item.snapshot)).toEqual(
      snaps.slice(1).toReversed(),
    );
    cache.set("OTHER", { ...entry, snapshot: makeSnapshot([row(0)], { serial: "OTHER" }) });
    expect(cache.getHistory("PIX-001", 200, "strict")).toEqual([]);
  });
});

describe("smart settle", () => {
  const button = makeElement({ clickable: true, text: "Go" });
  const assess = (...elements: UiElement[]) => assessUiReadiness({ elements });

  it("distinguishes empty, splash and actionable screens", () => {
    expect(assess()).toEqual({ ready: false, reason: "empty" });
    expect(assess(makeElement(), makeElement()).reason).toBe("splash_like");
    for (const key of ["clickable", "longClickable", "editable", "scrollable", "checkable"]) {
      const control = makeElement({ [key]: true });
      const usable = key === "editable" || key === "scrollable";
      expect(assess(control)).toEqual({ ready: usable, reason: usable ? "ok" : "splash_like" });
      expect(assess(control, makeElement()).reason).toBe(usable ? "ok" : "splash_like");
      expect(assess(control, makeElement({ class: "ProgressBar" })).reason)
        .toBe(key === "editable" ? "ok" : "loading_indicator");
      for (const label of ["text", "contentDesc", "paneTitle", "errorText"]) {
        expect(assess(makeElement({ [key]: true, [label]: "Go" }))).toEqual({ ready: true, reason: "ok" });
      }
    }
  });

  it("distinguishes loading labels from passive content alongside an indicator", () => {
    const bar = makeElement({ class: "ProgressBar" });
    expect(assess(bar, makeElement({ text: "Loading..." })).reason).toBe("loading_indicator");
    expect(assess(bar, makeElement(), makeElement({ text: "Inbox" })).reason).toBe("ok");
  });

  it("keeps XML indicators out of refs and hash while retaining readiness", () => {
    const snapshot = parseUiHierarchyXml(`<hierarchy rotation="0">
      <node class="Button" clickable="true" bounds="[0,0][100,50]" />
      <node class="ProgressBar" resource-id="app:id/circular_progress" bounds="[0,50][100,70]" />
    </hierarchy>`);
    const plain = parseUiHierarchyXml('<hierarchy rotation="0"><node class="Button" clickable="true" bounds="[0,0][100,50]" /></hierarchy>');
    expect(snapshot.elements).toEqual(plain.elements);
    expect(snapshot.stateHash).toBe(plain.stateHash);
    expect(assessUiReadiness(snapshot)).toEqual({ ready: false, reason: "loading_indicator" });
    expect(assessUiReadiness(plain).reason).toBe("splash_like");
    const passive = parseUiHierarchyXml('<hierarchy rotation="0"><node class="ProgressBar" bounds="[0,0][100,50]" /></hierarchy>');
    expect(passive.elements).toEqual([]);
    expect(assessUiReadiness(passive).reason).toBe("loading_indicator");
  });

  it("does not let scroll containers or disabled controls mask progress", () => {
    const scroll = makeElement({ class: "ScrollView", scrollable: true });
    const bar = makeElement({ class: "ProgressBar" });
    expect(assess(scroll)).toEqual({ ready: true, reason: "ok" });
    expect(assess(scroll, makeElement({ text: "Carregando..." }))).toEqual({ ready: false, reason: "loading_text" });
    expect(assess(scroll, bar, makeElement({ clickable: true, enabled: false })).reason).toBe("loading_indicator");
    expect(assess({ ...scroll, enabled: false }, bar, makeElement({ clickable: true, enabled: false })).reason)
      .toBe("loading_indicator");
    expect(assess(scroll, bar, makeElement({ editable: true })).ready).toBe(true);
  });

  it("accepts static alerts and actionable dialogs", () => {
    const message = makeElement({ resourceId: "android:id/message", text: "Unavailable" });
    expect(assess(message).ready).toBe(true);
    expect(assess(makeElement({ resourceId: "android:id/alertTitle", text: "Warning" }), message).ready).toBe(true);
    expect(assess(button, makeElement({ text: "Please wait" })).ready).toBe(true);
  });

  it.each(["ProgressIndicator", "Skeleton", "Shimmer", "Loading", "Loader", "Indeterminate"])(
    "recognizes %s by class or id", (name) => {
      expect(assess(button, makeElement({ class: name })).ready).toBe(true);
      expect(assess(makeElement({ class: name })).reason).toBe("loading_indicator");
      expect(assess(makeElement({ resourceId: name.toLowerCase() })).reason).toBe("loading_indicator");
    },
  );

  it.each([
    { class: "android.widget.Spinner", text: "Brasil" },
    { class: "androidx.swiperefreshlayout.widget.SwipeRefreshLayout", resourceId: "swipeRefresh" },
    { class: "com.loader.Button", resourceId: "com.acme.downloader:id/ok" },
    { resourceId: "btn_uploader" }, { resourceId: "downloading" }, { resourceId: "in_progress_tab" },
    { class: "ProgressBar", resourceId: "storage_bar" }, { class: "ProgressBar" },
  ])("allows interactive content with %o", fields => {
    expect(assess(button, makeElement(fields)).ready).toBe(true);
  });

  it("detects passive progress and explicit loading overlays", () => {
    expect(assess(makeElement(), makeElement(), makeElement({ class: "ProgressBar" })).reason)
      .toBe("loading_indicator");
    for (const resourceId of ["loadingOverlay", "card_skeleton", "shimmer-row", "circular_progress", "indeterminate"]) {
      expect(assess(makeElement({ class: "ProgressBar", resourceId })).reason).toBe("loading_indicator");
    }
  });

  it("ignores disabled indicators, sliders and numeric progress", () => {
    for (const el of [
      makeElement({ class: "Spinner", enabled: false }),
      ...["SeekBar", "Slider"].map((name) => makeElement({ class: name, resourceId: "progress" })),
      ...["33%", "12,5", "2.5%", "1:20"].map((text) => makeElement({ class: "ProgressBar", text })),
    ]) expect(assess(button, el).ready).toBe(true);
  });

  it("matches standalone loading messages on sparse or passive screens", () => {
    for (const text of ["Carregando...", " loading ", "Aguarde", "Please  wait", "buscando", "Searching",
      "Conectando", "connecting", "Inicializando", "Initializing"]) {
      expect(assess(makeElement({ contentDesc: text })).reason).toBe("loading_text");
    }
    const loading = makeElement({ text: "Loading..." });
    expect(assess(loading, loading, loading, loading).reason).toBe("loading_text");
    expect(assess(button, button, button, loading).ready).toBe(true);
    expect(assess(button, makeElement({ text: "Loading settings" })).ready).toBe(true);
  });

  const node = { class: "TextView", bounds: [0, 0, 100, 50], text: "Welcome" };
  const ready = { ...node, class: "Button", clickable: true };
  const spinner = { ...node, class: "LoadingSpinner", text: "" };
  function setup(frames: (typeof node)[][], polling = false, blockAt = 0) {
    let reads = 0;
    const { transport } = makeUiMockTransport({
      shellHandler(cmd) {
        const activity = cmd.includes("activities");
        if (activity) reads++;
        const stdout = activity ? (reads === blockAt ? SENSITIVE_ACTIVITIES_DUMP : SAFE_ACTIVITIES_DUMP) : SAFE_WINDOWS_DUMP;
        return { stdout, stderr: "", exitCode: 0, truncated: false };
      },
    });
    let index = 0;
    const frame = () => {
      const nodes = frames[Math.min(index++, frames.length - 1)]!;
      return { ok: true, nodes, totalNodes: nodes.length, rotation: 0, elapsedMs: 0 };
    };
    const waitSettle = vi.fn(async () => ({ ...frame(), op: "wait_settle" }));
    const captureTree = vi.fn(async () => ({ ...frame(), op: "tree" }));
    const sleep = vi.fn(async (_ms: number) => undefined);
    const run = (settleTimeoutMs = 1500, waitForReady?: boolean, maxNodes = 200) =>
      captureSettledUiSnapshotInQueue(transport, "PIX-001", {
        settleTimeoutMs, maxNodes, ...(waitForReady === undefined ? {} : { waitForReady }), sleep, guardOptions: { mode: "strict" },
        uiDaemonManager: { waitSettle, captureTree, isAvailable: async () => !polling } as unknown as
          import("../../src/core/ui/ui-daemon.js").UiDaemonManager,
      });
    return { run, sleep, waitSettle, captureTree };
  }

  it.each([true, false])("waits through stable splash and spinner, polling=%s", async (polling) => {
    const { run, sleep, captureTree } = setup([[node], [node], [spinner], [spinner], [ready]], polling);
    const result = await run();
    expect(result.snapshot.elements.map(el => el.class)).toEqual(["Button"]);
    expect(sleep).toHaveBeenCalledTimes(5);
    expect(captureTree).toHaveBeenCalledTimes(polling ? 6 : 5);
  });

  it("drops decorative daemon nodes before assigning refs and applying the cap", async () => {
    const { run, sleep } = setup([[spinner, ready]]);
    const result = await run(500, true, 1);
    expect(result.snapshot.elements.map(el => [el.ref, el.class])).toEqual([["e1", "Button"]]);
    expect(result.snapshot.truncated).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("returns immediately for a ready daemon tree and supports opting out", async () => {
    const fast = setup([[ready]]);
    await fast.run();
    expect(fast.waitSettle).toHaveBeenCalledWith(expect.anything(), "PIX-001",
      expect.objectContaining({ waitLoading: true, minInteractiveNodes: 1 }));
    expect(fast.sleep).not.toHaveBeenCalled();
    const optOut = setup([[]]);
    await optOut.run(500, false);
    expect(optOut.sleep).not.toHaveBeenCalled();
  });

  it("subtracts time spent inside the daemon before polling", async () => {
    const { run, sleep, waitSettle, captureTree } = setup([[node]]);
    waitSettle.mockResolvedValueOnce({ op: "wait_settle", ok: true, nodes: [node], totalNodes: 1, rotation: 0, elapsedMs: 450 });
    await run(500);
    expect(sleep).not.toHaveBeenCalled();
    expect(captureTree).not.toHaveBeenCalled();
  });

  it("rechecks access when the final sleep overruns and a sensitive app opens", async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => { clock.mockRestore(); });
    const { run, sleep, captureTree } = setup([[node]], false, 3);
    sleep.mockImplementationOnce(async () => { now += 175; });
    await expect(run(175)).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(sleep.mock.calls).toEqual([[120]]);
    expect(captureTree).not.toHaveBeenCalled();
  });

  it.each([true, false])("returns the last guarded tree, polling=%s", async (polling) => {
    const { run, sleep } = setup([[], [node]], polling);
    expect((await run(175)).snapshot.elements[0]?.text).toBe("Welcome");
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(polling ? [120, 55] : [120]);
  });

  it("propagates a blocked retry post-flight without another capture", async () => {
    const { run, captureTree, sleep } = setup([[node], [ready]], false, 4);
    await expect(run()).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(captureTree).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});

describe("daemon wait_settle confirmation", () => {
  it.each(["launch", "GestureStub", "wrong package", "overlay", "rotation"])("guards expectedPackage during %s", async scenario => {
    let launched = false;
    const { transport } = makeUiMockTransport({
      shellHandler(cmd) {
        const activity = cmd.includes("activities");
        let stdout = activity ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP;
        if (scenario === "GestureStub") stdout = stdout.replace("StatusBar", "GestureStubRight");
        if (!launched) stdout = stdout.replaceAll("com.example.notes", "com.example.launcher");
        else if (scenario === "wrong package") stdout = stdout.replaceAll("com.example.notes", "com.other.app");
        else if (scenario === "overlay") stdout = stdout.replace("StatusBar", "Overlay")
          .replace("com.android.systemui", "com.example.overlay");
        else if (scenario !== "GestureStub") stdout = stdout.replace("fillx84) fl=", "fillx84) ty=STATUS_BAR fl=");
        if (!activity && scenario === "rotation") stdout += launched ? "  mRotation=1\n" : "  mRotation=0\n";
        return { stdout, stderr: "", exitCode: 0, truncated: false };
      },
    });
    const splash = { ok: true, package: "com.example.notes", rotation: 0, nodes: [], totalNodes: 0 };
    const captureTree = vi.fn(async () => ({
      ...splash, op: "tree", totalNodes: 1,
      nodes: [{ class: "Button", text: "Ready", clickable: true, bounds: [0, 0, 50, 50] }],
    }));
    const manager = {
      isAvailable: async () => true,
      waitSettle: async () => {
        launched = true;
        captureTree.mockResolvedValueOnce({ ...splash, op: "tree" });
        return { ...splash, op: "wait_settle", elapsedMs: 100 };
      },
      captureTree,
    };
    const snapshotCache = new UiSnapshotCache();
    const sleep = vi.fn(async () => undefined);
    const options = {
      expectedPackage: "com.example.notes", settleTimeoutMs: 1500, snapshotCache, sleep,
      guardOptions: { mode: "strict" as const },
      uiDaemonManager: manager as unknown as import("../../src/core/ui/ui-daemon.js").UiDaemonManager,
    };
    const snapshot = await captureSettledUiSnapshot(transport, "PIX-001", options);
    if (scenario === "launch" || scenario === "GestureStub") {
      expect(snapshot.elements[0]?.text).toBe("Ready");
      expect(captureTree).toHaveBeenCalledTimes(3);
      expect(sleep).toHaveBeenCalledTimes(2);
      expect(snapshotCache.get("PIX-001")?.snapshot).toEqual(snapshot);
    } else {
      expect(snapshotCache.get("PIX-001")).toBeUndefined();
      launched = false;
      expect((await captureSettledUiSnapshotInQueue(transport, "PIX-001", options)).contextChangedDuringCapture).toBe(true);
      expect(captureTree).not.toHaveBeenCalled();
    }
  });

  it.each(["stable", "cross", "blocked", "drift", "offline", "expired", "timedOut", "late", "slowGuard"])("handles %s after Activity change", async (scenario) => {
    let now = 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    onTestFinished(() => { clock.mockRestore(); });
    let read = 0;
    const { transport, shellSpy } = makeUiMockTransport({
      shellHandler(cmd) {
        const activity = cmd.includes("activities");
        if (activity) read++;
        if (scenario === "slowGuard" && activity && read === 3) now += 300;
        let stdout = activity ? SAFE_ACTIVITIES_DUMP : SAFE_WINDOWS_DUMP;
        if (read > 1) stdout = stdout.replaceAll("MainActivity", "SearchActivity");
        if (scenario === "cross" && read > 1) stdout = stdout.replaceAll("com.example.notes", "com.other.app");
        if (scenario === "blocked" && read === 3 && activity) stdout = SENSITIVE_ACTIVITIES_DUMP;
        if (scenario === "drift" && read === 3) stdout = stdout.replaceAll("SearchActivity", "ThirdActivity");
        return { stdout, stderr: "", exitCode: 0, truncated: false };
      },
    });
    const tree = { ok: true, package: "com.example.notes", rotation: 0, nodes: [
      { class: "Button", clickable: true, bounds: [0, 0, 50, 50] },
    ], totalNodes: 1 };
    const captureTree = vi.fn(async () => {
      if (scenario === "offline") throw new Error("daemon offline");
      now += scenario === "late" ? 50 : 10;
      return { ...tree, op: "tree", nodes: tree.nodes.map(node => ({ ...node, text: "Search" })) };
    });
    const skip = ["cross", "expired", "timedOut"].includes(scenario);
    const manager = { captureTree, waitSettle: async () => ({
      ...tree, op: "wait_settle", elapsedMs: scenario === "expired" ? 500 : 450, timedOut: scenario === "timedOut",
    }) };
    const result = captureSettledUiSnapshotInQueue(transport, "PIX-001", {
      settleTimeoutMs: 500, timeoutMs: 4000, guardOptions: { mode: "strict", timeoutMs: 3000 },
      uiDaemonManager: manager as unknown as import("../../src/core/ui/ui-daemon.js").UiDaemonManager,
    });
    if (scenario === "blocked") await expect(result).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    else await expect(result).resolves.toMatchObject({
      usedDaemonWaitSettle: true, contextChangedDuringCapture: scenario !== "stable" && scenario !== "slowGuard",
    });
    if (scenario === "slowGuard") {
      const confirmed = await result;
      expect(confirmed.snapshot.elements[0]?.text).toBe("Search");
      expect(confirmed.windowContext?.currentFocusWindows).toContainEqual(expect.stringContaining("SearchActivity"));
    }
    if (!skip) {
      expect(captureTree).toHaveBeenCalledWith(transport, "PIX-001", expect.objectContaining({ timeoutMs: 50 }));
    }
    expect(read).toBe(skip || scenario === "offline" || scenario === "late" ? 2 : 3);
    expect(shellSpy.mock.calls.map(([, , opts]) => opts.timeoutMs))
      .toEqual(read === 3 ? [3000, 3000, 3000] : [3000, 3000]);
    expect(captureTree).toHaveBeenCalledTimes(skip ? 0 : 1);
  });
});
