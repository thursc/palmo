import { withGuardDumps } from "../helpers/guard-mock.js";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { TangoAdbTransport, type AdbSessionLike, type AdbTransport } from "../../src/core/adb/transport.js";
import { resolveUiDaemonCachePath } from "../../src/core/paths.js";
import { PalmoError } from "../../src/core/types.js";
import {
  assessUiReadiness,
  captureSettledUiSnapshot,
  captureUiSnapshot,
  formatCompactUiSnapshot,
  parseUiHierarchyXml,
} from "../../src/core/ui/snapshot.js";
import {
  UI_DAEMON_REMOTE_PATH,
  UiDaemonManager,
  UiDaemonSession,
  convertDaemonTreeToUiSnapshot,
  resolveUiDaemonDexPath,
  resolveUiDaemonMode,
  verifyUiDaemonDex,
  type UiDaemonProcessLike,
  type UiDaemonTreeResponse,
} from "../../src/core/ui/ui-daemon.js";

import { parseDaemonNode } from "../../src/core/ui/daemon/tree-mapper.js";

describe("Android helper source contracts", () => {
  const java = readFileSync(new URL("../../android-helper/src/dev/palmo/UiDaemon.java", import.meta.url), "utf8").replaceAll("\r\n", "\n");

  it("waits for textless wrappers and skeletons with one isolated control", () => {
    const condition = java.match(/empty = smart && [^;]+;/)?.[0].replace(/\s+/g, " ");
    expect(condition).toBe("empty = smart && (state.totalNodes == 0 " +
      "|| (state.interactiveNodes < req.minInteractiveNodes && (state.textNodes == 0 || state.totalNodes <= 2)) " +
      "|| (state.textNodes == 0 && state.interactiveNodes <= 1));");
  });

  it("resolves hybrid prefetch only on API 33+ with legacy child lookup", () => {
    expect(java).toContain("Build.VERSION.SDK_INT >= 33 ? findPrefetchChild() : null");
    expect(java).toContain('getMethod("getChild", int.class, int.class)');
    expect(java).toContain('getField("FLAG_PREFETCH_DESCENDANTS_HYBRID")');
    expect(java).toContain("PREFETCH_CHILD.invoke(node, index, HYBRID)");
    expect(java).toContain("return node.getChild(index)");
    expect(java).toContain("childAt(node, i)");
  });

  it("intersects a fresh node rect and passes the scroll viewport to children", () => {
    expect(java).toMatch(/Rect bounds = new Rect\(\);\s+node.getBoundsInScreen\(bounds\);\s+if \(!bounds.intersect\(clip\)/);
    expect(java).toContain("boolean emit = visible || state.includeInvisible");
    expect(java).toContain("traverseNode(child, depth + 1, state, node.isScrollable() ? bounds : clip)");
    expect(java).toContain("display.getRealSize(size)");
    expect(java).toContain("window.getBoundsInScreen(bounds)");
    expect(java).toContain("!bounds.intersect(display)");
  });

  it("anchors capture to the active root and recycles filtered windows and overlay roots", () => {
    expect(java).toContain("Integer.compare(b.getLayer(), a.getLayer())");
    expect(java).toMatch(/root = activeRoot\(\);\s+if \(root == null\) root = windowRoot\(windows\)/);
    expect(java).toContain("CharSequence activePackage = root.getPackageName()");
    expect(java.match(/state\.rootPackage = /g)).toHaveLength(1);
    expect(java).toMatch(/for \(int i = windows.size\(\) - 1; i >= 0; i--\) \{\s+AccessibilityWindowInfo window = windows.get\(i\);\s+if \(window.getLayer\(\) <= active.getLayer\(\)\) continue;/);
    expect(java).toContain("window.getId() == active.getId()");
    expect(java).toContain("type != AccessibilityWindowInfo.TYPE_APPLICATION && type != AccessibilityWindowInfo.TYPE_SYSTEM");
    expect(java).toContain("if (isSystemBar(window, bounds, display, overlay.getPackageName()))");
    expect(java).toContain("overlay.isVisibleToUser()");
    expect(java).toMatch(/finally \{\s+recycleNode\(overlay\)/);
    expect(java).toMatch(/finally \{\s+recycleNode\(root\);\s+recycleWindows\(windows\)/);
  });

  it("checks edge geometry for localized titles such as Barra de navegação only for SystemUI", () => {
    const filter = java.slice(java.indexOf("private static boolean isSystemBar"), java.indexOf("private static final Pattern SYSTEM_BAR"));
    expect(java).toContain('SYSTEM_UI_PACKAGE = "com.android.systemui"');
    expect(filter).toContain("window.getType() != AccessibilityWindowInfo.TYPE_SYSTEM");
    expect(filter).toContain("!SYSTEM_UI_PACKAGE.contentEquals(pkg)");
    expect(filter).toMatch(/SYSTEM_BAR.matcher\(title\).matches\(\)\) return true;\s+return hasSystemBarGeometry\(bounds, display\);/);
    expect(filter).toMatch(/boolean hasSystemBarGeometry\(Rect bounds, Rect display\) \{\s+return display.right/);
    expect(filter).toContain("bounds.bottom == display.bottom");
    expect(filter).toContain("bounds.right == display.right");
  });

  it("skips only inactive unfocused system bars before fetching overlay roots", () => {
    const loop = java.slice(java.indexOf("if (bounds.isEmpty() || !Rect.intersects"), java.indexOf("AccessibilityNodeInfo overlay = window.getRoot()"));
    expect(java).toContain("private final Set<Integer> confirmedSystemBarWindowIds = new HashSet<>()");
    const tree = java.slice(java.indexOf("private TraverseState readTree"), java.indexOf("private String handleTree"));
    expect(tree).toMatch(/for \(AccessibilityWindowInfo window : windows\) currentIds.add\(window.getId\(\)\);\s+confirmedSystemBarWindowIds.retainAll\(currentIds\);/);
    expect(loop).toMatch(/type == AccessibilityWindowInfo.TYPE_SYSTEM && !window.isActive\(\) && !window.isFocused\(\)\s+&& confirmedSystemBarWindowIds.contains\(window.getId\(\)\)\s+&& hasSystemBarGeometry\(bounds, display\)\) continue;/);
    expect(loop).not.toContain("window.getTitle()");
    expect(loop).toContain("confirmedSystemBarWindowIds.remove(window.getId());");
    expect(tree).toMatch(/overlay != null && overlay.getWindowId\(\) != root.getWindowId\(\)\s+&& overlay.isVisibleToUser\(\)\) \{\s+if \(isSystemBar\(window, bounds, display, overlay.getPackageName\(\)\)\) \{\s+if \(hasSystemBarGeometry\(bounds, display\)\) \{\s+confirmedSystemBarWindowIds.add\(window.getId\(\)\);/);
    expect(java).toMatch(/TraverseState readTree\(Request req\) \{\s+clearCacheSafe\(\)/);
  });

  it("tolerates display service errors during rotation and size queries", () => {
    expect(java).toMatch(/try \{\s+return display.getRotation\(\);\s+\} catch \(RuntimeException \w+\) \{\s+return null;/);
    expect(java).toMatch(/try \{\s+display.getRealSize\(size\);\s+\} catch \(RuntimeException \w+\) \{\s+return new Rect\(0, 0, Integer.MAX_VALUE, Integer.MAX_VALUE\);/);
  });

  it("marks truncation when an eligible overlay exceeds the exact traversal cap", () => {
    const capture = java.slice(java.indexOf("traverseNode(root, 0, state, viewport)"), java.indexOf("recycleNode(overlay)"));
    expect(capture).not.toContain("DEFAULT_MAX_TRAVERSE_NODES) return state");
    expect(capture).toMatch(/continue;\s+\}\s+if \(state.totalNodes >= DEFAULT_MAX_TRAVERSE_NODES\) \{\s+state.truncated = true;\s+break;\s+\}\s+traverseNode\(overlay, 0, state, bounds\);/);
  });

  it("guards the only error read and resolves optional API 28 metadata", () => {
    expect(java.match(/node\.getError\(\)/g)).toHaveLength(1);
    expect(java).toContain('if (!isPassword) appendOptionalText(state.nodesJson, "errorText", node.getError())');
    for (const method of ["getPaneTitle", "isHeading"]) {
      expect(java).toContain(`Build.VERSION.SDK_INT >= 28\n            ? findZeroArgMethod(AccessibilityNodeInfo.class, "${method}")`);
    }
  });
});

describe("daemon metadata", () => {
  const tree: UiDaemonTreeResponse = {
    ok: true, op: "tree", package: "mock", activity: "", rotation: 0,
    totalNodes: 1, elapsedMs: 1, nodes: [],
  };
  const base = { bounds: [0, 0, 100, 80], editable: true };
  const meta = { errorText: "Invalid", paneTitle: "Form", heading: true };
  it("preserves useful semantic nodes and omits empty values", () => {
    const node = parseDaemonNode({ ...base, editable: false, ...meta });
    expect(node).toMatchObject(meta);
    const snap = convertDaemonTreeToUiSnapshot("mock", { ...tree, nodes: [node] });
    expect(snap.elements[0]).toMatchObject(meta);
    expect(formatCompactUiSnapshot(snap).elements[0]).toContain('err="Invalid" pane="Form" h');
    const blank = { errorText: " ", paneTitle: "", heading: false };
    expect(parseDaemonNode({ ...base, ...blank })).toStrictEqual(parseDaemonNode(base));
    const plain = parseDaemonNode(base);
    const convert = (n: typeof plain) => convertDaemonTreeToUiSnapshot("mock", { ...tree, nodes: [n] }).elements;
    expect(convert({ ...plain, ...blank })).toStrictEqual(convert(plain));
  });
  it("masks errors independently at both daemon boundaries", () => {
    const secret = { password: true, errorText: "secret", text: "secret", contentDesc: "secret" };
    const node = parseDaemonNode({ ...base, ...secret });
    expect(node).not.toHaveProperty("errorText");
    const snap = convertDaemonTreeToUiSnapshot("mock", { ...tree, nodes: [{ ...node, ...secret }] });
    expect(snap.elements[0]).not.toHaveProperty("errorText");
    expect(JSON.stringify(snap)).not.toContain("secret");
  });
});

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "palmo-ui-daemon-test-"));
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

const SAFE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}",
  "  KeyguardController:",
  "    mKeyguardShowing=false",
  "    mAodShowing=false",
].join("\n");

const SAFE_WINDOWS = [
  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
  "  Window #0 Window{222 u0 com.example.notes/com.example.notes.MainActivity}:",
  "    mOwnerUid=10123 package=com.example.notes",
  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
  "    mAttrs={(0,0)(fillxfill) fl=0x81810100}",
  "  mCurrentFocus=Window{222 u0 com.example.notes/com.example.notes.MainActivity}",
  "  mFocusedApp=ActivityRecord{abc123 u0 com.example.notes/.MainActivity t10}",
].join("\n");

const SENSITIVE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{def999 u0 com.nu.production/.MainActivity t20}",
  "  KeyguardController:",
  "    mKeyguardShowing=false",
  "    mAodShowing=false",
].join("\n");

const FALLBACK_XML = `<?xml version='1.0' encoding='UTF-8'?>
<hierarchy rotation="0">
  <node index="0" text="Fallback Button" resource-id="com.example.notes:id/fallback" class="android.widget.Button" clickable="true" enabled="true" bounds="[10,20][210,120]" />
</hierarchy>`;

function createFakeDaemonProcess(
  onRequest: (
    req: Record<string, unknown>,
    emit: (text: string) => void,
    emitBytes: (bytes: Uint8Array) => void,
  ) => void | Promise<void>,
): {
  readonly proc: UiDaemonProcessLike;
  readonly receivedLines: string[];
  readonly killSpy: ReturnType<typeof vi.fn>;
  readonly stdinCloseSpy: ReturnType<typeof vi.fn>;
  readonly closeAdbSpy: ReturnType<typeof vi.fn>;
  readonly emitRaw: (bytes: Uint8Array) => void;
  readonly closeStdout: () => void;
} {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const receivedLines: string[] = [];
  let pendingStdin = "";
  let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stdoutClosed = false;
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>((res) => {
    resolveExit = res;
  });

  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    },
    cancel() {
      stdoutClosed = true;
    },
  });

  const emitRaw = (bytes: Uint8Array): void => {
    if (!stdoutClosed && stdoutController !== null) {
      stdoutController.enqueue(bytes);
    }
  };
  const emit = (text: string): void => {
    emitRaw(encoder.encode(text));
  };
  const closeStdout = (): void => {
    if (!stdoutClosed && stdoutController !== null) {
      stdoutClosed = true;
      try {
        stdoutController.close();
      } catch {
        // Already closed.
      }
    }
  };

  const killSpy = vi.fn(() => {
    closeStdout();
    resolveExit(0);
  });
  const stdinCloseSpy = vi.fn(async () => {
    // EOF triggers daemon exit in real device.
  });
  const closeAdbSpy = vi.fn(async () => undefined);

  const proc: UiDaemonProcessLike = {
    stdin: {
      write: async (chunk) => {
        pendingStdin += decoder.decode(chunk);
        while (true) {
          const idx = pendingStdin.indexOf("\n");
          if (idx === -1) break;
          const line = pendingStdin.slice(0, idx).trim();
          pendingStdin = pendingStdin.slice(idx + 1);
          if (line.length === 0) continue;
          receivedLines.push(line);
          const parsed = JSON.parse(line) as Record<string, unknown>;
          await onRequest(parsed, emit, emitRaw);
        }
      },
      close: stdinCloseSpy,
    },
    stdout,
    exited,
    kill: killSpy,
    closeAdb: closeAdbSpy,
  };

  return { proc, receivedLines, killSpy, stdinCloseSpy, closeAdbSpy, emitRaw, closeStdout };
}

