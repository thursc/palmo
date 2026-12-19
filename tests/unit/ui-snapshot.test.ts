import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type {
  AdbNoneProtocolProcess,
  AdbShellProtocolProcess,
} from "@yume-chan/adb";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  captureUiSnapshot,
  computeUiStateHash,
  decodeXmlEntities,
  parseUiBounds,
  parseUiHierarchyXml,
  resolveUiAccessOptions,
  simplifyAndroidClassName,
  type UiElement,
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
    return await options.shellHandler(cmd);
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
    const commands: string[] = [];
    const { transport, enqueueSpy } = makeUiMockTransport({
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

    // Order: pre-flight (2 dumpsys) -> uiautomator dump -> cat -> post-flight (2 dumpsys) -> rm -f
    expect(commands).toHaveLength(7);
    expect(commands[0]).toContain("dumpsys activity activities");
    expect(commands[1]).toContain("dumpsys window windows");
    expect(commands[2]).toContain("'uiautomator' 'dump'");
    expect(commands[3]).toContain("'cat'");
    expect(commands[4]).toContain("dumpsys activity activities");
    expect(commands[5]).toContain("dumpsys window windows");
    expect(commands[6]).toContain("'rm' '-f'");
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