function makeMockTransport(options: {
  activities?: string | (() => string);
  windows?: string | (() => string);
  xml?: string;
} = {}): {
  readonly transport: AdbTransport;
  readonly shellSpy: ReturnType<typeof vi.fn>;
} {
  const shellSpy = vi.fn(withGuardDumps(async (command) => {
    if (command.includes("dumpsys") && command.includes("activity")) {
      const out =
        typeof options.activities === "function"
          ? options.activities()
          : (options.activities ?? SAFE_ACTIVITIES);
      return { stdout: out, stderr: "", exitCode: 0, truncated: false };
    }
    if (command.includes("dumpsys") && command.includes("window")) {
      const out =
        typeof options.windows === "function"
          ? options.windows()
          : (options.windows ?? SAFE_WINDOWS);
      return { stdout: out, stderr: "", exitCode: 0, truncated: false };
    }
    if (command.includes("uiautomator") && command.includes("dump")) {
      return { stdout: "UI hierchary dumped to: /data/local/tmp/x.xml", stderr: "", exitCode: 0, truncated: false };
    }
    if (command.includes("cat") && command.includes(".xml")) {
      return { stdout: options.xml ?? FALLBACK_XML, stderr: "", exitCode: 0, truncated: false };
    }
    if (command.includes("rm") && command.includes("-f")) {
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    }
    return { stdout: "", stderr: "", exitCode: 0, truncated: false };
  }));

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => [{ serial: "MOCK-001", state: "device" as const }]),
    shell: shellSpy,
    getDeviceProps: vi.fn(async () => ({})),
    enqueue: vi.fn(async <T>(_serial: string, task: () => Promise<T>) => task()),
  };

  return { transport, shellSpy };
}

function writeFakeDex(dataDir: string, content = "fake-dex-bytes-v1", withSidecar = true): {
  readonly dexPath: string;
  readonly sha256: string;
} {
  const binDir = path.join(dataDir, "bin");
  mkdirSync(binDir, { recursive: true });
  const dexPath = resolveUiDaemonCachePath(dataDir);
  writeFileSync(dexPath, content);
  const sha256 = createHash("sha256").update(content).digest("hex");
  if (withSidecar) {
    writeFileSync(`${dexPath}.sha256`, `${sha256}  palmo-ui-daemon.dex\n`);
  }
  return { dexPath, sha256 };
}

describe("resolveUiDaemonMode, resolveUiDaemonDexPath, and verifyUiDaemonDex", () => {
  it("resolves auto/on/off modes and rejects invalid values", () => {
    expect(resolveUiDaemonMode({})).toBe("auto");
    expect(resolveUiDaemonMode({ PALMO_UI_DAEMON: "ON" })).toBe("on");
    expect(resolveUiDaemonMode({ PALMO_UI_DAEMON: " off " })).toBe("off");
    expect(resolveUiDaemonMode({ PALMO_UI_DAEMON: "off" }, "on")).toBe("on");
    expect(() => resolveUiDaemonMode({ PALMO_UI_DAEMON: "turbo" })).toThrow(PalmoError);
  });

  it("resolves DEX path from dataDir, env override, and rejects empty files and symlinks", async () => {
    const dir = createTempDir();
    expect(await resolveUiDaemonDexPath({ dataDir: dir })).toBeNull();

    const { dexPath } = writeFakeDex(dir);
    expect(await resolveUiDaemonDexPath({ dataDir: dir })).toBe(dexPath);
    expect(await resolveUiDaemonDexPath({ env: { PALMO_UI_DAEMON_PATH: dexPath } })).toBe(dexPath);

    const emptyPath = path.join(dir, "empty.dex");
    writeFileSync(emptyPath, "");
    expect(await resolveUiDaemonDexPath({ dexPath: emptyPath })).toBeNull();

    const linkDir = createTempDir();
    const linkBin = path.join(linkDir, "bin");
    mkdirSync(linkBin, { recursive: true });
    try {
      symlinkSync(dexPath, resolveUiDaemonCachePath(linkDir));
      expect(await resolveUiDaemonDexPath({ dataDir: linkDir })).toBeNull();
    } catch {
      // Skip symlink assertion on Windows environments without symlink privileges.
    }
  });

  it("verifies SHA-256 via sidecar, env, explicit option, and rejects mismatches", async () => {
    const dir = createTempDir();
    const { dexPath, sha256 } = writeFakeDex(dir, "dex-content", true);

    const verified = await verifyUiDaemonDex(dexPath);
    expect(verified.sha256).toBe(sha256);
    expect(verified.expectedSha256).toBe(sha256);

    const badSha = "0".repeat(64);
    await expect(
      verifyUiDaemonDex(dexPath, { env: { PALMO_UI_DAEMON_SHA256: badSha } }),
    ).rejects.toMatchObject({ code: "UI_DAEMON_CHECKSUM_MISMATCH" });

    writeFileSync(`${dexPath}.sha256`, "not-a-valid-hash\n");
    await expect(verifyUiDaemonDex(dexPath)).rejects.toMatchObject({
      code: "UI_DAEMON_CHECKSUM_MISMATCH",
    });

    const unpinnedDir = createTempDir();
    const unpinned = writeFakeDex(unpinnedDir, "local-dev-dex", false);
    const unpinnedResult = await verifyUiDaemonDex(unpinned.dexPath);
    expect(unpinnedResult.expectedSha256).toBeNull();
    expect(unpinnedResult.sha256).toBe(unpinned.sha256);
  });
});

describe("convertDaemonTreeToUiSnapshot", () => {
  it("converts daemon tree to UiElement schema matching XML parser stateHash and redacts password fields", () => {
    const xmlParsed = parseUiHierarchyXml(
      `<?xml version='1.0' encoding='UTF-8'?>
      <hierarchy rotation="0">
        <node index="0" text="Enter" resource-id="com.example.notes:id/ok" class="android.widget.Button" content-desc="Confirm" clickable="true" enabled="true" bounds="[100,200][300,300]" />
      </hierarchy>`,
    );

    const tree: UiDaemonTreeResponse = {
      ok: true,
      op: "tree",
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 2,
      elapsedMs: 14,
      nodes: [
        {
          class: "android.widget.Button",
          text: "Enter",
          contentDesc: "Confirm",
          resourceId: "com.example.notes:id/ok",
          bounds: [100, 200, 300, 300],
          clickable: true,
          scrollable: false,
          focused: false,
          enabled: true,
          password: false,
          checkable: false,
          checked: false,
        },
      ],
    };

    for (const [resourceId, ready] of [["storage_bar", true], ["circularProgress", true]] as const) {
      const snapshot = convertDaemonTreeToUiSnapshot("MOCK-001", {
        ...tree,
        nodes: [...tree.nodes, { ...tree.nodes[0]!, class: "android.widget.ProgressBar",
          resourceId, text: "", contentDesc: "", clickable: false }],
      });
      expect(assessUiReadiness(snapshot).ready).toBe(ready);
    }
    const loadingOnlySnapshot = convertDaemonTreeToUiSnapshot("MOCK-001", {
      ...tree,
      nodes: [{ ...tree.nodes[0]!, class: "android.widget.ProgressBar",
        resourceId: "circularProgress", text: "", contentDesc: "", clickable: false }],
    });
    expect(assessUiReadiness(loadingOnlySnapshot).ready).toBe(false);
    const snap = convertDaemonTreeToUiSnapshot("MOCK-001", tree, {
      capturedAt: "2026-12-25T00:00:00.000Z",
    });
    expect(snap.stateHash).toBe(xmlParsed.stateHash);
    expect(snap.elements).toEqual(xmlParsed.elements);

    const withPassword: UiDaemonTreeResponse = {
      ...tree,
      totalNodes: 1,
      nodes: [
        {
          class: "android.widget.EditText",
          text: "SuperSecret123!",
          contentDesc: "PasswordHintSecret456",
          resourceId: "com.example.notes:id/pwd",
          bounds: [10, 20, 400, 90],
          clickable: true,
          scrollable: false,
          focused: true,
          enabled: true,
          password: true,
          checkable: false,
          checked: false,
        },
      ],
    };

    const redactedSnap = convertDaemonTreeToUiSnapshot("MOCK-001", withPassword);
    expect(redactedSnap.elements[0]?.text).toBe("");
    expect(redactedSnap.elements[0]?.contentDesc).toBe("");
    expect(JSON.stringify(redactedSnap)).not.toContain("SuperSecret123!");
    expect(JSON.stringify(redactedSnap)).not.toContain("PasswordHintSecret456");
    expect(JSON.stringify(formatCompactUiSnapshot(redactedSnap))).not.toContain(
      "SuperSecret123!",
    );
    expect(JSON.stringify(formatCompactUiSnapshot(redactedSnap))).not.toContain(
      "PasswordHintSecret456",
    );
  });

  it("does not drop useful elements from 250 raw nodes / 100 useful nodes and propagates daemon truncated flag (B-5)", async () => {
    const rawNodes = Array.from({ length: 250 }, (_, i) => {
      const isUseful = i >= 150;
      return {
        class: isUseful ? "android.widget.Button" : "android.widget.FrameLayout",
        text: isUseful ? `Btn ${i}` : "",
        contentDesc: "",
        resourceId: "",
        bounds: [0, i * 4, 100, i * 4 + 4] as readonly [number, number, number, number],
        clickable: isUseful,
        scrollable: false,
        focused: false,
        enabled: true,
        password: false,
        checkable: false,
        checked: false,
      };
    });

    const dir = createTempDir();
    writeFakeDex(dir, "dex-b5", true);
    const { transport } = makeMockTransport();
    const sentRequests: Record<string, unknown>[] = [];
    const manager = new UiDaemonManager({
      dataDir: dir,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          sentRequests.push(req);
          if (req.op === "ping") {
            emit(`{"ok":true,"op":"ping","id":${String(req.id)},"elapsedMs":1}\n`);
          } else if (req.op === "tree") {
            emit(
              JSON.stringify({
                ok: true,
                op: "tree",
                id: req.id,
                package: "com.example.notes",
                activity: "",
                rotation: 0,
                totalNodes: 250,
                truncated: false,
                elapsedMs: 12,
                nodes: rawNodes,
              }) + "\n",
            );
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });

    const snap = await captureUiSnapshot(transport, "MOCK-001", {
      maxNodes: 200,
      uiDaemonManager: manager,
    });
    const treeReq = sentRequests.find((req) => req.op === "tree");
    expect(treeReq?.maxNodes).toBeUndefined();
    expect(snap.totalNodes).toBe(250);
    expect(snap.elementCount).toBe(100);
    expect(snap.truncated).toBe(false);

    // Daemon hitting its internal cap must propagate truncated: true even when useful < maxNodes.
    const daemonTruncated = convertDaemonTreeToUiSnapshot("MOCK-001", {
      ok: true,
      op: "tree",
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 4096,
      truncated: true,
      elapsedMs: 25,
      nodes: rawNodes.slice(240),
    }, { maxNodes: 200 });
    expect(daemonTruncated.elementCount).toBe(10);
    expect(daemonTruncated.truncated).toBe(true);

    // TypeScript post-filter cap must also set truncated: true.
    const tsTruncated = convertDaemonTreeToUiSnapshot("MOCK-001", {
      ok: true,
      op: "tree",
      package: "com.example.notes",
      activity: "",
      rotation: 0,
      totalNodes: 250,
      truncated: false,
      elapsedMs: 12,
      nodes: rawNodes,
    }, { maxNodes: 50 });
    expect(tsTruncated.elementCount).toBe(50);
    expect(tsTruncated.truncated).toBe(true);

    await manager.closeAll();
  });
});

describe("UiDaemonSession protocol and lifecycle", () => {
  it("counts bytes per line across fragmented UTF-8, split CRLF and coalesced frames", async () => {
    const activity = "\u00e9".repeat(65536);
    const line = JSON.stringify({ ok: true, op: "window", id: 1, activity });
    const bytes = Buffer.from(line);
    const fake = createFakeDaemonProcess((req, emit, emitBytes) => {
      if (req.id !== 1) return;
      for (let i = 0; i < bytes.length; i += 31) emitBytes(bytes.subarray(i, i + 31));
      emit("\r");
      emit('\n{"ok":true,"op":"window","id":2}\n');
    });
    const session = new UiDaemonSession({ serial: "mock", process: fake.proc, maxLineBytes: bytes.length });
    try {
      expect((await session.window()).activity).toBe(activity);
      expect((await session.window()).id).toBe(2);
    } finally {
      await session.close();
    }
  });

  it("rejects a fragmented line one byte over the limit", async () => {
    const fake = createFakeDaemonProcess((_, emit) => {
      emit('{"ok":true,"id":1,');
      emit('"op":"window"}\n');
    });
    const session = new UiDaemonSession({ serial: "mock", process: fake.proc, maxLineBytes: 31 });
    await expect(session.window()).rejects.toMatchObject({ code: "UI_DAEMON_PROTOCOL_ERROR" });
  });

  it.each(['{"ok":true', '"id":2}', '[]', 'null', '{"id":2,"ok":true,"op":"window"}'])(
    "rejects damaged or unterminated responses even on merged streams (%s)", async (bad) => {
      const fake = createFakeDaemonProcess((req, emit) => {
        if (req.op === "ping") emit('{"ok":true,"op":"ping","id":1}\n');
        if (req.op !== "window") return;
        emit(bad);
        if (bad.includes("window")) fake.closeStdout();
        else emit('\n{"ok":true,"op":"window","id":2}\n');
      });
      const session = new UiDaemonSession({ serial: "mock", process: fake.proc });
      await session.ping();
      await expect(session.window()).rejects.toMatchObject({ code: "UI_DAEMON_PROTOCOL_ERROR" });
      expect(fake.killSpy).toHaveBeenCalledOnce();
    },
  );

  it.each([true, false])("rejects excessive noise or noise on separate stdout (merged=%s)", async (merged) => {
    const fake = createFakeDaemonProcess((req, emit) => {
      if (req.op === "window") emit("W/art: warning\n".repeat(merged ? 9 : 1));
      emit(JSON.stringify({ ok: true, op: req.op, id: req.id }) + "\n");
    });
    const process = merged ? fake.proc : { ...fake.proc, stderr: new ReadableStream<Uint8Array>() };
    const session = new UiDaemonSession({ serial: "mock", process });
    await session.ping();
    await expect(session.window()).rejects.toMatchObject({ code: "UI_DAEMON_PROTOCOL_ERROR" });
    expect(fake.killSpy).toHaveBeenCalledOnce();
  });

  it("cancels a blocked write without interleaving quit or sending queued requests", async () => {
    const started = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const fake = createFakeDaemonProcess(async (req) => {
      if (req.op === "window") {
        started.resolve();
        await blocked.promise;
      }
    });
    const session = new UiDaemonSession({ serial: "mock", process: fake.proc });
    const requests = Promise.allSettled([session.window(), session.tree()]);
    await started.promise;
    await Promise.all([session.close(), session.close()]);
    expect((await requests).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    blocked.resolve();
    expect(fake.receivedLines).toHaveLength(1);
    expect(fake.killSpy).toHaveBeenCalledOnce();
    expect(fake.closeAdbSpy).toHaveBeenCalledOnce();
  });

  it("completes ping handshake tolerating startup banner noise and handles fragmented CRLF NDJSON", async () => {
    const encoder = new TextEncoder();
    const fake = createFakeDaemonProcess((req, _emit, emitBytes) => {
      if (req.op === "ping") {
        const payload = `WARNING: ART test banner\r\n{"ok":true,"op":"ping","id":${String(req.id)},"sdkInt":37,"elapsedMs":1}\r\n`;
        const bytes = encoder.encode(payload);
        emitBytes(bytes.subarray(0, 12));
        emitBytes(bytes.subarray(12, 35));
        emitBytes(bytes.subarray(35));
      } else if (req.op === "window") {
        emitBytes(
          encoder.encode(
            `{"ok":true,"op":"window","id":${String(req.id)},"package":"com.example.notes","activity":"","rotation":0,"elapsedMs":2}\n`,
          ),
        );
      }
    });

    const session = new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
    const pong = await session.ping();
    expect(pong.sdkInt).toBe(37);
    const win = await session.window();
    expect(win.package).toBe("com.example.notes");

    await session.close();
    expect(fake.receivedLines.some((l) => l.includes('"op":"quit"'))).toBe(true);
    expect(fake.stdinCloseSpy).toHaveBeenCalledTimes(1);
    expect(fake.killSpy).toHaveBeenCalledTimes(1);
    expect(fake.closeAdbSpy).toHaveBeenCalledTimes(1);
    expect(session.isOpen).toBe(false);
  });

  it("rejects on id mismatch, timeout, and cleans up process without leaving zombies", async () => {
    const badId = createFakeDaemonProcess((req, emit) => {
      emit(`{"ok":true,"op":"ping","id":${Number(req.id) + 99},"elapsedMs":0}\n`);
    });
    const badSession = new UiDaemonSession({ serial: "MOCK-001", process: badId.proc });
    await expect(badSession.ping()).rejects.toMatchObject({
      code: "UI_DAEMON_PROTOCOL_ERROR",
    });
    expect(badId.killSpy).toHaveBeenCalledTimes(1);

    const stalling = createFakeDaemonProcess(() => {
      // Intentionally never responds.
    });
    const slowSession = new UiDaemonSession({
      serial: "MOCK-001",
      process: stalling.proc,
      defaultTimeoutMs: 40,
    });
    await expect(slowSession.ping(40)).rejects.toMatchObject({
      code: "UI_DAEMON_TIMEOUT",
    });
    expect(stalling.stdinCloseSpy).toHaveBeenCalledTimes(1);
    expect(stalling.killSpy).toHaveBeenCalledTimes(1);
    expect(slowSession.isOpen).toBe(false);
  });
});

describe("UiDaemonManager warmUp", () => {
  it.each([true, false])("shares the ADB session with noneProtocol and tolerates stderr (cached=%s)", async (cached) => {
    const dataDir = createTempDir();
    const { sha256 } = writeFakeDex(dataDir);
    const fake = createFakeDaemonProcess((req, emit) => {
      if (req.op === "window") emit("W/art: runtime warning\r\n");
      emit(JSON.stringify({ ok: true, op: req.op, id: req.id }) + "\n");
    });
    const close = vi.fn(async () => undefined);
    const write = vi.fn(async ({ file }: { file: ReadableStream<Uint8Array> }) => {
      await file.pipeTo(new WritableStream());
    });
    const spawn = vi.fn(async () => ({
      stdin: { getWriter: () => ({ ...fake.proc.stdin, releaseLock: vi.fn() }) },
      output: fake.proc.stdout, exited: fake.proc.exited, kill: fake.proc.kill,
    }));
    const openAdbSession = vi.fn(async () => ({
      subprocess: { noneProtocol: { spawn, spawnWaitText: async () => cached ? sha256 : "" } },
      sync: async () => ({ write, dispose: async () => undefined }),
      close,
    } as unknown as AdbSessionLike));
    const manager = new UiDaemonManager({ dataDir });
    try {
      const session = await manager.getSession({ ...makeMockTransport().transport, openAdbSession }, "mock");
      expect(openAdbSession).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(cached ? 0 : 1);
      expect(spawn).toHaveBeenCalledOnce();
      await expect(session.window()).resolves.toMatchObject({ id: 2 });
    } finally {
      await manager.closeAll();
    }
    expect(close).toHaveBeenCalledOnce();
  });

  it.each(["success", "setup timeout", "ping timeout"])("bounds setup independently of ping (%s)", async (scenario) => {
    const dataDir = createTempDir();
    writeFakeDex(dataDir);
    const started = Promise.withResolvers<void>();
    const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const fake = createFakeDaemonProcess(async (req, emit) => {
      if (req.op !== "ping" || scenario === "ping timeout") return;
      await delay(90);
      emit(JSON.stringify({ ok: true, op: "ping", id: req.id }) + "\n");
    });
    const session = new UiDaemonSession({ serial: "mock", process: fake.proc });
    const ping = vi.spyOn(session, "ping");
    const manager = new UiDaemonManager({
      dataDir, pushTimeoutMs: 500, defaultTimeoutMs: 100,
      pushDex: async () => { started.resolve(); await delay(400); },
      sessionFactory: async () => {
        await delay(scenario === "setup timeout" ? 150 : 80);
        return session;
      },
    });
    vi.useFakeTimers();
    try {
      const pending = manager.getSession(makeMockTransport().transport, "mock");
      const checked = scenario === "success" ? expect(pending).resolves.toBe(session)
        : expect(pending).rejects.toMatchObject({ code: "UI_DAEMON_TIMEOUT" });
      await started.promise;
      await vi.advanceTimersByTimeAsync(600);
      await checked;
      if (scenario === "setup timeout") expect(ping).not.toHaveBeenCalled();
      else expect(ping).toHaveBeenCalledWith(100);
      if (scenario !== "success") {
        expect(fake.killSpy).toHaveBeenCalledOnce();
        expect(fake.closeAdbSpy).toHaveBeenCalledOnce();
      }
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
      await session.close();
    }
  });

  it("aborts a stalled spawn, closes ADB and kills a process returned after timeout", async () => {
    const dataDir = createTempDir();
    writeFakeDex(dataDir);
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<{ kill: typeof kill }>();
    const kill = vi.fn();
    const close = vi.fn();
    const openAdbSession = async () => ({
      close,
      subprocess: { noneProtocol: { spawn: (_cmd: string[], signal: AbortSignal) => {
        started.resolve(signal);
        return late.promise;
      } } },
    } as unknown as AdbSessionLike);
    const manager = new UiDaemonManager({ dataDir, pushTimeoutMs: 500, pushDex: vi.fn() });
    vi.useFakeTimers();
    try {
      const pending = manager.getSession({ ...makeMockTransport().transport, openAdbSession }, "mock");
      const checked = expect(pending).rejects.toMatchObject({ code: "UI_DAEMON_TIMEOUT" });
      const signal = await started.promise;
      await vi.advanceTimersByTimeAsync(500);
      await checked;
      expect(signal.aborted).toBe(true);
      expect(close).toHaveBeenCalledOnce();
      late.resolve({ kill });
      await vi.advanceTimersByTimeAsync(0);
      expect(kill).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
    }
  });

  function createSession(): UiDaemonSession {
    const fake = createFakeDaemonProcess((req, emit) => {
      emit(JSON.stringify({ ok: true, op: "ping", id: req.id, sdkInt: 37, elapsedMs: 1 }) + "\n");
    });
    return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
  }

  it.each(["shell", "legacy", "mock", "retry"])("checks the DEX with an occupied queue and reuses the session (%s)", async (protocol) => {
    const dataDir = createTempDir();
    const { sha256 } = writeFakeDex(dataDir);
    const result = { stdout: sha256, stderr: "", exitCode: 0, truncated: false };
    const spawnWaitText = vi.fn(async () => protocol === "legacy" ? result.stdout : result);
    const close = vi.fn(async () => undefined);
    if (protocol === "retry") spawnWaitText.mockRejectedValueOnce(new Error("transient"));
    const write = vi.fn(async ({ file }: { file: ReadableStream<Uint8Array> }) => {
      await file.pipeTo(new WritableStream());
    });
    const adb = {
      sync: async () => ({ write, dispose: async () => undefined }),
      subprocess: {
        shellProtocol: protocol === "shell" || protocol === "retry" ? { isSupported: true, spawnWaitText }
          : { isSupported: false, spawnWaitText: async () => { throw new Error("unsupported"); } },
        noneProtocol: protocol === "legacy" ? { spawnWaitText } : {},
      },
      disconnected: new Promise<void>(() => {}), close,
    } as unknown as AdbSessionLike;
    const transport = new TangoAdbTransport({
      client: { createAdb: async () => adb, getDevices: async () => [] },
    });
    if (protocol === "mock") vi.spyOn(transport, "shell").mockResolvedValue(result);
    const session = createSession();
    const sessionFactory = vi.fn(async () => session);
    const manager = new UiDaemonManager({ dataDir, sessionFactory });
    try {
      const warming = manager.warmUp("MOCK-001", { transport });
      await transport.enqueue("MOCK-001", async () => {
        expect(await warming).toBe(true);
        expect(await manager.getSession(transport, "MOCK-001")).toBe(session);
      });
      expect(write).toHaveBeenCalledTimes(protocol === "retry" ? 1 : 0);
      if (protocol === "mock") {
        expect(transport.shell).toHaveBeenCalledWith(
          "MOCK-001", expect.stringContaining("sha256sum"), expect.objectContaining({ allowConcurrent: true }),
        );
      } else {
        expect(spawnWaitText).toHaveBeenCalledWith(expect.stringContaining("sha256sum"));
      }
      expect(close).toHaveBeenCalledTimes(1);
      expect(sessionFactory).toHaveBeenCalledTimes(1);
    } finally {
      await manager.closeAll();
      await transport.close();
    }
  });

  const empty: UiDaemonTreeResponse = {
    ok: true, op: "tree", package: "com.example.notes", activity: "", rotation: 0,
    totalNodes: 0, elapsedMs: 7, interactiveNodes: 0, textNodes: 0, nodes: [],
  };
  const root = {
    class: "android.view.View", text: "", contentDesc: "", resourceId: "",
    bounds: [0, 0, 0, 0] as const, clickable: false, scrollable: false, focused: false,
    enabled: true, password: false, checkable: false, checked: false,
  };
  const stub = { ...empty, totalNodes: 1, nodes: [root] };
  const ready = { ...stub, textNodes: 1, nodes: [{ ...root, text: "Notes", bounds: [0, 0, 100, 80] as const }] };

  function setupCapture(pushMs = 0) {
    const dataDir = createTempDir();
    writeFakeDex(dataDir);
    const { transport } = makeMockTransport();
    const session = createSession();
    const tree = vi.spyOn(session, "tree").mockResolvedValue(empty);
    vi.useFakeTimers({ toFake: ["performance"] });
    const sleep = vi.fn(async (ms: number) => { vi.advanceTimersByTime(ms); });
    const manager = new UiDaemonManager({
      dataDir, sessionFactory: async () => session, sleep,
      pushDex: async () => { vi.advanceTimersByTime(pushMs); },
    });
    return { session, tree, sleep, manager, capture: (timeoutMs = 1000) =>
      manager.captureTree(transport, "MOCK-001", { timeoutMs, maxNodes: 20 }) };
  }

  it("keeps the first tree retry budget after a long upload", async () => {
    const { tree, manager, capture } = setupCapture(1500);
    try {
      tree.mockResolvedValueOnce(stub).mockResolvedValueOnce(ready);
      expect(await capture()).toEqual(ready);
      expect(tree).toHaveBeenNthCalledWith(2, { timeoutMs: 850, maxNodes: 20 });
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
    }
  });

  it("retries a cold Android 17 stub with the remaining tree budget", async () => {
    const { tree, sleep, manager, capture } = setupCapture();
    try {
      tree.mockResolvedValueOnce(stub).mockResolvedValueOnce(ready);
      expect(await capture()).toEqual(ready);
      expect(sleep.mock.calls).toEqual([[150]]);
      expect(tree).toHaveBeenNthCalledWith(2, { timeoutMs: 850, maxNodes: 20 });
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
    }
  });

  it("never delays a populated first tree or a later empty tree", async () => {
    const { tree, sleep, manager, capture } = setupCapture();
    try {
      tree.mockResolvedValueOnce(ready);
      expect(await capture()).toEqual(ready);
      expect(await capture()).toEqual(empty);
      expect(tree).toHaveBeenCalledTimes(2);
      expect(sleep).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
    }
  });

  it("invalidates a session closed during cold retry sleep", async () => {
    const { session, tree, sleep, manager, capture } = setupCapture();
    const invalidate = vi.spyOn(manager, "invalidateSession");
    try {
      tree.mockResolvedValueOnce(stub);
      sleep.mockImplementationOnce(async () => {
        tree.mockRestore();
        await session.close();
      });
      await expect(capture()).rejects.toThrow(/closed/i);
      expect(invalidate).toHaveBeenCalledWith("MOCK-001", session);
    } finally {
      vi.useRealTimers();
      await manager.closeAll();
    }
  });

  it.each([[1000, [150, 250]], [500, [150]], [400, [150]], [250, []], [100, []]] as const)(
    "bounds empty cold tree retries within %i ms", async (budget, delays) => {
      const { tree, sleep, manager, capture } = setupCapture();
      try {
        expect(await capture(budget)).toEqual(empty);
        expect(sleep.mock.calls.flat()).toEqual(delays);
        expect(tree).toHaveBeenCalledTimes(delays.length + 1);
      } finally {
        vi.useRealTimers();
        await manager.closeAll();
      }
    },
  );

  it("skips missing or disabled DEX, retries failures and closes a late session", async () => {
    const dataDir = createTempDir();
    const { transport } = makeMockTransport();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<UiDaemonSession>();
    const sessionFactory = vi.fn(async () => {
      started.resolve();
      return late.promise;
    }).mockRejectedValueOnce(new Error("offline"));
    const manager = new UiDaemonManager({ dataDir, sessionFactory, pushDex: vi.fn() });
    expect(await manager.warmUp("MOCK-001", { transport })).toBe(false);
    writeFakeDex(dataDir);
    expect(await manager.warmUp("MOCK-001", { transport, env: { PALMO_UI_DAEMON: "off" } })).toBe(false);
    expect(sessionFactory).not.toHaveBeenCalled();
    expect(await manager.warmUp("MOCK-001", { transport })).toBe(false);
    const warming = manager.warmUp("MOCK-001", { transport });
    await started.promise;
    const closing = manager.closeAll();
    const session = createSession();
    late.resolve(session);
    await closing;
    expect(await warming).toBe(false);
    expect(session.isOpen).toBe(false);
    expect(manager.hasActiveSession("MOCK-001")).toBe(false);
    expect(await manager.warmUp("MOCK-001", { transport })).toBe(false);
    expect(sessionFactory).toHaveBeenCalledTimes(2);
  });
});

describe("UiDaemonManager warm reuse, fallback, and strict privacy guard", () => {
  it("pushes DEX once and reuses the same warm session across multiple captureUiSnapshot calls", async () => {
    const dir = createTempDir();
    const { sha256 } = writeFakeDex(dir, "dex-v1", true);
    const { transport, shellSpy } = makeMockTransport();

    const pushDex = vi.fn(async () => undefined);
    let spawnCount = 0;
    let treeCount = 0;
    const sessionFactory = vi.fn(async () => {
      spawnCount += 1;
      const fake = createFakeDaemonProcess((req, emit) => {
        if (req.op === "ping") {
          emit(`{"ok":true,"op":"ping","id":${String(req.id)},"sdkInt":37,"elapsedMs":1}\n`);
        } else if (req.op === "tree") {
          treeCount += 1;
          emit(
            JSON.stringify({
              ok: true,
              op: "tree",
              id: req.id,
              package: "com.example.notes",
              activity: "",
              rotation: 0,
              totalNodes: 1,
              elapsedMs: 12,
              nodes: [
                {
                  class: "android.widget.Button",
                  text: `Step ${treeCount}`,
                  contentDesc: "",
                  resourceId: "com.example.notes:id/step",
                  bounds: [10, 10, 200, 90],
                  clickable: true,
                  scrollable: false,
                  focused: false,
                  enabled: true,
                  password: false,
                  checkable: false,
                  checked: false,
                },
              ],
            }) + "\n",
          );
        }
      });
      return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
    });

    const manager = new UiDaemonManager({
      dataDir: dir,
      pushDex,
      sessionFactory,
    });

    const s1 = await captureUiSnapshot(transport, "MOCK-001", { uiDaemonManager: manager });
    const s2 = await captureUiSnapshot(transport, "MOCK-001", { uiDaemonManager: manager });

    expect(s1.elements[0]?.text).toBe("Step 1");
    expect(s2.elements[0]?.text).toBe("Step 2");
    expect(pushDex).toHaveBeenCalledTimes(1);
    expect(pushDex).toHaveBeenCalledWith(
      transport,
      "MOCK-001",
      resolveUiDaemonCachePath(dir),
      sha256,
      UI_DAEMON_REMOTE_PATH,
      expect.any(Number),
    );
    expect(spawnCount).toBe(1);
    expect(shellSpy.mock.calls.some(([, cmd]) => String(cmd).includes("uiautomator"))).toBe(false);

    await manager.closeAll();
    expect(manager.hasActiveSession("MOCK-001")).toBe(false);
  });

  it("falls back transparently to uiautomator dump when DEX is missing, checksum mismatches, or daemon fails", async () => {
    const emptyDir = createTempDir();
    const { transport, shellSpy } = makeMockTransport();
    const managerMissing = new UiDaemonManager({ dataDir: emptyDir });
    const snapMissing = await captureUiSnapshot(transport, "MOCK-001", {
      uiDaemonManager: managerMissing,
    });
    expect(snapMissing.elements[0]?.text).toBe("Fallback Button");
    expect(shellSpy.mock.calls.some(([, cmd]) => String(cmd).includes("uiautomator"))).toBe(true);

    const badDir = createTempDir();
    writeFakeDex(badDir, "tampered-dex", false);
    const pushSpy = vi.fn(async () => undefined);
    const managerBadSha = new UiDaemonManager({
      dataDir: badDir,
      expectedSha256: "f".repeat(64),
      pushDex: pushSpy,
    });
    const snapBadSha = await captureUiSnapshot(transport, "MOCK-001", {
      uiDaemonManager: managerBadSha,
    });
    expect(snapBadSha.elements[0]?.text).toBe("Fallback Button");
    expect(pushSpy).not.toHaveBeenCalled();

    const failDir = createTempDir();
    writeFakeDex(failDir, "dex-ok", true);
    const managerFail = new UiDaemonManager({
      dataDir: failDir,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          if (req.op === "ping") {
            emit(`{"ok":true,"op":"ping","id":${String(req.id)},"elapsedMs":1}\n`);
          } else {
            emit("CORRUPT_OUTPUT\n");
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });
    const snapFail = await captureUiSnapshot(transport, "MOCK-001", {
      uiDaemonManager: managerFail,
    });
    expect(snapFail.elements[0]?.text).toBe("Fallback Button");
    expect(managerFail.hasActiveSession("MOCK-001")).toBe(false);
    await managerFail.closeAll();

    // PALMO_UI_DAEMON=off bypasses the daemon even when a valid DEX is present.
    const offDir = createTempDir();
    writeFakeDex(offDir, "dex-ok", true);
    const offFactory = vi.fn(async () => {
      throw new Error("should not be called");
    });
    const managerOff = new UiDaemonManager({
      dataDir: offDir,
      pushDex: async () => undefined,
      sessionFactory: offFactory,
    });
    const offTransport = makeMockTransport();
    const snapOff = await captureUiSnapshot(offTransport.transport, "MOCK-001", {
      uiDaemonManager: managerOff,
      env: { PALMO_UI_DAEMON: "off" },
    });
    expect(snapOff.elements[0]?.text).toBe("Fallback Button");
    expect(offFactory).not.toHaveBeenCalled();
    await managerOff.closeAll();
  });

  it("enforces strict pre-flight and post-flight guard without leaking sensitive screens or falling back on POLICY_BLOCKED", async () => {
    const dir = createTempDir();
    writeFakeDex(dir, "dex-ok", true);
    let treeCalls = 0;

    const manager = new UiDaemonManager({
      dataDir: dir,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          if (req.op === "ping") {
            emit(`{"ok":true,"op":"ping","id":${String(req.id)},"elapsedMs":1}\n`);
          } else if (req.op === "tree") {
            treeCalls += 1;
            emit(
              JSON.stringify({
                ok: true,
                op: "tree",
                id: req.id,
                package: "com.nu.production",
                activity: "",
                rotation: 0,
                totalNodes: 1,
                elapsedMs: 10,
                nodes: [
                  {
                    class: "android.widget.TextView",
                    text: "Account Balance $9999",
                    contentDesc: "",
                    resourceId: "",
                    bounds: [0, 0, 500, 100],
                    clickable: false,
                    scrollable: false,
                    focused: false,
                    enabled: true,
                    password: false,
                    checkable: false,
                    checked: false,
                  },
                ],
              }) + "\n",
            );
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });

    // Pre-flight block: daemon must never be called.
    const preBlocked = makeMockTransport({ activities: SENSITIVE_ACTIVITIES });
    await expect(
      captureUiSnapshot(preBlocked.transport, "MOCK-001", { uiDaemonManager: manager }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(treeCalls).toBe(0);

    // Post-flight TOCTOU block: bank opens mid-read -> tree discarded, no uiautomator fallback.
    let checks = 0;
    const postBlocked = makeMockTransport({
      activities: () => {
        checks += 1;
        return checks === 1 ? SAFE_ACTIVITIES : SENSITIVE_ACTIVITIES;
      },
    });
    await expect(
      captureUiSnapshot(postBlocked.transport, "MOCK-001", { uiDaemonManager: manager }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(treeCalls).toBe(1);
    expect(
      postBlocked.shellSpy.mock.calls.some(([, cmd]) => String(cmd).includes("uiautomator")),
    ).toBe(false);

    // PALMO_FORCE_STRICT=1 blocks mode:"open" before calling daemon.
    await expect(
      captureUiSnapshot(preBlocked.transport, "MOCK-001", {
        uiDaemonManager: manager,
        guardOptions: { mode: "open" },
        env: { PALMO_FORCE_STRICT: "1" },
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED" });
    expect(treeCalls).toBe(1);

    await manager.closeAll();
  });

  it("redacts password contentDesc during NDJSON parsing", async () => {
    const fake = createFakeDaemonProcess((req, emit) => {
      if (req.op === "tree") {
        emit(
          JSON.stringify({
            ok: true,
            op: "tree",
            id: req.id,
            package: "com.example.notes",
            activity: "",
            rotation: 0,
            totalNodes: 1,
            truncated: false,
            elapsedMs: 3,
            nodes: [
              {
                class: "android.widget.EditText",
                text: "secret-val",
                contentDesc: "secret-desc",
                resourceId: "com.example.notes:id/pin",
                bounds: [10, 10, 100, 50],
                clickable: true,
                scrollable: false,
                focused: true,
                enabled: true,
                password: true,
                checkable: false,
                checked: false,
              },
            ],
          }) + "\n",
        );
      }
    });
    const session = new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
    const tree = await session.tree();
    expect(tree.nodes[0]?.text).toBe("");
    expect(tree.nodes[0]?.contentDesc).toBe("");
    await session.close();
  });

  it("invalidates cached DEX SHA on spawn/handshake failure and closes idle sessions automatically", async () => {
    const dir = createTempDir();
    writeFakeDex(dir, "dex-retry", true);
    const { transport } = makeMockTransport();

    const pushDex = vi.fn(async () => undefined);
    let attempt = 0;
    const manager = new UiDaemonManager({
      dataDir: dir,
      idleTimeoutMs: 40,
      pushDex,
      sessionFactory: async () => {
        attempt += 1;
        if (attempt === 1) {
          // Simulate missing/deleted remote DEX failing handshake.
          const bad = createFakeDaemonProcess((req, emit) => {
            if (req.op === "ping") {
              emit(`{"ok":false,"id":${String(req.id)},"code":"DAEMON_ERROR","error":"missing dex","elapsedMs":0}\n`);
            }
          });
          return new UiDaemonSession({ serial: "MOCK-001", process: bad.proc });
        }
        const ok = createFakeDaemonProcess((req, emit) => {
          if (req.op === "ping") {
            emit(`{"ok":true,"op":"ping","id":${String(req.id)},"elapsedMs":1}\n`);
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: ok.proc });
      },
    });

    await expect(manager.getSession(transport, "MOCK-001")).rejects.toMatchObject({
      code: "DAEMON_ERROR",
    });
    expect(pushDex).toHaveBeenCalledTimes(1);

    // Because SHA cache was invalidated on handshake failure, retry pushes again.
    const session = await manager.getSession(transport, "MOCK-001");
    expect(pushDex).toHaveBeenCalledTimes(2);
    expect(session.isOpen).toBe(true);
    expect(manager.hasActiveSession("MOCK-001")).toBe(true);

    // After idleTimeoutMs of inactivity, session is closed automatically.
    await new Promise((r) => setTimeout(r, 80));
    expect(manager.hasActiveSession("MOCK-001")).toBe(false);
    expect(session.isOpen).toBe(false);

    await manager.closeAll();
  });
});

describe("UiDaemon wait_settle & captureSettledUiSnapshot (Phase 3)", () => {
  function createMockDexFile(dir: string): { dexPath: string; sha256: string } {
    const dexPath = path.join(dir, "palmo-ui-daemon.dex");
    const content = Buffer.from("fake-dex-payload-v2");
    writeFileSync(dexPath, content);
    const sha256 = createHash("sha256").update(content).digest("hex");
    writeFileSync(`${dexPath}.sha256`, `${sha256}  palmo-ui-daemon.dex`);
    return { dexPath, sha256 };
  }

  it.each([1, 2, 3])("negotiates smart settle with protocol v%i", async (protocolVersion) => {
    const requests: Record<string, unknown>[] = [];
    const metrics = { interactiveNodes: 1, textNodes: 2, loadingIndicators: 1 };
    const fake = createFakeDaemonProcess((req, emit) => {
      requests.push(req);
      emit(JSON.stringify({
        id: req.id, ok: true, op: req.op, protocolVersion, nodes: [],
        ...(protocolVersion >= 3 ? { ...metrics, settleReason: "loading_timeout" } : {}),
      }) + "\n");
    });
    const session = new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
    try {
      expect(session.supportsSmartSettle).toBe(false);
      expect((await session.ping()).supportsSmartSettle).toBe(protocolVersion >= 3);
      expect(session.supportsSmartSettle).toBe(protocolVersion >= 3);
      const opts = { waitLoading: true, minInteractiveNodes: 1 };
      if (protocolVersion === 1) {
        await expect(session.waitSettle(opts)).rejects.toMatchObject({ code: "UI_DAEMON_UNSUPPORTED_OP" });
        expect(requests).toHaveLength(1);
      } else {
        const result = await session.waitSettle(opts);
        if (protocolVersion === 3) {
          expect(requests[1]).toMatchObject(opts);
          expect(result).toMatchObject({ ...metrics, settleReason: "loading_timeout" });
          expect(await session.tree()).toMatchObject(metrics);
        } else {
          expect(requests[1]).not.toHaveProperty("waitLoading");
          expect(requests[1]).not.toHaveProperty("minInteractiveNodes");
          expect(result).not.toHaveProperty("settleReason");
        }
      }
    } finally {
      await session.close();
    }
  });

  it("uses v2 wait_settle with password redaction, clamped params, and preserves v1 fallback without closing warm session", async () => {
    const dir = createTempDir();
    const { dexPath } = createMockDexFile(dir);
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "MOCK-001", state: "device" }]),
      shell: vi.fn(withGuardDumps(async (text) => {
        if (text.includes("dumpsys activity activities")) {
          return { stdout: SAFE_ACTIVITIES, stderr: "", exitCode: 0, truncated: false };
        }
        if (text.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
    };

    const requests: Record<string, unknown>[] = [];
    const managerV2 = new UiDaemonManager({
      mode: "auto",
      dexPath,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          requests.push(req);
          if (req.op === "ping") {
            emit(
              `{"ok":true,"op":"ping","id":${String(req.id)},"protocolVersion":2,"events":true,"elapsedMs":1}\n`,
            );
            return;
          }
          if (req.op === "wait_settle") {
            emit(
              JSON.stringify({
                ok: true,
                op: "wait_settle",
                id: req.id,
                package: "com.example.notes",
                activity: "",
                rotation: 0,
                totalNodes: 2,
                truncated: true,
                settled: true,
                timedOut: false,
                eventsEnabled: true,
                elapsedMs: 190,
                nodes: [
                  {
                    class: "android.widget.EditText",
                    text: "SUPER_SECRET_PIN",
                    contentDesc: "SECRET_DESC",
                    resourceId: "com.example.notes:id/pin",
                    bounds: [10, 20, 300, 100],
                    clickable: true,
                    editable: true,
                    scrollable: false,
                    focused: true,
                    enabled: true,
                    password: true,
                    checkable: false,
                    checked: false,
                  },
                  {
                    class: "android.widget.Button",
                    text: "Continuar",
                    contentDesc: "",
                    resourceId: "com.example.notes:id/btn",
                    bounds: [10, 120, 300, 200],
                    clickable: true,
                    scrollable: false,
                    focused: false,
                    enabled: true,
                    password: false,
                    checkable: false,
                    checked: false,
                  },
                ],
              }) + "\n",
            );
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc, defaultTimeoutMs: 500 });
      },
    });

    const settledSnap = await captureSettledUiSnapshot(transport, "MOCK-001", {
      expectedPackage: "com.example.notes",
      settleTimeoutMs: 2_500,
      quietMs: 10, // clamped to 50
      uiDaemonManager: managerV2,
    });
    expect(requests.some((r) => r.op === "wait_settle")).toBe(true);
    const settleReq = requests.find((r) => r.op === "wait_settle");
    expect(settleReq).not.toHaveProperty("waitLoading");
    expect(settleReq).not.toHaveProperty("minInteractiveNodes");
    expect(settleReq).toMatchObject({
      op: "wait_settle",
      timeoutMs: 2_500,
      quietMs: 50,
      expectedPackage: "com.example.notes",
    });
    expect(settledSnap.truncated).toBe(true);
    expect(settledSnap.elements[0]?.text).toBe("");
    expect(settledSnap.elements[0]?.contentDesc).toBe("");
    expect(settledSnap.elements[1]?.text).toBe("Continuar");
    await managerV2.closeAll();

    // v1 daemon: skips wait_settle without closing warm session!
    const v1Ops: string[] = [];
    const managerV1 = new UiDaemonManager({
      mode: "auto",
      dexPath,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          v1Ops.push(String(req.op));
          if (req.op === "ping") {
            emit(
              `{"ok":true,"op":"ping","id":${String(req.id)},"protocolVersion":1,"elapsedMs":1}\n`,
            );
          } else if (req.op === "tree") {
            emit(
              JSON.stringify({
                ok: true,
                op: "tree",
                id: req.id,
                package: "com.example.notes",
                activity: "",
                rotation: 0,
                totalNodes: 1,
                elapsedMs: 5,
                nodes: [
                  {
                    class: "android.widget.Button",
                    text: "V1 Ready",
                    contentDesc: "",
                    resourceId: "",
                    bounds: [0, 0, 100, 100],
                    clickable: true,
                    scrollable: false,
                    focused: false,
                    enabled: true,
                    password: false,
                    checkable: false,
                    checked: false,
                  },
                ],
              }) + "\n",
            );
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });

    await expect(
      managerV1.waitSettle(transport, "MOCK-001", { timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: "UI_DAEMON_UNSUPPORTED_OP", retryable: false });
    expect(managerV1.hasActiveSession("MOCK-001")).toBe(true);
    expect(v1Ops).toEqual(["ping"]);

    // captureSettledUiSnapshot falls back seamlessly to polling with daemon v1 tree()!
    const fallbackSnap = await captureSettledUiSnapshot(transport, "MOCK-001", {
      expectedPackage: "com.example.notes",
      settleTimeoutMs: 250,
      sleep: async () => undefined,
      uiDaemonManager: managerV1,
    });
    expect(fallbackSnap.elements[0]?.text).toBe("V1 Ready");
    expect(v1Ops).toContain("tree");
    expect(v1Ops).not.toContain("wait_settle");
    await managerV1.closeAll();
  });

  it("keeps daemon session alive on UNKNOWN_OP and blocks sensitive trees returned by wait_settle (post-flight strict guard)", async () => {
    const dir = createTempDir();
    const { dexPath } = createMockDexFile(dir);

    let activityChecks = 0;
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "MOCK-001", state: "device" }]),
      shell: vi.fn(withGuardDumps(async (text) => {
        if (text.includes("dumpsys activity activities")) {
          activityChecks += 1;
          // 1st call (pre-flight) safe, 2nd call (post-flight) sensitive app opened!
          return {
            stdout: activityChecks >= 2 ? SENSITIVE_ACTIVITIES : SAFE_ACTIVITIES,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (text.includes("dumpsys window windows")) {
          return { stdout: SAFE_WINDOWS, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
    };

    let sawUnknownOp = false;
    const manager = new UiDaemonManager({
      mode: "auto",
      dexPath,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          if (req.op === "ping") {
            // Omit protocolVersion so client probes wait_settle once and learns via UNKNOWN_OP.
            emit(`{"ok":true,"op":"ping","id":${String(req.id)},"elapsedMs":1}\n`);
            return;
          }
          if (req.op === "wait_settle") {
            if (!sawUnknownOp) {
              sawUnknownOp = true;
              emit(
                `{"ok":false,"id":${String(req.id)},"code":"UNKNOWN_OP","error":"Unsupported op: wait_settle","elapsedMs":0}\n`,
              );
              return;
            }
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });

    await expect(
      manager.waitSettle(transport, "MOCK-001", { timeoutMs: 200 }),
    ).rejects.toMatchObject({ code: "UI_DAEMON_UNSUPPORTED_OP" });
    expect(manager.hasActiveSession("MOCK-001")).toBe(true);
    await manager.closeAll();

    // Post-flight strict guard discards wait_settle tree when sensitive app opened during wait.
    const managerSensitive = new UiDaemonManager({
      mode: "auto",
      dexPath,
      pushDex: async () => undefined,
      sessionFactory: async () => {
        const fake = createFakeDaemonProcess((req, emit) => {
          if (req.op === "ping") {
            emit(
              `{"ok":true,"op":"ping","id":${String(req.id)},"protocolVersion":2,"elapsedMs":1}\n`,
            );
            return;
          }
          if (req.op === "wait_settle") {
            emit(
              JSON.stringify({
                ok: true,
                op: "wait_settle",
                id: req.id,
                package: "com.nu.production",
                activity: "",
                rotation: 0,
                totalNodes: 1,
                elapsedMs: 100,
                nodes: [
                  {
                    class: "android.widget.TextView",
                    text: "Saldo R$ 999.999",
                    contentDesc: "",
                    resourceId: "",
                    bounds: [0, 0, 200, 100],
                    clickable: false,
                    scrollable: false,
                    focused: false,
                    enabled: true,
                    password: false,
                    checkable: false,
                    checked: false,
                  },
                ],
              }) + "\n",
            );
          }
        });
        return new UiDaemonSession({ serial: "MOCK-001", process: fake.proc });
      },
    });

    await expect(
      captureSettledUiSnapshot(transport, "MOCK-001", {
        settleTimeoutMs: 500,
        uiDaemonManager: managerSensitive,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    await managerSensitive.closeAll();
  });
});
