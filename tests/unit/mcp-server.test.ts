import { PalmoError } from "../../src/core/types.js";
import { withGuardDumps } from "../helpers/guard-mock.js";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parse as parseYaml } from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AdbDeviceSummary, AdbTransport } from "../../src/core/adb/transport.js";
import { HistoryStore } from "../../src/core/history/history.js";
import { encodePng, parsePngDimensions } from "../../src/core/ui/screenshot.js";
import {
  ScrcpySessionManager,
  type FastUiSession,
} from "../../src/core/ui/scrcpy.js";
import { UiDaemonManager } from "../../src/core/ui/ui-daemon.js";
import { UiSnapshotCache } from "../../src/core/ui/snapshot.js";
import * as snapshots from "../../src/core/ui/snapshot.js";
import { runStdioMcpServer } from "../../src/mcp/index.js";
import {
  toPalmoErrorEnvelope,
  createPalmoMcpServer,
  type PalmoMcpServerDeps,
} from "../../src/mcp/server.js";

const EXPECTED_SPEC_TOOL_NAMES = [
  "device_list",
  "device_info",
  "device_diag",
  "app_manage",
  "debloat",
  "profile_apply",
  "storage_manage",
  "undo",
  "ui_snapshot",
  "ui_act",
] as const;

const tempDirs: string[] = [];

function createTempDir(prefix = "palmo-mcp-test-"): string {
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

const SAFE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{abc u0 com.example.shop/.MainActivity t12}",
].join("\n");

const SAFE_WINDOWS = [
  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
  "  Window #1 Window{111 u0 com.example.shop/com.example.shop.MainActivity}:",
  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
  "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=LAYOUT_IN_SCREEN}",
  "  mCurrentFocus=Window{111 u0 com.example.shop/com.example.shop.MainActivity}",
].join("\n");

const SENSITIVE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{abc u0 com.nu.production/.MainActivity t15}",
].join("\n");

const SECURE_WINDOWS = [
  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
  "  Window #1 Window{222 u0 com.nu.production/com.nu.production.MainActivity}:",
  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
  "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=FLAG_SECURE}",
  "  mCurrentFocus=Window{222 u0 com.nu.production/com.nu.production.MainActivity}",
].join("\n");

const SAMPLE_UI_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<hierarchy rotation="0">',
  '  <node index="0" text="Continue" resource-id="com.example.shop:id/btn_continue" class="android.widget.Button" package="com.example.shop" content-desc="Continue button" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,200][300,280]" />',
  '  <node index="1" text="" resource-id="com.example.shop:id/input_name" class="android.widget.EditText" package="com.example.shop" content-desc="Name input" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,320][500,400]" />',
  "</hierarchy>",
].join("\n");

const SAMPLE_UI_XML_AFTER = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<hierarchy rotation="0">',
  '  <node index="0" text="Done" resource-id="com.example.shop:id/btn_done" class="android.widget.Button" package="com.example.shop" content-desc="Done button" checkable="false" checked="false" clickable="true" enabled="true" focusable="true" focused="false" scrollable="false" long-clickable="false" password="false" selected="false" bounds="[100,200][300,280]" />',
  "</hierarchy>",
].join("\n");

function makeSamplePng(width = 32, height = 16): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = 0x22;
    pixels[i * 4 + 1] = 0x88;
    pixels[i * 4 + 2] = 0xcc;
    pixels[i * 4 + 3] = 0xff;
  }
  return encodePng(width, height, 4, pixels);
}

interface MockDeviceState {
  sensitiveScreen: boolean;
  uiXml: string;
  disabledPackages: Set<string>;
  suspendedPackages: Set<string>;
  settingsGlobal: Map<string, string>;
  storageNodes: Map<string, "dir" | "file">;
  shellCommands: string[];
  failNextShellWith?: Error;
}

function createMockTransport(options?: {
  devices?: readonly AdbDeviceSummary[];
  uiXmlAfterTap?: string;
}): {
  readonly transport: AdbTransport;
  readonly state: MockDeviceState;
  readonly closeSpy: ReturnType<typeof vi.fn>;
  readonly installApkSpy: ReturnType<typeof vi.fn>;
} {
  const state: MockDeviceState = {
    sensitiveScreen: false,
    uiXml: SAMPLE_UI_XML,
    disabledPackages: new Set<string>(),
    suspendedPackages: new Set<string>(),
    settingsGlobal: new Map<string, string>([["window_animation_scale", "1"]]),
    storageNodes: new Map<string, "dir" | "file">([
      ["/sdcard", "dir"],
      ["/sdcard/Download", "dir"],
      ["/sdcard/Download/stale.apk", "file"],
      ["/sdcard/Documents", "dir"],
    ]),
    shellCommands: [],
  };

  const devices: readonly AdbDeviceSummary[] = options?.devices ?? [
    { serial: "EMU-001", state: "device", model: "Pixel_9" },
  ];

  const closeSpy = vi.fn(async () => undefined);
  const installApkSpy = vi.fn(async (_serial: string, _apkPath: string) => ({
    stdout: "Success\n",
    stderr: "",
    exitCode: 0,
    truncated: false,
  }));

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => devices),
    getDeviceProps: vi.fn(async (serial) => {
      if (serial === "SAM-002") {
        return {
          "ro.product.model": "SM-A556E",
          "ro.product.manufacturer": "samsung",
          "ro.product.brand": "samsung",
          "ro.build.version.release": "15",
          "ro.build.version.sdk": "35",
          "ro.miui.ui.version.name": "",
        };
      }
      return {
        "ro.product.model": "Pixel 9",
        "ro.product.manufacturer": "Google",
        "ro.product.brand": "google",
        "ro.build.version.release": "16",
        "ro.build.version.sdk": "36",
        "ro.miui.ui.version.name": "",
      };
    }),
    shell: vi.fn(withGuardDumps(async (rawCmd) => {
      const cmd = rawCmd.replaceAll("'", "");
      state.shellCommands.push(cmd);

      if (state.failNextShellWith !== undefined) {
        const err = state.failNextShellWith;
        state.failNextShellWith = undefined;
        throw err;
      }

      if (cmd === "dumpsys battery") {
        return {
          stdout:
            "  USB powered: true\n  status: 2\n  level: 84\n  scale: 100\n  temperature: 295\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "wm size") {
        return {
          stdout: "Physical size: 1080x2400\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "df -k /data") {
        return {
          stdout:
            "Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block/dm-1 104857600 41943040 62914560 40% /data\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "dumpsys power") {
        return {
          stdout:
            "  mWakefulness=Awake\nWake Locks: size=1\n  PARTIAL_WAKE_LOCK 'AudioMix' ACQ=-10s (uid=1041 pid=500)\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "cat /proc/meminfo") {
        return {
          stdout:
            "MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 4194304 kB\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: state.sensitiveScreen ? SENSITIVE_ACTIVITIES : SAFE_ACTIVITIES,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: state.sensitiveScreen ? SECURE_WINDOWS : SAFE_WINDOWS,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("uiautomator dump ")) {
        return {
          stdout: "UI hierchary dumped to: /data/local/tmp/ui.xml\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("cat /data/local/tmp/palmo-ui-")) {
        return {
          stdout: state.uiXml,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("rm -f /data/local/tmp/palmo-ui-")) {
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("input ")) {
        if (cmd.startsWith("input tap ") && options?.uiXmlAfterTap !== undefined) {
          state.uiXml = options.uiXmlAfterTap;
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("pm list packages")) {
        const allEntries = [
          "package:/data/app/com.example.user/base.apk=com.example.user",
          "package:/product/app/BloatSafe/BloatSafe.apk=com.example.bloat.safe",
          "package:/system/priv-app/SystemUI/SystemUI.apk=com.android.systemui",
          "package:/system/priv-app/UnsafePkg/UnsafePkg.apk=com.example.unsafe.core",
        ];
        if (cmd.includes(" -d")) {
          const disabledLines = [...state.disabledPackages].map(
            (pkg) => `package:/product/app/${pkg}/base.apk=${pkg}`,
          );
          return {
            stdout: disabledLines.join("\n") + (disabledLines.length > 0 ? "\n" : ""),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes(" -3")) {
          return {
            stdout: `${allEntries[0]}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes(" -s")) {
          return {
            stdout: `${allEntries.slice(1).join("\n")}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (cmd.includes(" -e")) {
          const enabledLines = allEntries.filter(
            (line) => !state.disabledPackages.has(line.split("=")[1] ?? ""),
          );
          return {
            stdout: `${enabledLines.join("\n")}\n`,
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        return {
          stdout: `${allEntries.join("\n")}\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("cmd package resolve-activity ")) {
        return {
          stdout: "com.example.user/.MainActivity\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("am start ")) {
        return {
          stdout: "Starting: Intent { act=android.intent.action.VIEW }\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("am force-stop ")) {
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("pm disable-user --user 0 ")) {
        const pkg = cmd.replace("pm disable-user --user 0 ", "").replaceAll("'", "");
        state.disabledPackages.add(pkg);
        return {
          stdout: `Package ${pkg} new state: disabled-user\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("pm enable --user 0 ")) {
        const pkg = cmd.replace("pm enable --user 0 ", "").replaceAll("'", "");
        state.disabledPackages.delete(pkg);
        return {
          stdout: `Package ${pkg} new state: enabled\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("dumpsys package ")) {
        const pkg = cmd.replace("dumpsys package ", "").trim();
        return {
          stdout: [
            "Packages:",
            `  Package [${pkg}] (abc123):`,
            `    User 0: installed=true hidden=false suspended=${String(state.suspendedPackages.has(pkg))} stopped=false`,
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("pm suspend --user 0 ")) {
        const pkg = cmd.replace("pm suspend --user 0 ", "").replaceAll("'", "");
        state.suspendedPackages.add(pkg);
        return {
          stdout: `Package ${pkg} new suspended state: true\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("pm unsuspend --user 0 ")) {
        const pkg = cmd.replace("pm unsuspend --user 0 ", "").replaceAll("'", "");
        state.suspendedPackages.delete(pkg);
        return {
          stdout: `Package ${pkg} new suspended state: false\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("mv -n -T ")) {
        const mvMatch = /mv -n -T (\S+) (\S+) &&/.exec(cmd);
        const src = mvMatch?.[1] ?? "";
        const dst = mvMatch?.[2] ?? "";
        const srcKind = state.storageNodes.get(src);
        if (srcKind === undefined) {
          return { stdout: "PALMO_ERR_MISSING_SRC\n", stderr: "", exitCode: 3, truncated: false };
        }
        if (state.storageNodes.has(dst)) {
          return { stdout: "PALMO_ERR_EXISTS_DST\n", stderr: "", exitCode: 4, truncated: false };
        }
        state.storageNodes.delete(src);
        state.storageNodes.set(dst, srcKind);
        return { stdout: "PALMO_MOVED\n", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("if ")) {
        const m = /\[ -d ([^\]]+) \]/.exec(cmd);
        const p = (m?.[1] ?? "").trim();
        const kind = state.storageNodes.get(p);
        return {
          stdout: `${kind ?? "missing"}\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (
        /^find -H \S+ -mindepth 1 -maxdepth 1 -type d(?: ! -name Android)? -exec du -k -s -- \{\} \+$/.test(
          cmd,
        )
      ) {
        return {
          stdout: cmd.includes("! -name Android")
            ? "15360\t/sdcard/Download\n"
            : "15360\t/sdcard/Download\n4096\t/sdcard/Android\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd === "dumpsys diskstats") {
        return {
          stdout: "App Size: 104857600\nDownloads Size: 15728640\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("content query") && cmd.includes("_size:_data")) {
        return {
          stdout: "Row: 0 _size=15728640, _data=/storage/emulated/0/Download/stale.apk\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("content query") && cmd.includes("-F _size=")) {
        return {
          stdout: "0 0\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("du -k -s")) {
        return {
          stdout: "0\t/sdcard/.palmo-trash\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("find ") && cmd.includes("-maxdepth") && cmd.includes("-exec stat")) {
        return {
          stdout: "regular file|15728640|1734500000|/sdcard/Download/stale.apk\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("find ")) {
        return {
          stdout: "15728640 /sdcard/Download/stale.apk\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("mkdir -p ")) {
        const p = cmd.slice("mkdir -p ".length).trim();
        state.storageNodes.set(p, "dir");
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("rmdir ")) {
        const p = cmd.slice("rmdir ".length).trim();
        state.storageNodes.delete(p);
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("settings list global")) {
        const lines = [...state.settingsGlobal.entries()].map(
          ([key, value]) => `${key}=${value}`,
        );
        return {
          stdout: `${lines.join("\n")}\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("settings get global ")) {
        const key = cmd.replace("settings get global ", "").replaceAll("'", "");
        const value = state.settingsGlobal.get(key);
        return {
          stdout: `${value ?? "null"}\n`,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.startsWith("settings put global ")) {
        const parts = cmd
          .replace("settings put global ", "")
          .split(" ")
          .map((token) => token.replaceAll("'", ""));
        const [key, value] = parts;
        if (key !== undefined && value !== undefined) {
          state.settingsGlobal.set(key, value);
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }
      if (cmd.startsWith("settings delete global ")) {
        const key = cmd.replace("settings delete global ", "").replaceAll("'", "");
        state.settingsGlobal.delete(key);
        return {
          stdout: "Deleted 1 rows\n",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    })),
    shellBinary: vi.fn(async () => ({
      stdout: makeSamplePng(32, 16),
      stderr: "",
      exitCode: 0,
      truncated: false,
    })),
    installApk: installApkSpy,
    enqueue: vi.fn(async (_serial, task) => task()),
    close: closeSpy,
  };

  return { transport, state, closeSpy, installApkSpy };
}

async function connectTestClient(deps: PalmoMcpServerDeps): Promise<{
  readonly client: Client;
  readonly close: () => Promise<void>;
}> {
  const isolatedDeps: PalmoMcpServerDeps =
    deps.dataDir === undefined && deps.env === undefined
      ? { ...deps, dataDir: createTempDir(), env: {} }
      : deps;
  const server = createPalmoMcpServer(isolatedDeps);
  const client = new Client({ name: "palmo-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function getSingleTextJson(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = (result as { readonly content: readonly Record<string, unknown>[] }).content;
  expect(content.length).toBeGreaterThanOrEqual(1);
  const textBlock = content.find((block) => block.type === "text");
  expect(textBlock).toBeDefined();
  return JSON.parse(String(textBlock?.text ?? ""));
}

describe("Palmo MCP server (stdio tools contract)", () => {
  it("exposes exactly the 10 registered tools with strict object inputSchemas and lazy transport", async () => {
    const createTransportSpy = vi.fn(() => createMockTransport().transport);
    const { client, close } = await connectTestClient({
      createTransport: createTransportSpy,
    });

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((tool) => tool.name);

      expect(Buffer.byteLength(JSON.stringify(listed), "utf8")).toBeLessThan(15_000);
      expect(listed.tools).toHaveLength(10);
      expect(names).toEqual([...EXPECTED_SPEC_TOOL_NAMES]);
      expect(listed.tools.find(tool => tool.name === "undo")?.description).toContain("batteryWhitelist (Doze)");
      const launch = listed.tools.find(tool => tool.name === "app_manage");
      const act = listed.tools.find(tool => tool.name === "ui_act");
      const inspect = listed.tools.find(tool => tool.name === "ui_snapshot");
      expect(launch?.description).toContain('action="launch", query="<app>", thenSnapshot=true');
      expect(launch?.inputSchema.properties).toMatchObject({
        settleTimeoutMs: { description: expect.stringContaining("5000") },
      });
      expect(act?.description).toMatch(/avoid fixed wait/i);
      expect(act?.description).toContain("auto-settle");
      expect(act?.description).toMatch(/typeInto without ref\/textMatch.*focused editable.*tapText -> waitSettle -> typeInto/);
      expect(act?.inputSchema.properties).toMatchObject({
        actions: { description: expect.stringMatching(/tap, type \(opt submit\), swipe, key \(HOME\/BACK\/ENTER\), wait, .*scrollToText.*tapAndWaitChange/) },
        settleTimeoutMs: { description: expect.stringMatching(/auto-settle.*0 to skip/) },
      });
      expect(inspect?.description).toContain("thenSnapshot=true");
      expect(inspect?.description).toContain('mode="screenshot" only');

      for (const tool of listed.tools) {
        expect(tool.description?.trim().length).toBeGreaterThan(10);
        expect(tool.inputSchema.type).toBe("object");
        expect(tool.inputSchema.additionalProperties).toBe(false);
      }

      // Lazy transport: listing tools must not open ADB connections.
      expect(createTransportSpy).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("executes device_list, device_info, and device_diag via real MCP Client", async () => {
    const { transport, closeSpy } = createMockTransport({
      devices: [
        { serial: "EMU-001", state: "device", model: "Pixel_9" },
        { serial: "SAM-002", state: "device", model: "SM-A556E" },
      ],
    });
    const { client, close } = await connectTestClient({ transport });

    try {
      const listRes = await client.callTool({ name: "device_list", arguments: {} });
      expect(listRes.isError).not.toBe(true);
      const listPayload = getSingleTextJson(listRes) as {
        count: number;
        devices: Array<{ serial: string; oem: string }>;
      };
      expect(listPayload.count).toBe(2);
      expect(listPayload.devices.map((d) => [d.serial, d.oem])).toEqual([
        ["EMU-001", "google"],
        ["SAM-002", "samsung"],
      ]);

      const infoRes = await client.callTool({
        name: "device_info",
        arguments: { device: "EMU-001" },
      });
      expect(infoRes.isError).not.toBe(true);
      const infoPayload = getSingleTextJson(infoRes) as {
        serial: string;
        guardMode: string;
        battery: { level: number };
        display: { physical: { width: number; height: number } };
      };
      expect(infoPayload.serial).toBe("EMU-001");
      expect(infoPayload.guardMode).toBe("strict");
      expect(infoPayload.battery.level).toBe(84);
      expect(infoPayload.display.physical).toEqual({ width: 1080, height: 2400 });

      const diagRes = await client.callTool({
        name: "device_diag",
        arguments: { device: "EMU-001" },
      });
      expect(diagRes.isError).not.toBe(true);
      const diagPayload = getSingleTextJson(diagRes) as {
        serial: string;
        memory: { totalMb: number };
        power: { activeWakelockCount: number };
      };
      expect(diagPayload.serial).toBe("EMU-001");
      expect(diagPayload.memory.totalMb).toBe(8_192);
      expect(diagPayload.power.activeWakelockCount).toBe(1);
    } finally {
      await close();
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("executes app_manage (list, install, launch, stop, open-url) and blocks unsafe URL schemes", async () => {
    const dir = createTempDir();
    const apkPath = path.join(dir, "sample.apk");
    writeFileSync(apkPath, Buffer.from("PK\x03\x04dummy-apk-payload"));

    const { transport, state, installApkSpy } = createMockTransport();
    const { client, close } = await connectTestClient({ transport, dataDir: dir });

    try {
      const listRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "list", filter: "user" },
      });
      expect(listRes.isError).not.toBe(true);
      const listPayload = getSingleTextJson(listRes) as {
        serial: string;
        filter: string;
        count: number;
        packages: string[];
      };
      expect(listPayload).toEqual({
        serial: "EMU-001",
        device: "EMU-001",
        filter: "user",
        count: 1,
        packages: ["com.example.user"],
      });

      const queryRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "list", query: "BLOAT" },
      });
      expect(queryRes.isError).not.toBe(true);
      expect(getSingleTextJson(queryRes)).toEqual({
        serial: "EMU-001",
        device: "EMU-001",
        filter: "all",
        query: "BLOAT",
        count: 1,
        packages: ["com.example.bloat.safe"],
      });

      const installRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "install", apkPath },
      });
      expect(installRes.isError).not.toBe(true);
      expect(getSingleTextJson(installRes)).toMatchObject({
        serial: "EMU-001",
        device: "EMU-001",
        installed: true,
      });
      expect(installApkSpy).toHaveBeenCalledTimes(1);

      const launchRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "launch", packageName: "com.example.user" },
      });
      expect(launchRes.isError).not.toBe(true);
      expect(getSingleTextJson(launchRes)).toMatchObject({
        serial: "EMU-001", device: "EMU-001",
        launched: true,
        packageName: "com.example.user",
      });

      const stopRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "stop", packageName: "com.example.user" },
      });
      expect(stopRes.isError).not.toBe(true);
      expect(getSingleTextJson(stopRes)).toMatchObject({
        serial: "EMU-001", device: "EMU-001",
        stopped: true,
        packageName: "com.example.user",
      });

      const openRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "open-url", url: "https://example.org/docs" },
      });
      expect(openRes.isError).not.toBe(true);
      expect(getSingleTextJson(openRes)).toMatchObject({
        serial: "EMU-001", device: "EMU-001",
        opened: true,
        url: "https://example.org/docs",
      });

      const commandsBeforeUnsafe = state.shellCommands.length;
      for (const badUrl of [
        "tel:+5511999999999",
        "ussd:*#06#",
        "sms:12345",
        "intent://scan/#Intent;end",
      ]) {
        const unsafeRes = await client.callTool({
          name: "app_manage",
          arguments: { action: "open-url", url: badUrl },
        });
        expect(unsafeRes.isError).toBe(true);
        expect(getSingleTextJson(unsafeRes)).toMatchObject({
          error: {
            code: "UNSAFE_URL",
            retryable: false,
          },
        });
      }
      expect(state.shellCommands.length).toBe(commandsBeforeUnsafe);
    } finally {
      await close();
    }
  });

  it("executes debloat (sync without ADB, safe dry-run default, apply with anti-bootloop) and undo", async () => {
    const dir = createTempDir();
    const uadPayload = {
      "com.example.user": {
        list: "Misc",
        description: "User-installed app marked Recommended to verify automatic debloat skips it",
        dependencies: [],
        neededBy: [],
        labels: [],
        removal: "Recommended",
      },
      "com.example.bloat.safe": {
        list: "Misc",
        description: "Safe bloatware fixture",
        dependencies: [],
        neededBy: [],
        labels: [],
        removal: "Recommended",
      },
      "com.android.systemui": {
        list: "Aosp",
        description: "Pretend recommended to test anti-bootloop override",
        dependencies: [],
        neededBy: [],
        labels: [],
        removal: "Recommended",
      },
      "com.example.unsafe.core": {
        list: "Aosp",
        description: "Unsafe package",
        dependencies: [],
        neededBy: [],
        labels: [],
        removal: "Unsafe",
      },
    };

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(uadPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const { transport, state } = createMockTransport();
    const createTransportSpy = vi.fn(() => transport);
    const { client, close } = await connectTestClient({
      createTransport: createTransportSpy,
      dataDir: dir,
      fetchImpl: fetchMock,
    });

    try {
      // 1. sync downloads into tempDataDir without creating ADB transport
      const syncRes = await client.callTool({
        name: "debloat",
        arguments: { action: "sync" },
      });
      expect(syncRes.isError).not.toBe(true);
      expect(getSingleTextJson(syncRes)).toMatchObject({
        packageCount: 4,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(createTransportSpy).not.toHaveBeenCalled();

      // 2. default action is safe dry-run
      const dryRes = await client.callTool({
        name: "debloat",
        arguments: {},
      });
      expect(dryRes.isError).not.toBe(true);
      const dryPayload = getSingleTextJson(dryRes) as {
        dryRun: boolean;
        historyId: string | null;
        planned: Array<{ packageName: string }>;
        blocked: Array<{ packageName: string }>;
      };
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.historyId).toBeNull();
      expect(dryPayload.planned.map((item) => item.packageName)).toEqual([
        "com.example.bloat.safe",
      ]);
      expect(dryPayload.blocked.map((item) => item.packageName)).toContain(
        "com.android.systemui",
      );
      expect(state.disabledPackages.size).toBe(0);

      // 3. apply mutates only safe package and saves undo record
      const applyRes = await client.callTool({
        name: "debloat",
        arguments: { action: "apply", mode: "disable" },
      });
      expect(applyRes.isError).not.toBe(true);
      const applyPayload = getSingleTextJson(applyRes) as {
        dryRun: boolean;
        historyId: string | null;
        applied: Array<{ packageName: string }>;
      };
      expect(applyPayload.dryRun).toBe(false);
      expect(applyPayload.historyId).toBeTruthy();
      expect(applyPayload.applied.map((item) => item.packageName)).toEqual([
        "com.example.bloat.safe",
      ]);
      expect(state.disabledPackages.has("com.example.bloat.safe")).toBe(true);
      expect(state.disabledPackages.has("com.android.systemui")).toBe(false);

      // 4. undo reverts the disabled package
      const undoRes = await client.callTool({
        name: "undo",
        arguments: { historyId: applyPayload.historyId as string },
      });
      expect(undoRes.isError).not.toBe(true);
      expect(getSingleTextJson(undoRes)).toMatchObject({
        id: applyPayload.historyId,
        revertedCount: 1,
      });
      expect(state.disabledPackages.has("com.example.bloat.safe")).toBe(false);

      // 5. suspend mode: dry-run -> apply -> undo via pm unsuspend
      const suspendDryRes = await client.callTool({
        name: "debloat",
        arguments: { action: "dry-run", mode: "suspend" },
      });
      expect(suspendDryRes.isError).not.toBe(true);
      expect(getSingleTextJson(suspendDryRes)).toMatchObject({
        dryRun: true,
        action: "suspend",
        historyId: null,
        planned: [expect.objectContaining({ packageName: "com.example.bloat.safe", action: "suspend" })],
      });
      expect(state.suspendedPackages.size).toBe(0);

      const suspendApplyRes = await client.callTool({
        name: "debloat",
        arguments: { action: "apply", mode: "suspend" },
      });
      expect(suspendApplyRes.isError).not.toBe(true);
      const suspendApplyPayload = getSingleTextJson(suspendApplyRes) as {
        dryRun: boolean;
        action: string;
        historyId: string | null;
        applied: Array<{ packageName: string }>;
      };
      expect(suspendApplyPayload.dryRun).toBe(false);
      expect(suspendApplyPayload.action).toBe("suspend");
      expect(suspendApplyPayload.historyId).toBeTruthy();
      expect(suspendApplyPayload.applied.map((item) => item.packageName)).toEqual([
        "com.example.bloat.safe",
      ]);
      expect(state.suspendedPackages.has("com.example.bloat.safe")).toBe(true);

      const undoSuspendRes = await client.callTool({
        name: "undo",
        arguments: { historyId: suspendApplyPayload.historyId as string },
      });
      expect(undoSuspendRes.isError).not.toBe(true);
      expect(getSingleTextJson(undoSuspendRes)).toMatchObject({
        id: suspendApplyPayload.historyId,
        revertedCount: 1,
      });
      expect(state.suspendedPackages.has("com.example.bloat.safe")).toBe(false);
    } finally {
      await close();
    }
  });

  it("executes profile_apply (safe dry-run default, idempotent apply, verify) and undo", async () => {
    const dir = createTempDir();
    const profilePath = path.join(dir, "tablet.yaml");
    writeFileSync(
      profilePath,
      [
        "name: test-tablet",
        "guardMode: open",
        "settings:",
        "  global:",
        '    window_animation_scale: "0"',
        '    stay_on_while_plugged_in: "7"',
        "",
      ].join("\n"),
      "utf8",
    );

    const { transport, state } = createMockTransport();
    const { client, close } = await connectTestClient({ transport, dataDir: dir });

    try {
      // 1. Default action is dry-run
      const dryRes = await client.callTool({
        name: "profile_apply",
        arguments: { profilePath },
      });
      expect(dryRes.isError).not.toBe(true);
      const dryPayload = getSingleTextJson(dryRes) as {
        dryRun: boolean;
        planned: unknown[];
        historyId: string | null;
      };
      expect(dryPayload.dryRun).toBe(true);
      expect(dryPayload.planned).toHaveLength(2);
      expect(dryPayload.historyId).toBeNull();
      expect(state.settingsGlobal.get("window_animation_scale")).toBe("1");

      // 2. Apply writes changes and returns historyId
      const applyRes = await client.callTool({
        name: "profile_apply",
        arguments: { action: "apply", profilePath },
      });
      expect(applyRes.isError).not.toBe(true);
      const applyPayload = getSingleTextJson(applyRes) as {
        dryRun: boolean;
        applied: unknown[];
        historyId: string | null;
      };
      expect(applyPayload.dryRun).toBe(false);
      expect(applyPayload.applied).toHaveLength(2);
      expect(applyPayload.historyId).toBeTruthy();

      // 3. Second apply is idempotent (0 changes)
      const secondApplyRes = await client.callTool({
        name: "profile_apply",
        arguments: { action: "apply", profilePath },
      });
      expect(secondApplyRes.isError).not.toBe(true);
      expect(getSingleTextJson(secondApplyRes)).toMatchObject({
        applied: [],
        historyId: null,
      });

      // 4. Verify confirms compliance
      const verifyRes = await client.callTool({
        name: "profile_apply",
        arguments: { action: "verify", profilePath },
      });
      expect(verifyRes.isError).not.toBe(true);
      expect(getSingleTextJson(verifyRes)).toMatchObject({
        compliant: true,
        driftCount: 0,
      });

      // 5. Undo restores original value and deletes previously absent key
      const undoRes = await client.callTool({
        name: "undo",
        arguments: { historyId: applyPayload.historyId as string },
      });
      expect(undoRes.isError).not.toBe(true);
      expect(state.settingsGlobal.get("window_animation_scale")).toBe("1");
      expect(state.settingsGlobal.has("stay_on_while_plugged_in")).toBe(false);
    } finally {
      await close();
    }
  });

  it("executes scrollToText and tapAndWaitChange in a single ui_act call", async () => {
    const { transport, state } = createMockTransport({ uiXmlAfterTap: SAMPLE_UI_XML_AFTER });
    const { client, close } = await connectTestClient({ transport });
    try {
      const result = await client.callTool({
        name: "ui_act",
        arguments: {
          driver: "adb",
          actions: [
            { type: "scrollToText", text: "Continue", maxSwipes: 1 },
            { type: "tapAndWaitChange", text: "Continue", waitForText: "Done" },
          ],
        },
      });
      expect(result.isError).not.toBe(true);
      expect(getSingleTextJson(result)).toMatchObject({
        executedCount: 2,
        steps: [{ type: "scrollToText", ref: "e1" }, { type: "tapAndWaitChange" }],
      });
      expect(state.shellCommands.filter((cmd) => cmd.startsWith("input "))).toEqual([
        "input tap 200 240",
      ]);
    } finally {
      await close();
    }
  });

  it.each([
    { type: "scrollToText", text: "Continue", maxSwipes: 0 },
    { type: "tapAndWaitChange", text: "Continue", ref: "e1" },
  ])("rejects invalid $type arguments before ui_act sends commands", async (action) => {
    const { transport, state } = createMockTransport();
    const { client, close } = await connectTestClient({ transport });
    try {
      const result = await client.callTool({ name: "ui_act", arguments: { actions: [action] } });
      expect(result.isError).toBe(true);
      expect(getSingleTextJson(result)).toMatchObject({ error: { code: "INVALID_ARGUMENTS" } });
      expect(state.shellCommands).toEqual([]);
    } finally {
      await close();
    }
  });

  it("uses maxNodes to validate a ref and hash without returning a snapshot", async () => {
    const { transport } = createMockTransport();
    const { client, close } = await connectTestClient({ transport });
    try {
      const tree = await client.callTool({ name: "ui_snapshot", arguments: { maxNodes: 1 } });
      const snapshot = getSingleTextJson(tree) as { stateHash: string };
      expect(snapshot).toMatchObject({ truncated: true, elementCount: 1, stateHash: expect.any(String) });
      const result = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", ref: "e1" }],
          maxNodes: 1,
          expectedStateHash: snapshot.stateHash,
        },
      });
      expect(result.isError).not.toBe(true);
      const payload = getSingleTextJson(result);
      expect(payload).toMatchObject({ executedCount: 1, initialStateHash: snapshot.stateHash });
      expect(payload).not.toHaveProperty("snapshot");
    } finally {
      await close();
    }
  });

  it("executes ui_snapshot (snapshot + native image screenshot) and ui_act with strict guard and staleness checks", async () => {
    const { transport, state } = createMockTransport();
    const { client, close } = await connectTestClient({ transport });

    try {
      // 1. Default snapshot mode returns compact e1..eN strings + stateHash (< 4 KB)
      const snapRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { maxNodes: 50 },
      });
      expect(snapRes.isError).not.toBe(true);
      const snapPayload = getSingleTextJson(snapRes) as {
        format: string;
        serial: string;
        stateHash: string;
        elements: string[];
      };
      expect(snapPayload.format).toBe("compact");
      expect(snapPayload.serial).toBe("EMU-001");
      expect(snapPayload.stateHash).toMatch(/^[0-9a-f]{16}$/);
      expect(snapPayload.elements).toHaveLength(2);
      expect(snapPayload.elements[0]).toMatch(/^e1\s+Button\b/);
      expect(snapPayload.elements[1]).toMatch(/^e2\s+EditText\b/);

      // 1b. format="full" returns full UiElement[] objects with identical stateHash
      const fullSnapRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { maxNodes: 50, format: "full" },
      });
      expect(fullSnapRes.isError).not.toBe(true);
      const fullSnapPayload = getSingleTextJson(fullSnapRes) as {
        serial: string;
        stateHash: string;
        elements: Array<{ ref: string; text: string; clickable: boolean }>;
      };
      expect(fullSnapPayload.serial).toBe("EMU-001");
      expect(fullSnapPayload.stateHash).toBe(snapPayload.stateHash);
      expect(fullSnapPayload.elements.map((el) => el.ref)).toEqual(["e1", "e2"]);
      expect(fullSnapPayload.elements[0]?.clickable).toBe(true);

      // 2. Screenshot mode returns native MCP image block (image/png base64) + short text summary
      const shotRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "screenshot", maxDimension: 16 },
      });
      expect(shotRes.isError).not.toBe(true);
      const blocks = (shotRes as { readonly content: readonly Record<string, unknown>[] })
        .content;
      expect(blocks).toHaveLength(2);

      const imageBlock = blocks[0];
      const textBlock = blocks[1];
      expect(imageBlock?.type).toBe("image");
      expect(imageBlock?.mimeType).toBe("image/png");
      expect(typeof imageBlock?.data).toBe("string");

      const decodedPng = Buffer.from(String(imageBlock?.data), "base64");
      expect(parsePngDimensions(decodedPng)).toEqual({ width: 16, height: 8 });

      expect(textBlock?.type).toBe("text");
      const summary = JSON.parse(String(textBlock?.text)) as Record<string, unknown>;
      expect(summary).toMatchObject({
        serial: "EMU-001",
        mimeType: "image/png",
        width: 16,
        height: 8,
        originalWidth: 32,
        originalHeight: 16,
        resized: true,
      });
      expect(summary).not.toHaveProperty("base64");

      // 3. ui_act executes batch with matching expectedStateHash and compact thenSnapshot by default
      const actRes = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [
            { type: "tap", ref: "e1" },
            { type: "type", text: "secret token" },
            { type: "key", key: "KEYCODE_ENTER" },
          ],
          expectedStateHash: snapPayload.stateHash,
          thenSnapshot: true,
        },
      });
      expect(actRes.isError).not.toBe(true);
      const actPayload = getSingleTextJson(actRes) as {
        executedCount: number;
        steps: Array<{ type: string; command?: string }>;
        snapshot?: { format?: string; stateHash: string; elements: string[] };
      };
      expect(actPayload.executedCount).toBe(3);
      expect(actPayload.steps[1]?.command).toBe("'input' 'text' <redacted>");
      expect(actPayload.steps[1]?.command).not.toContain("secret");
      expect(actPayload.snapshot?.format).toBe("compact");
      expect(actPayload.snapshot?.stateHash).toBe(snapPayload.stateHash);
      expect(actPayload.snapshot?.elements[0]).toMatch(/^e1\s+Button\b/);

      const submitted = await client.callTool({
        name: "ui_act", arguments: { actions: [{ type: "type", text: "secret", submit: true }] },
      });
      expect(submitted.isError).not.toBe(true);
      expect(getSingleTextJson(submitted)).toMatchObject({
        steps: [{ command: "'input' 'text' <redacted>+'input' 'keyevent' 'ENTER'" }],
      });

      // 3b. ui_act with explicit expectedStateHash bypasses cache and revalidates tree (2 dumps: pre + thenSnapshot)
      const dumpsBeforeHashAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      const hashActRes = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", ref: "e1" }],
          expectedStateHash: snapPayload.stateHash,
          thenSnapshot: true,
          settleTimeoutMs: 0,
          format: "full",
        },
      });
      expect(hashActRes.isError).not.toBe(true);
      const hashActPayload = getSingleTextJson(hashActRes) as {
        executedCount: number;
        snapshot?: { stateHash: string; elements: Array<{ ref: string; clickable: boolean }> };
      };
      expect(hashActPayload.executedCount).toBe(1);
      expect(hashActPayload.snapshot?.elements.map((el) => el.ref)).toEqual(["e1", "e2"]);
      const dumpsAfterHashAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      expect(dumpsAfterHashAct - dumpsBeforeHashAct).toBe(2);

      // 3b-cache. Ref-only ui_act without expectedStateHash reuses snapshot cache (only 1 dump for thenSnapshot!)
      const dumpsBeforeCachedAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      const fullActRes = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", ref: "e1" }],
          thenSnapshot: true,
          settleTimeoutMs: 0,
          format: "full",
        },
      });
      expect(fullActRes.isError).not.toBe(true);
      const fullActPayload = getSingleTextJson(fullActRes) as {
        executedCount: number;
        snapshot?: { stateHash: string; elements: Array<{ ref: string; clickable: boolean }> };
      };
      expect(fullActPayload.executedCount).toBe(1);
      expect(fullActPayload.snapshot?.elements.map((el) => el.ref)).toEqual(["e1", "e2"]);
      const dumpsAfterCachedAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      expect(dumpsAfterCachedAct - dumpsBeforeCachedAct).toBe(1);

      // 3c. app_manage(launch) invalidates the snapshot cache so the next ui_act dumps fresh
      const launchInvalidation = await client.callTool({
        name: "app_manage",
        arguments: { action: "launch", packageName: "com.example.user" },
      });
      expect(launchInvalidation.isError).not.toBe(true);
      const dumpsBeforeUncachedAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      const postLaunchAct = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", ref: "e1" }],
          expectedStateHash: snapPayload.stateHash,
        },
      });
      expect(postLaunchAct.isError).not.toBe(true);
      const dumpsAfterUncachedAct = state.shellCommands.filter((cmd) =>
        cmd.includes("uiautomator"),
      ).length;
      expect(dumpsAfterUncachedAct - dumpsBeforeUncachedAct).toBe(1);

      // 4. ui_act forwards maxNodes to match truncated ui_snapshot hashes without false STALE_UI_STATE
      const truncatedSnapRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { maxNodes: 1 },
      });
      expect(truncatedSnapRes.isError).not.toBe(true);
      const truncatedSnap = getSingleTextJson(truncatedSnapRes) as {
        stateHash: string;
        elementCount: number;
        truncated: boolean;
      };
      expect(truncatedSnap.elementCount).toBe(1);
      expect(truncatedSnap.truncated).toBe(true);

      const matchedTruncatedActRes = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", ref: "e1" }],
          expectedStateHash: truncatedSnap.stateHash,
          maxNodes: 1,
          thenSnapshot: true,
        },
      });
      expect(matchedTruncatedActRes.isError).not.toBe(true);
      const matchedTruncatedAct = getSingleTextJson(matchedTruncatedActRes) as {
        executedCount: number;
        snapshot?: { elementCount: number; truncated: boolean };
      };
      expect(matchedTruncatedAct.executedCount).toBe(1);
      expect(matchedTruncatedAct.snapshot).toMatchObject({
        elementCount: 1,
        truncated: true,
      });

      // 5. ui_act rejects stale expectedStateHash with STALE_UI_STATE
      state.uiXml = SAMPLE_UI_XML_AFTER;
      const staleRes = await client.callTool({
        name: "ui_act",
        arguments: {
          actions: [{ type: "tap", x: 120, y: 220 }],
          expectedStateHash: snapPayload.stateHash,
        },
      });
      expect(staleRes.isError).toBe(true);
      expect(getSingleTextJson(staleRes)).toMatchObject({
        error: {
          code: "STALE_UI_STATE",
          retryable: true,
        },
      });

      // 6. lockUiByDefault blocks in strict mode unless allowUi=true
      const lockedRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { lockUiByDefault: true },
      });
      expect(lockedRes.isError).toBe(true);
      expect(getSingleTextJson(lockedRes)).toMatchObject({
        error: {
          code: "POLICY_BLOCKED",
          retryable: false,
        },
      });

      const unlockedRes = await client.callTool({
        name: "ui_snapshot",
        arguments: { lockUiByDefault: true, allowUi: true },
      });
      expect(unlockedRes.isError).not.toBe(true);

      // 6. Sensitive app / FLAG_SECURE blocks both ui_snapshot and ui_act in strict mode
      state.sensitiveScreen = true;
      const blockedSnap = await client.callTool({
        name: "ui_snapshot",
        arguments: {},
      });
      expect(blockedSnap.isError).toBe(true);
      expect(getSingleTextJson(blockedSnap)).toMatchObject({
        error: {
          code: "POLICY_BLOCKED",
          retryable: false,
        },
      });

      const blockedShot = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "screenshot" },
      });
      expect(blockedShot.isError).toBe(true);
      expect(getSingleTextJson(blockedShot)).toMatchObject({
        error: {
          code: "POLICY_BLOCKED",
          retryable: false,
        },
      });

      const commandsBeforeBlockedAct = state.shellCommands.length;
      const blockedAct = await client.callTool({
        name: "ui_act",
        arguments: { actions: [{ type: "tap", x: 50, y: 50 }] },
      });
      expect(blockedAct.isError).toBe(true);
      expect(getSingleTextJson(blockedAct)).toMatchObject({
        error: {
          code: "POLICY_BLOCKED",
          retryable: false,
        },
      });
      const actShellCommands = state.shellCommands.slice(commandsBeforeBlockedAct);
      expect(actShellCommands.some((cmd) => cmd.startsWith("input "))).toBe(false);
    } finally {
      await close();
    }
  });

  it("returns structured JSON error envelopes for invalid arguments, unknown tools, and unexpected errors without leaking stack traces", async () => {
    const { transport, state } = createMockTransport();
    const { client, close } = await connectTestClient({ transport });

    try {
      // Unknown tool
      const unknownRes = await client.callTool({
        name: "nonexistent_tool",
        arguments: {},
      });
      expect(unknownRes.isError).toBe(true);
      expect(getSingleTextJson(unknownRes)).toMatchObject({
        error: {
          code: "TOOL_NOT_FOUND",
          retryable: false,
        },
      });

      // Invalid arguments across tools (schema + cross-field validation)
      const invalidCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [
        { name: "device_list", arguments: { unknownField: true } },
        { name: "device_info", arguments: { device: "   " } },
        { name: "app_manage", arguments: { action: "bogus" } },
        { name: "app_manage", arguments: { action: "install" } },
        { name: "app_manage", arguments: { action: "list", url: "https://example.org" } },
        { name: "app_manage", arguments: { action: "launch", packageName: "com.example.user", query: "user" } },
        { name: "debloat", arguments: { action: "sync", device: "EMU-001" } },
        { name: "profile_apply", arguments: { action: "dry-run" } },
        { name: "undo", arguments: {} },
        { name: "ui_snapshot", arguments: { mode: "snapshot", maxDimension: 640 } },
        { name: "ui_snapshot", arguments: { mode: "screenshot", maxNodes: 10 } },
        { name: "ui_snapshot", arguments: { mode: "screenshot", format: "compact" } },
        { name: "ui_snapshot", arguments: { format: "full", sinceStateHash: "hash" } },
        { name: "ui_act", arguments: { actions: [{ type: "key", key: "HOME" }], delta: true } },
        { name: "ui_act", arguments: { actions: [{ type: "key", key: "HOME" }], delta: true, thenSnapshot: true, format: "full" } },
        { name: "ui_snapshot", arguments: { mode: "screenshot", sinceStateHash: "hash" } },
        { name: "ui_snapshot", arguments: { sinceStateHash: "   " } },
        { name: "ui_snapshot", arguments: { sinceStateHash: "abc" } },
        { name: "ui_snapshot", arguments: { delta: true } },
        { name: "ui_snapshot", arguments: { delta: true, sinceStateHash: "abc", format: "full" } },
        { name: "ui_snapshot", arguments: { maxNodes: 4097 } },
        { name: "ui_act", arguments: { actions: [{ type: "wait", ms: 0 }], thenSnapshot: true, sinceStateHash: "abc" } },
        ...[{ guardMode: "strict" }, { format: "compact" }, { settleTimeoutMs: 0 }].map(options => ({
          name: "app_manage", arguments: { action: "launch", packageName: "com.example.user", ...options },
        })),
        ...[{ format: "compact" }, { settleTimeoutMs: 0 }].map(options => ({
          name: "ui_act", arguments: { actions: [{ type: "wait", ms: 1 }], ...options },
        })),
        { name: "ui_act", arguments: { actions: [] } },
        { name: "ui_act", arguments: { actions: [{ type: "tap" }] } },
      ];

      for (const call of invalidCalls) {
        const res = await client.callTool(call);
        expect(res.isError).toBe(true);
        const payload = getSingleTextJson(res) as {
          error: { code: string; message: string; retryable: boolean };
        };
        expect(payload.error.code).toBe("INVALID_ARGUMENTS");
        expect(payload.error.retryable).toBe(false);
        expect(payload.error.message.length).toBeGreaterThan(0);
      }

      // Unexpected Error with sensitive single-line payload + stack frames must return generic message
      const boom = new Error(
        'SENSITIVE_SINGLE_LINE_DUMP token=secret-999 <node text="2FA 123456" />\n    at secretInternalFrame (file:///secret/internal.ts:42:9)',
      );
      state.failNextShellWith = boom;

      const internalRes = await client.callTool({
        name: "device_info",
        arguments: {},
      });
      expect(internalRes.isError).toBe(true);
      const internalPayload = getSingleTextJson(internalRes) as {
        error: { code: string; message: string; retryable: boolean };
      };
      expect(internalPayload.error).toEqual({
        code: "INTERNAL_ERROR",
        message: "Unexpected internal error.",
        retryable: false,
      });
      expect(internalPayload.error.message).not.toContain("SENSITIVE_SINGLE_LINE_DUMP");
      expect(internalPayload.error.message).not.toContain("secret-999");
      expect(internalPayload.error.message).not.toContain("123456");
      expect(internalPayload.error.message).not.toContain("secretInternalFrame");
    } finally {
      await close();
    }
  });

  it("waits for in-flight ADB operations to finish before closing the transport and blocks new calls once closing", async () => {
    let releasePendingProps: (() => void) | undefined;
    let enteredPendingProps: (() => void) | undefined;
    const pendingPropsEntered = new Promise<void>((resolve) => {
      enteredPendingProps = resolve;
    });

    const closeSpy = vi.fn(async () => undefined);
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "EMU-001", state: "device" as const }]),
      getDeviceProps: vi.fn(
        async () =>
          await new Promise<Record<string, string>>((resolve) => {
            enteredPendingProps?.();
            releasePendingProps = () =>
              resolve({
                "ro.product.model": "Pixel 9",
                "ro.product.manufacturer": "Google",
                "ro.product.brand": "google",
                "ro.build.version.release": "16",
                "ro.build.version.sdk": "36",
                "ro.miui.ui.version.name": "",
              });
          }),
      ),
      shell: vi.fn(async () => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        truncated: false,
      })),
      enqueue: vi.fn(async (_serial, task) => task()),
      close: closeSpy,
    };

    const server = createPalmoMcpServer({
      transport,
      dataDir: createTempDir(),
      env: {},
    });
    const client = new Client({ name: "palmo-drain-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const inFlightCall = client.callTool({
      name: "device_list",
      arguments: {},
    });
    await pendingPropsEntered;

    // Initiate server shutdown while device_list is still awaiting getDeviceProps
    const serverClosePromise = server.close();
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Transport must NOT be closed before the in-flight operation settles
    expect(closeSpy).not.toHaveBeenCalled();

    // New calls issued while closing must be rejected cleanly with SERVER_CLOSED
    const rejectedDuringClose = await client.callTool({
      name: "device_list",
      arguments: {},
    });
    expect(rejectedDuringClose.isError).toBe(true);
    expect(getSingleTextJson(rejectedDuringClose)).toMatchObject({
      error: {
        code: "SERVER_CLOSED",
        retryable: false,
      },
    });

    // Release pending operation: call completes, then transport closes exactly once
    releasePendingProps?.();
    const firstResult = await inFlightCall;
    expect(firstResult.isError).not.toBe(true);

    await serverClosePromise;
    await client.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("logs a sanitized warning to stderr when transport close fails without throwing", async () => {
    const stderrWriteSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);

    try {
      const transport: AdbTransport = {
        listDevices: vi.fn(async () => []),
        getDeviceProps: vi.fn(async () => ({})),
        shell: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          truncated: false,
        })),
        enqueue: vi.fn(async (_serial, task) => task()),
        close: vi.fn(async () => {
          throw new Error("SENSITIVE_CLOSE_DUMP token=xyz");
        }),
      };

      const { close } = await connectTestClient({ transport });
      await expect(close()).resolves.toBeUndefined();

      expect(stderrWriteSpy).toHaveBeenCalledWith(
        "Warning [TRANSPORT_CLOSE_FAILED]: Unexpected internal error.\n",
      );
    } finally {
      stderrWriteSpy.mockRestore();
    }
  });

  it("runs stdio-only JSON-RPC protocol cleanly via runStdioMcpServer without stdout logs and closes transport on EOF", async () => {
    const { transport, closeSpy } = createMockTransport();
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    const receivedLines: string[] = [];
    let buffer = "";
    const waiters: Array<() => void> = [];

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          receivedLines.push(line);
          while (waiters.length > 0) {
            waiters.shift()?.();
          }
        }
        idx = buffer.indexOf("\n");
      }
    });

    const waitForLines = async (count: number): Promise<void> => {
      while (receivedLines.length < count) {
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
        });
      }
    };

    const serverRun = runStdioMcpServer({
      stdin,
      stdout,
      registerSignals: false,
      transport,
    });

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1.0.0" },
        },
      })}\n`,
    );
    await waitForLines(1);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      })}\n`,
    );
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      })}\n`,
    );
    await waitForLines(2);

    // Every single line on stdout must be valid JSON-RPC 2.0 (zero stray logs)
    const messages = receivedLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(messages[0]?.jsonrpc).toBe("2.0");
    expect(messages[0]?.id).toBe(1);
    expect(messages[1]?.jsonrpc).toBe("2.0");
    expect(messages[1]?.id).toBe(2);

    const toolsResult = messages[1]?.result as { tools: Array<{ name: string }> };
    expect(toolsResult.tools.map((t) => t.name)).toEqual([...EXPECTED_SPEC_TOOL_NAMES]);

    stdin.end();
    await serverRun;

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("forwards every injected dependency from runStdioMcpServer to the server", async () => {
    const stdin = new PassThrough();
    const snapshotCache = new UiSnapshotCache();
    const serverRun = runStdioMcpServer({
      stdin,
      stdout: new PassThrough(),
      registerSignals: false,
      snapshotCache,
    });
    stdin.end();
    stdin.resume();
    await serverRun;
    expect(snapshotCache.isClosed).toBe(true);
  });

  it("shuts down runStdioMcpServer and closes ADB transport cleanly on SIGINT", async () => {
    const { transport, closeSpy } = createMockTransport();
    const stdin = new PassThrough();
    const stdout = new PassThrough();

    const serverRun = runStdioMcpServer({
      stdin,
      stdout,
      registerSignals: true,
      transport,
    });

    // Wait a tick so connect() and signal listeners are active.
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.emit("SIGINT");

    await serverRun;
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("supports driver='scrcpy' in ui_act & ui_snapshot (keeping exactly 10 tools), reuses persistent session, enforces strict guard, and closes scrcpyManager on shutdown", async () => {
    const { transport, state, closeSpy: transportCloseSpy } = createMockTransport();
    const scrcpyPng = makeSamplePng(48, 24);
    const tapSpy = vi.fn(async () => undefined);
    const frameSpy = vi.fn(async () => scrcpyPng);
    const sessionCloseSpy = vi.fn(async () => undefined);

    const factorySpy = vi.fn(async (opts: { readonly serial: string }) => {
      let open = true;
      return {
        serial: opts.serial,
        get isOpen() {
          return open;
        },
        tap: tapSpy,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        captureFramePng: frameSpy,
        close: async () => {
          open = false;
          await sessionCloseSpy();
        },
      } satisfies FastUiSession;
    });

    const scrcpyManager = new ScrcpySessionManager({
      dataDir: createTempDir(),
      env: {},
      sessionFactory: factorySpy,
    });
    const mcpServer = createPalmoMcpServer({
      transport,
      scrcpyManager,
      dataDir: createTempDir(),
      env: {},
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "palmo-scrcpy-mcp-test", version: "1.0.0" });

    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Tool count invariant: STILL strictly 10 tools!
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([...EXPECTED_SPEC_TOOL_NAMES]);

      // 1. ui_snapshot(mode="snapshot", driver="scrcpy") rejected as INVALID_ARGUMENTS
      const invalidSnapDriver = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "snapshot", driver: "scrcpy" },
      });
      expect(invalidSnapDriver.isError).toBe(true);
      expect(getSingleTextJson(invalidSnapDriver)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });

      // 2. ui_act with driver="scrcpy" in open mode opens persistent session once
      const act1 = await client.callTool({
        name: "ui_act",
        arguments: {
          driver: "scrcpy",
          guardMode: "open",
          actions: [{ type: "tap", x: 111, y: 222 }],
        },
      });
      expect(act1.isError).not.toBe(true);
      expect(getSingleTextJson(act1)).toMatchObject({
        serial: "EMU-001",
        driver: "scrcpy",
        executedCount: 1,
      });
      expect(tapSpy).toHaveBeenCalledWith(111, 222);
      expect(factorySpy).toHaveBeenCalledTimes(1);

      // 3. ui_snapshot(mode="screenshot", driver="scrcpy", guardMode="open") reuses the SAME open video-capable session!
      const shot = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "screenshot", driver: "scrcpy", guardMode: "open" },
      });
      expect(shot.isError).not.toBe(true);
      const blocks = shot.content as Array<Record<string, unknown>>;
      expect(blocks[0]).toMatchObject({ type: "image", mimeType: "image/png" });
      const summary = JSON.parse(String(blocks[1]?.text)) as {
        driver: string;
        width: number;
        height: number;
      };
      expect(summary).toMatchObject({ driver: "scrcpy", width: 48, height: 24 });
      expect(frameSpy).toHaveBeenCalledTimes(1);
      expect(factorySpy).toHaveBeenCalledTimes(1);

      // 4. Strict guard blocks ui_act & ui_snapshot(screenshot) with driver="scrcpy" and tears down any video stream
      state.sensitiveScreen = true;
      const blockedAct = await client.callTool({
        name: "ui_act",
        arguments: {
          driver: "scrcpy",
          actions: [{ type: "tap", x: 5, y: 6 }],
        },
      });
      expect(blockedAct.isError).toBe(true);
      expect(getSingleTextJson(blockedAct)).toMatchObject({
        error: { code: "POLICY_BLOCKED", retryable: false },
      });
      expect(tapSpy).toHaveBeenCalledTimes(1);

      const blockedShot = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "screenshot", driver: "scrcpy" },
      });
      expect(blockedShot.isError).toBe(true);
      expect(getSingleTextJson(blockedShot)).toMatchObject({
        error: { code: "POLICY_BLOCKED", retryable: false },
      });
      expect(frameSpy).toHaveBeenCalledTimes(1);
      // Video session was torn down by strict screenshot finally -> no continuous capture left running!
      expect(scrcpyManager.hasActiveVideoSession("EMU-001")).toBe(false);
    } finally {
      await client.close();
      await mcpServer.close();
    }

    expect(scrcpyManager.isClosed).toBe(true);
    expect(sessionCloseSpy).toHaveBeenCalledTimes(1);
    expect(transportCloseSpy).toHaveBeenCalledTimes(1);

    // 5. Explicit driver="scrcpy" with unconfigured server returns SCRCPY_UNAVAILABLE
    const unconfiguredServer = createPalmoMcpServer({
      transport,
      dataDir: createTempDir(),
      env: {},
    });
    const [c2t, s2t] = InMemoryTransport.createLinkedPair();
    const client2 = new Client({ name: "palmo-scrcpy-unavail", version: "1.0.0" });
    await Promise.all([unconfiguredServer.connect(s2t), client2.connect(c2t)]);
    try {
      const unavail = await client2.callTool({
        name: "ui_act",
        arguments: {
          driver: "scrcpy",
          actions: [{ type: "tap", x: 10, y: 20 }],
        },
      });
      expect(unavail.isError).toBe(true);
      expect(getSingleTextJson(unavail)).toMatchObject({
        error: { code: "SCRCPY_UNAVAILABLE", retryable: false },
      });
    } finally {
      await client2.close();
      await unconfiguredServer.close();
    }
  });

  it("enforces PALMO_FORCE_STRICT via server deps.env across ui_snapshot (snapshot/screenshot) and ui_act", async () => {
    const { transport } = createMockTransport();
    const mcpServer = createPalmoMcpServer({
      transport,
      dataDir: createTempDir(),
      env: { PALMO_FORCE_STRICT: "1" },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "palmo-force-strict-mcp-test", version: "1.0.0" });

    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const blockedSnap = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "snapshot", guardMode: "open" },
      });
      expect(blockedSnap.isError).toBe(true);
      const blockedSnapErr = getSingleTextJson(blockedSnap) as {
        error: { code: string; message: string; retryable: boolean };
      };
      expect(blockedSnapErr.error).toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(blockedSnapErr.error.message).toContain("FORCE_STRICT_ENFORCED");

      const blockedShot = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "screenshot", guardMode: "open" },
      });
      expect(blockedShot.isError).toBe(true);
      const blockedShotErr = getSingleTextJson(blockedShot) as {
        error: { code: string; message: string; retryable: boolean };
      };
      expect(blockedShotErr.error).toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(blockedShotErr.error.message).toContain("FORCE_STRICT_ENFORCED");

      const blockedAct = await client.callTool({
        name: "ui_act",
        arguments: {
          guardMode: "open",
          actions: [{ type: "key", key: "HOME" }],
        },
      });
      expect(blockedAct.isError).toBe(true);
      const blockedActErr = getSingleTextJson(blockedAct) as {
        error: { code: string; message: string; retryable: boolean };
      };
      expect(blockedActErr.error).toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(blockedActErr.error.message).toContain("FORCE_STRICT_ENFORCED");

      // Strict mode continues to work normally under PALMO_FORCE_STRICT=1
      const okStrictSnap = await client.callTool({
        name: "ui_snapshot",
        arguments: { mode: "snapshot", guardMode: "strict" },
      });
      expect(okStrictSnap.isError).not.toBe(true);

      // storage_manage also enforces PALMO_FORCE_STRICT via deps.env
      const blockedStorageTrash = await client.callTool({
        name: "storage_manage",
        arguments: {
          action: "trash",
          paths: ["/sdcard/DCIM/Camera/a.jpg"],
          guardMode: "open",
        },
      });
      expect(blockedStorageTrash.isError).toBe(true);
      const blockedStorageErr = getSingleTextJson(blockedStorageTrash) as {
        error: { code: string; message: string; retryable: boolean };
      };
      expect(blockedStorageErr.error).toMatchObject({
        code: "POLICY_BLOCKED",
        retryable: false,
      });
      expect(blockedStorageErr.error.message).toContain("FORCE_STRICT_ENFORCED");
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });

  it("executes storage_manage (analyze, list, trash, move + undo), respects injected historyStore, invalidates snapshotCache on mutations, and validates parameters", async () => {
    const { transport, state } = createMockTransport();
    const customHistoryStore = new HistoryStore({ dataDir: createTempDir("palmo-mcp-storage-") });
    const snapshotCache = new UiSnapshotCache();
    const { client, close } = await connectTestClient({
      transport,
      historyStore: customHistoryStore,
      snapshotCache,
      env: {},
    });

    try {
      // Seed snapshotCache via ui_snapshot
      const seedSnap = await client.callTool({
        name: "ui_snapshot",
        arguments: {},
      });
      expect(seedSnap.isError).not.toBe(true);
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      const analyzeRes = await client.callTool({
        name: "storage_manage",
        arguments: { action: "analyze", path: "/sdcard", limit: 10, minSizeMb: 10 },
      });
      expect(analyzeRes.isError).not.toBe(true);
      expect(state.shellCommands).toContain(
        "find -H /sdcard -mindepth 1 -maxdepth 1 -type d ! -name Android -exec du -k -s -- {} +",
      );
      expect(state.shellCommands.some((c) => c.startsWith("du -k -H -d 1"))).toBe(false);
      expect(getSingleTextJson(analyzeRes)).toMatchObject({
        serial: "EMU-001",
        path: "/sdcard",
        excludedPaths: ["/sdcard/Android/data", "/sdcard/Android/obb"],
        storageSummary: { appSizeMb: 100, downloadsSizeMb: 15 },
        topDirectories: [{ path: "/sdcard/Download", sizeMb: 15 }],
        largestFiles: [{ path: "/sdcard/Download/stale.apk", sizeMb: 15 }],
      });
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      const analyzeAndroidRes = await client.callTool({
        name: "storage_manage",
        arguments: {
          action: "analyze",
          path: "/sdcard",
          limit: 10,
          minSizeMb: 10,
          includeAndroid: true,
        },
      });
      expect(analyzeAndroidRes.isError).not.toBe(true);
      expect(state.shellCommands).toContain(
        "find -H /sdcard -mindepth 1 -maxdepth 1 -type d -exec du -k -s -- {} +",
      );
      expect(getSingleTextJson(analyzeAndroidRes)).toMatchObject({
        serial: "EMU-001",
        path: "/sdcard",
        excludedPaths: [],
        topDirectories: [
          { path: "/sdcard/Download", sizeMb: 15 },
          { path: "/sdcard/Android", sizeMb: 4 },
        ],
      });

      const listRes = await client.callTool({
        name: "storage_manage",
        arguments: { action: "list", path: "/sdcard/Download", limit: 20 },
      });
      expect(listRes.isError).not.toBe(true);
      expect(getSingleTextJson(listRes)).toMatchObject({
        serial: "EMU-001",
        path: "/sdcard/Download",
        count: 1,
        entries: [{ name: "stale.apk", kind: "file" }],
      });
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      // Default dryRun=true on trash preserves snapshotCache
      const dryTrash = await client.callTool({
        name: "storage_manage",
        arguments: { action: "trash", paths: ["/sdcard/Download/stale.apk"] },
      });
      expect(dryTrash.isError).not.toBe(true);
      expect(getSingleTextJson(dryTrash)).toMatchObject({
        dryRun: true,
        guardMode: "strict",
        historyId: null,
        moved: [],
      });
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      // Strict mode blocks protected path (dryRun=true keeps snapshotCache)
      const blockedProtected = await client.callTool({
        name: "storage_manage",
        arguments: { action: "trash", paths: ["/sdcard/DCIM/Camera"] },
      });
      expect(blockedProtected.isError).toBe(true);
      expect(getSingleTextJson(blockedProtected)).toMatchObject({
        error: { code: "POLICY_BLOCKED", retryable: false },
      });
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      // Apply move invalidates snapshotCache + undo via injected historyStore
      const moveRes = await client.callTool({
        name: "storage_manage",
        arguments: {
          action: "move",
          from: "/sdcard/Download/stale.apk",
          to: "/sdcard/Documents/stale.apk",
          dryRun: false,
        },
      });
      expect(moveRes.isError).not.toBe(true);
      expect(snapshotCache.get("EMU-001")).toBeUndefined();
      const movePayload = getSingleTextJson(moveRes) as {
        moved: boolean;
        historyId: string;
      };
      expect(movePayload.moved).toBe(true);
      expect(state.storageNodes.has("/sdcard/Documents/stale.apk")).toBe(true);
      expect((await customHistoryStore.load(movePayload.historyId)).source).toBe("storage:move");

      const undoMove = await client.callTool({
        name: "undo",
        arguments: { historyId: movePayload.historyId },
      });
      expect(undoMove.isError).not.toBe(true);
      expect(state.storageNodes.has("/sdcard/Download/stale.apk")).toBe(true);

      // Re-seed snapshotCache, then apply trash -> invalidates snapshotCache
      await client.callTool({ name: "ui_snapshot", arguments: {} });
      expect(snapshotCache.get("EMU-001")).toBeDefined();

      const trashRes = await client.callTool({
        name: "storage_manage",
        arguments: {
          action: "trash",
          paths: ["/sdcard/Download/stale.apk"],
          dryRun: false,
        },
      });
      expect(trashRes.isError).not.toBe(true);
      expect(snapshotCache.get("EMU-001")).toBeUndefined();
      const trashPayload = getSingleTextJson(trashRes) as { historyId: string };
      expect(state.storageNodes.has("/sdcard/Download/stale.apk")).toBe(false);

      const undoTrash = await client.callTool({
        name: "undo",
        arguments: { historyId: trashPayload.historyId },
      });
      expect(undoTrash.isError).not.toBe(true);
      expect(state.storageNodes.has("/sdcard/Download/stale.apk")).toBe(true);

      // Failed mutating trash (dryRun: false) also invalidates snapshotCache
      await client.callTool({ name: "ui_snapshot", arguments: {} });
      expect(snapshotCache.get("EMU-001")).toBeDefined();
      const failedApplyTrash = await client.callTool({
        name: "storage_manage",
        arguments: {
          action: "trash",
          paths: ["/sdcard/DCIM/Camera"],
          dryRun: false,
        },
      });
      expect(failedApplyTrash.isError).toBe(true);
      expect(snapshotCache.get("EMU-001")).toBeUndefined();

      // Disallowed and missing parameter validation
      const badAnalyze = await client.callTool({
        name: "storage_manage",
        arguments: { action: "analyze", dryRun: false },
      });
      expect(badAnalyze.isError).toBe(true);
      expect(getSingleTextJson(badAnalyze)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });

      for (const badIncludeAndroidArgs of [
        { action: "list", includeAndroid: true },
        { action: "trash", paths: ["/sdcard/Download/stale.apk"], includeAndroid: true },
        {
          action: "move",
          from: "/sdcard/Download/stale.apk",
          to: "/sdcard/Documents/stale.apk",
          includeAndroid: true,
        },
      ]) {
        const res = await client.callTool({
          name: "storage_manage",
          arguments: badIncludeAndroidArgs,
        });
        expect(res.isError).toBe(true);
        expect(getSingleTextJson(res)).toMatchObject({
          error: { code: "INVALID_ARGUMENTS", retryable: false },
        });
      }

      const missingTrashPaths = await client.callTool({
        name: "storage_manage",
        arguments: { action: "trash" },
      });
      expect(missingTrashPaths.isError).toBe(true);
      expect(getSingleTextJson(missingTrashPaths)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });

      const missingMoveTo = await client.callTool({
        name: "storage_manage",
        arguments: { action: "move", from: "/sdcard/Download/stale.apk" },
      });
      expect(missingMoveTo.isError).toBe(true);
      expect(getSingleTextJson(missingMoveTo)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS", retryable: false },
      });
    } finally {
      await close();
    }
  });

  it("caps MCP storage_manage analyze response strictly within 8 KB UTF-8 when long paths would overflow", async () => {
    const longName = `diretorio_ação_café_${"a".repeat(130)}`;
    const duLines = Array.from({ length: 20 }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      return `${(20 + i) * 1024}\t/sdcard/${longName}_${idx}`;
    }).join("\n");
    const mediaStoreRows = Array.from({ length: 20 }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      return `Row: ${i} _size=${(40 + i) * 1024 * 1024}, _data=/storage/emulated/0/${longName}_${idx}/clip_${idx}.mp4`;
    }).join("\n");
    const apkLines = Array.from({ length: 20 }, (_, i) => {
      const idx = String(i + 1).padStart(2, "0");
      return `${(5 + i) * 1024 * 1024} /sdcard/Download/${longName}_pkg_${idx}.apk`;
    }).join("\n");

    const { transport: baseTransport } = createMockTransport();
    const longPathTransport: AdbTransport = {
      ...baseTransport,
      shell: vi.fn(async (serial, command, options) => {
        const rawCmd = Array.isArray(command) ? command.join(" ") : command;
        const cmd = rawCmd.replaceAll("'", "");
        if (cmd.includes("-mindepth 1 -maxdepth 1 -type d") && cmd.includes("du -k -s")) {
          return { stdout: `${duLines}\n`, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("content query") && cmd.includes("_size:_data")) {
          return { stdout: `${mediaStoreRows}\n`, stderr: "", exitCode: 0, truncated: false };
        }
        if (cmd.includes("*.apk")) {
          return { stdout: `${apkLines}\n`, stderr: "", exitCode: 0, truncated: false };
        }
        return baseTransport.shell(serial, command, options);
      }),
    };

    const { client, close } = await connectTestClient({
      transport: longPathTransport,
      env: {},
    });

    try {
      const res = await client.callTool({
        name: "storage_manage",
        arguments: { action: "analyze", path: "/sdcard", limit: 20, minSizeMb: 10 },
      });
      expect(res.isError).not.toBe(true);
      const blocks = res.content as ReadonlyArray<{ type: string; text?: string }>;
      const rawText = blocks[0]?.text ?? "";
      expect(Buffer.byteLength(rawText, "utf8")).toBeLessThanOrEqual(8192);
      const parsed = JSON.parse(rawText) as {
        truncated?: boolean;
        omittedCounts?: { topDirectories: number; largestFiles: number; staleApks: number };
        storageSummary: unknown;
      };
      expect(parsed.truncated).toBe(true);
      expect(parsed.omittedCounts).toBeDefined();
      expect(
        (parsed.omittedCounts?.topDirectories ?? 0) +
          (parsed.omittedCounts?.largestFiles ?? 0) +
          (parsed.omittedCounts?.staleApks ?? 0),
      ).toBeGreaterThan(0);
      expect(parsed.storageSummary).toMatchObject({ appSizeMb: 100 });
    } finally {
      await close();
    }
  });

  it("prevents late in-flight ui_snapshot captures from repopulating snapshotCache after server close", async () => {
    const snapshotCache = new UiSnapshotCache();
    let releaseDump!: () => void;
    let dumpStartedResolve!: () => void;
    const dumpStarted = new Promise<void>((resolve) => {
      dumpStartedResolve = resolve;
    });
    const dumpGate = new Promise<void>((resolve) => {
      releaseDump = resolve;
    });

    const { transport: baseTransport } = createMockTransport();
    const gatedTransport: AdbTransport = {
      ...baseTransport,
      shell: vi.fn(async (serial, command, options) => {
        const cmd = Array.isArray(command) ? command.join(" ") : command;
        if (cmd.includes("uiautomator")) {
          dumpStartedResolve();
          await dumpGate;
        }
        return baseTransport.shell(serial, command, options);
      }),
    };

    const mcpServer = createPalmoMcpServer({
      transport: gatedTransport,
      snapshotCache,
      dataDir: createTempDir(),
      env: {},
    });
    const client = new Client({ name: "palmo-close-cache-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    const inFlightSnap = client.callTool({
      name: "ui_snapshot",
      arguments: {},
    });
    await dumpStarted;

    // Close server while ui_snapshot is still mid-dump; then release the dump to simulate late completion.
    const closePromise = mcpServer.close();
    expect(snapshotCache.isClosed).toBe(true);
    releaseDump();

    await Promise.allSettled([inFlightSnap, closePromise, client.close()]);
    expect(snapshotCache.size).toBe(0);
    expect(snapshotCache.get("EMU-001")).toBeUndefined();
  });

  it("supports PALMO_DEVICE precedence, enriched AMBIGUOUS_DEVICE, safe undo, and pinned-serial tool descriptions", async () => {
    const dataDir = createTempDir();
    const { transport } = createMockTransport({
      devices: [
        { serial: "EMU-001", state: "device", model: "Pixel_9" },
        { serial: "SAM-002", state: "device" },
      ],
    });

    const store = new HistoryStore({ dataDir });
    await store.save({
      id: "mcp_env_undo",
      createdAt: "2026-12-20T12:00:00.000Z",
      serial: "EMU-001",
      source: "debloat",
      entries: [
        { type: "package_disable", pkg: "com.example.user", previousState: "enabled" },
      ],
    });

    const { client, close } = await connectTestClient({
      transport,
      dataDir,
      env: { PALMO_DEVICE: "  SAM-002  " },
    });

    try {
      // Verify refined device descriptions on all target-device tools
      const listedTools = await client.listTools();
      for (const tool of listedTools.tools) {
        const props = tool.inputSchema.properties as
          | Record<string, { description?: string }>
          | undefined;
        const deviceDesc = props?.device?.description ?? "";
        if (tool.name === "device_list") {
          expect(deviceDesc.length).toBeGreaterThan(0);
        } else {
          expect(deviceDesc).toContain("device_list");
          expect(deviceDesc).toContain("PALMO_DEVICE");
          expect(deviceDesc).toContain("skip device_list");
        }
      }

      // device_list ignores PALMO_DEVICE and returns all connected devices
      const listRes = await client.callTool({ name: "device_list", arguments: {} });
      expect(listRes.isError).not.toBe(true);
      const listPayload = getSingleTextJson(listRes) as {
        count: number;
        devices: Array<{ serial: string }>;
      };
      expect(listPayload.count).toBe(2);
      expect(listPayload.devices.map((d) => d.serial)).toEqual(["EMU-001", "SAM-002"]);

      // Omitting device uses trimmed PALMO_DEVICE
      const infoEnvRes = await client.callTool({ name: "device_info", arguments: {} });
      expect(infoEnvRes.isError).not.toBe(true);
      expect(getSingleTextJson(infoEnvRes)).toMatchObject({ serial: "SAM-002" });

      // Explicit device overrides PALMO_DEVICE
      const infoExplicitRes = await client.callTool({
        name: "device_info",
        arguments: { device: "EMU-001" },
      });
      expect(infoExplicitRes.isError).not.toBe(true);
      expect(getSingleTextJson(infoExplicitRes)).toMatchObject({ serial: "EMU-001" });

      // undo fails closed with DEVICE_MISMATCH when PALMO_DEVICE points to another device
      const undoMismatchRes = await client.callTool({
        name: "undo",
        arguments: { historyId: "mcp_env_undo" },
      });
      expect(undoMismatchRes.isError).toBe(true);
      expect(getSingleTextJson(undoMismatchRes)).toMatchObject({
        error: { code: "DEVICE_MISMATCH", retryable: false },
      });

      // Explicit device on undo overrides mismatched PALMO_DEVICE and succeeds
      const undoExplicitRes = await client.callTool({
        name: "undo",
        arguments: { historyId: "mcp_env_undo", device: "EMU-001" },
      });
      expect(undoExplicitRes.isError).not.toBe(true);
      expect(getSingleTextJson(undoExplicitRes)).toMatchObject({
        id: "mcp_env_undo",
        serial: "EMU-001",
        revertedCount: 1,
      });
    } finally {
      await close();
    }

    // Blank PALMO_DEVICE falls back to enriched AMBIGUOUS_DEVICE
    const blankClient = await connectTestClient({
      transport,
      dataDir,
      env: { PALMO_DEVICE: "   " },
    });
    try {
      const ambRes = await blankClient.client.callTool({
        name: "device_diag",
        arguments: {},
      });
      expect(ambRes.isError).toBe(true);
      expect(getSingleTextJson(ambRes)).toMatchObject({
        error: {
          code: "AMBIGUOUS_DEVICE",
          retryable: false,
          message:
            "Multiple Android devices connected: EMU-001 (device, model=Pixel_9), SAM-002 (device). Specify one via device (MCP), --device <serial> (CLI), or PALMO_DEVICE.",
        },
      });
    } finally {
      await blankClient.close();
    }
  });
});

describe("Portable skills/palmo/SKILL.md", () => {
  it("has valid YAML frontmatter, covers 3-level rule/safety/wiring, and contains zero personal hardcodes", () => {
    const skillPath = new URL("../../skills/palmo/SKILL.md", import.meta.url);
    const content = readFileSync(skillPath, "utf8");
    const lines = content.replaceAll("\r\n", "\n").trimEnd().split("\n");

    expect(lines.length).toBeGreaterThanOrEqual(55);
    expect(lines.length).toBeLessThanOrEqual(95);

    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(content);
    expect(fmMatch).not.toBeNull();

    const frontmatter = parseYaml(fmMatch?.[1] ?? "") as Record<string, unknown>;
    expect(frontmatter.name).toBe("palmo");
    expect(typeof frontmatter.description).toBe("string");
    expect(String(frontmatter.description).trim().length).toBeGreaterThan(20);

    for (const toolName of EXPECTED_SPEC_TOOL_NAMES) {
      expect(content).toContain(toolName);
    }

    expect(content).toContain("dry-run");
    expect(content).toContain("POLICY_BLOCKED");
    expect(content).toContain("STALE_UI_STATE");
    expect(content).toContain('{ type: "tapText", text: "Search" }, { type: "waitSettle" }, { type: "typeInto", text: "bakery", submit: true }');
    expect(content).toContain("AMBIGUOUS_DEVICE");
    expect(content).toContain("PALMO_DEVICE");
    expect(content).toContain("adb kill-server");
    expect(content).toContain("mcpServers");
    expect(content).toContain("mcp_servers");
    expect(content).toContain('"transport": "stdio"');

    // No personal machine paths, serials, or paid kiosk lock-in
    expect(content).not.toMatch(/[A-Za-z]:\\Users\\/i);
    expect(content).not.toMatch(/[A-Za-z]:\\dev\\/i);
    expect(content).not.toMatch(/Fully Kiosk/i);
  });
});

describe("MCP Phase 3 turbo launch & semantic actions", () => {
  it("resolves fuzzy app query, launches, waits, returns compact snapshot in 1 turn, enforces ambiguity & strict guard", async () => {
    const pmOutput = [
      "package:/data/app/~~a==/br.com.brainweb.ifood-1/base.apk=br.com.brainweb.ifood",
      "package:/data/app/~~a==/br.com.brainweb.ifood.driver-1/base.apk=br.com.brainweb.ifood.driver",
      "package:/data/app/~~a==/com.foo.bank-1/base.apk=com.foo.bank",
      "package:/data/app/~~a==/com.bar.bank-1/base.apk=com.bar.bank",
      "package:/data/app/~~a==/com.nu.production-1/base.apk=com.nu.production",
    ].join("\n");

    let activePackage = "com.example.shop";
    const shellCmds: string[] = [];
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "EMU-P3", state: "device" }]),
      shell: vi.fn(withGuardDumps(async (text) => {
        shellCmds.push(text);
        if (text.includes("pm") && text.includes("list") && text.includes("packages")) {
          return { stdout: pmOutput, stderr: "", exitCode: 0, truncated: false };
        }
        if (text.includes("resolve-activity")) {
          if (text.includes("com.nu.production")) {
            return { stdout: "com.nu.production/.MainActivity\n", stderr: "", exitCode: 0, truncated: false };
          }
          return {
            stdout: "br.com.brainweb.ifood/.MainActivity\n",
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (text.includes("am") && text.includes("start")) {
          if (text.includes("com.nu.production")) {
            activePackage = "com.nu.production";
          } else {
            activePackage = "br.com.brainweb.ifood";
          }
          return { stdout: "Starting: Intent { cmp=... }\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (text.includes("dumpsys activity activities")) {
          return {
            stdout: activePackage === "com.nu.production"
              ? SENSITIVE_ACTIVITIES
              : [
                  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
                  `  mResumedActivity: ActivityRecord{abc u0 ${activePackage}/.MainActivity t12}`,
                ].join("\n"),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (text.includes("dumpsys window windows")) {
          return {
            stdout: activePackage === "com.nu.production"
              ? SECURE_WINDOWS
              : [
                  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
                  `  Window #1 Window{111 u0 ${activePackage}/${activePackage}.MainActivity}:`,
                  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
                  "    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fl=LAYOUT_IN_SCREEN}",
                  `  mCurrentFocus=Window{111 u0 ${activePackage}/${activePackage}.MainActivity}`,
                ].join("\n"),
            stderr: "",
            exitCode: 0,
            truncated: false,
          };
        }
        if (text.includes("'cat'")) {
          return { stdout: SAMPLE_UI_XML, stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      })),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
    };

    const server = createPalmoMcpServer({ transport, env: { PALMO_UI_DAEMON: "off" } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "phase3-test", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1-turn fuzzy launch + snapshot
      const launchRes = await client.callTool({
        name: "app_manage",
        arguments: {
          action: "launch",
          device: "EMU-P3",
          query: "Ifóod",
          thenSnapshot: true,
          settleTimeoutMs: 250,
        },
      });
      expect(launchRes.isError).toBeFalsy();
      const launchPayload = getSingleTextJson(launchRes) as {
        packageName: string;
        matchedQuery: string;
        launched: boolean;
        snapshot: { format: string; elements: readonly string[] };
      };
      expect(launchPayload).toMatchObject({
        packageName: "br.com.brainweb.ifood",
        matchedQuery: "Ifóod",
        launched: true,
        snapshot: { format: "compact" },
      });
      expect(launchPayload.snapshot.elements.length).toBeGreaterThan(0);

      // Ambiguous query fails closed (and reuses 5-min cache -> still only 1 pm list packages!)
      const ambRes = await client.callTool({
        name: "app_manage",
        arguments: { action: "launch", device: "EMU-P3", query: "bank" },
      });
      expect(ambRes.isError).toBe(true);
      expect(getSingleTextJson(ambRes)).toMatchObject({
        error: {
          code: "AMBIGUOUS_APP_QUERY",
          retryable: false,
        },
      });
      const pmListCalls = shellCmds.filter((c) => c.includes("pm") && c.includes("list"));
      expect(pmListCalls).toHaveLength(1);

      // Disallowed launch-only fields rejected on other actions
      const invalidList = await client.callTool({
        name: "app_manage",
        arguments: { action: "list", thenSnapshot: true },
      });
      expect(invalidList.isError).toBe(true);
      expect(getSingleTextJson(invalidList)).toMatchObject({
        error: { code: "INVALID_ARGUMENTS" },
      });

      // Strict privacy guard blocks sensitive app snapshot on launch(thenSnapshot: true)
      const sensitiveRes = await client.callTool({
        name: "app_manage",
        arguments: {
          action: "launch",
          device: "EMU-P3",
          packageName: "com.nu.production",
          thenSnapshot: true,
        },
      });
      expect(sensitiveRes.isError).toBe(true);
      expect(getSingleTextJson(sensitiveRes)).toMatchObject({
        error: { code: "POLICY_BLOCKED", retryable: false },
      });

      // ui_act accepts semantic tapText over MCP without expectedStateHash
      activePackage = "br.com.brainweb.ifood";
      const actRes = await client.callTool({
        name: "ui_act",
        arguments: {
          device: "EMU-P3",
          actions: [{ type: "tapText", text: "Continue" }],
        },
      });
      expect(actRes.isError).toBeFalsy();
      expect(getSingleTextJson(actRes)).toMatchObject({
        executedCount: 1,
        steps: [{ type: "tapText" }],
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("blocks guardMode='open' on app_manage launch(thenSnapshot: true) when PALMO_FORCE_STRICT=1", async () => {
    const transport: AdbTransport = {
      listDevices: vi.fn(async () => [{ serial: "EMU-FS", state: "device" }]),
      shell: vi.fn(async (_serial, cmd) => {
        const text = Array.isArray(cmd) ? cmd.join(" ") : cmd;
        if (text.includes("resolve-activity")) {
          return { stdout: "com.example.shop/.MainActivity\n", stderr: "", exitCode: 0, truncated: false };
        }
        if (text.includes("am") && text.includes("start")) {
          return { stdout: "Starting: Intent { cmp=... }\n", stderr: "", exitCode: 0, truncated: false };
        }
        return { stdout: "", stderr: "", exitCode: 0, truncated: false };
      }),
      getDeviceProps: vi.fn(async () => ({})),
      enqueue: vi.fn(async (_serial, task) => task()),
    };

    const server = createPalmoMcpServer({
      transport,
      env: { PALMO_FORCE_STRICT: "1", PALMO_UI_DAEMON: "off" },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "force-strict-p3", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: "app_manage",
        arguments: {
          action: "launch",
          device: "EMU-FS",
          packageName: "com.example.shop",
          thenSnapshot: true,
          guardMode: "open",
        },
      });
      expect(res.isError).toBe(true);
      expect(getSingleTextJson(res)).toMatchObject({
        error: { code: "POLICY_BLOCKED", retryable: false },
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("Phase 4 launch and snapshot deltas", () => {
  it("budgets 5 seconds for launch snapshots and preserves explicit zero", async () => {
    const { transport } = createMockTransport();
    const { client, close } = await connectTestClient({ transport, dataDir: createTempDir() });
    // Check the adapter's budget without running the settle timer.
    const capture = vi.spyOn(snapshots, "captureSettledUiSnapshot")
      .mockImplementation(snapshots.captureUiSnapshot);
    try {
      for (const options of [{}, { settleTimeoutMs: 0 }]) {
        const result = await client.callTool({
          name: "app_manage",
          arguments: { action: "launch", packageName: "com.example.user", thenSnapshot: true, ...options },
        });
        expect(getSingleTextJson(result)).toMatchObject({ launched: true, snapshot: expect.any(Object) });
      }
      expect(capture.mock.calls.map(call => call[2]?.settleTimeoutMs)).toEqual([5_000, 0]);
    } finally {
      capture.mockRestore();
      await close();
    }
  });

  it("warms both managers only for thenSnapshot, without waiting for scrcpy or requiring a daemon", async () => {
    const { transport, state } = createMockTransport();
    const dataDir = createTempDir();
    const uiDaemonManager = new UiDaemonManager({ dataDir });
    const scrcpyManager = new ScrcpySessionManager({ dataDir });
    const pending = Promise.withResolvers<boolean>();
    const daemon = vi.spyOn(uiDaemonManager, "warmUp").mockRejectedValue(new Error("offline"));
    const scrcpy = vi.spyOn(scrcpyManager, "warmUp").mockReturnValue(pending.promise);
    const daemonClose = vi.spyOn(uiDaemonManager, "closeAll");
    const scrcpyClose = vi.spyOn(scrcpyManager, "closeAll");
    const { client, close } = await connectTestClient({ transport, uiDaemonManager, scrcpyManager, dataDir });
    try {
      const launch = (thenSnapshot: boolean) => client.callTool({
        name: "app_manage",
        arguments: { action: "launch", packageName: "com.example.user", thenSnapshot, ...(thenSnapshot ? { settleTimeoutMs: 0 } : {}) },
      });
      const target = { serial: "EMU-001", device: "EMU-001", launched: true };
      expect(getSingleTextJson(await launch(false))).toMatchObject(target);
      expect(daemon).not.toHaveBeenCalled();
      expect(scrcpy).not.toHaveBeenCalled();
      state.shellCommands.length = 0;
      const beforeLaunch: boolean[] = [];
      scrcpy.mockImplementationOnce(() => {
        beforeLaunch.push(!state.shellCommands.some(cmd => cmd.startsWith("am start")));
        return pending.promise;
      });
      expect(getSingleTextJson(await launch(true))).toMatchObject({ ...target, snapshot: expect.any(Object) });
      expect(beforeLaunch).toEqual([true]);
      for (const spy of [daemon, scrcpy]) {
        expect(spy).toHaveBeenCalledExactlyOnceWith("EMU-001", { transport });
      }
      pending.resolve(false);
      scrcpy.mockRejectedValueOnce(new Error("scrcpy unavailable"));
      expect(getSingleTextJson(await launch(true))).toMatchObject(target);
    } finally {
      pending.resolve(false);
      await close();
    }
    expect(daemonClose).toHaveBeenCalledTimes(1);
    expect(scrcpyClose).toHaveBeenCalledTimes(1);
  });

  it("forwards the disabled daemon mode during launch", async () => {
    const { transport } = createMockTransport();
    const dataDir = createTempDir();
    const env = { PALMO_UI_DAEMON: "off" };
    const uiDaemonManager = new UiDaemonManager({ dataDir });
    const warm = vi.spyOn(uiDaemonManager, "warmUp");
    const session = vi.spyOn(uiDaemonManager, "getSession");
    const { client, close } = await connectTestClient({ transport, uiDaemonManager, dataDir, env });
    try {
      const res = await client.callTool({ name: "app_manage", arguments: {
        action: "launch", packageName: "com.example.user", thenSnapshot: true, settleTimeoutMs: 0,
      } });
      expect(res.isError).toBeFalsy();
      expect(warm).toHaveBeenCalledExactlyOnceWith("EMU-001", { transport, env });
      expect(session).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("uses compatible pre-action history, reports misses, and preserves full snapshots", async () => {
    const { transport, state } = createMockTransport();
    const { client, close } = await connectTestClient({ transport });
    try {
      const snapshot = async (args: Record<string, unknown>) =>
        getSingleTextJson(await client.callTool({ name: "ui_snapshot", arguments: args }));
      const act = async (args: Record<string, unknown>) => getSingleTextJson(await client.callTool({
        name: "ui_act", arguments: {
          actions: [{ type: "waitSettle", timeoutMs: 0 }], thenSnapshot: true, delta: true,
          driver: "adb", settleTimeoutMs: 0, ...args,
        },
      }));
      expect(await act({})).toMatchObject({
        steps: [{ type: "waitSettle" }], snapshot: { deltaFallback: "cache_miss" },
      });
      const { stateHash } = await snapshot({}) as { stateHash: string };
      const delta = { format: "delta", baseStateHash: stateHash };
      expect(await snapshot({ delta: true, sinceStateHash: stateHash })).toMatchObject(delta);
      expect(await snapshot({ delta: true, sinceStateHash: "unknown" })).toMatchObject({ deltaFallback: "hash_mismatch" });
      expect(await snapshot({ delta: true, sinceStateHash: stateHash, maxNodes: 5 })).toMatchObject({ deltaFallback: "cache_miss" });
      expect(await snapshot({ format: "full" })).toMatchObject({
        elements: expect.arrayContaining([expect.objectContaining({ ref: "e1" })]),
      });
      state.uiXml = SAMPLE_UI_XML_AFTER;
      expect(await act({})).toMatchObject({
        snapshot: { ...delta, stateHash: expect.not.stringMatching(stateHash), removed: expect.arrayContaining(["e2"]) },
      });
      state.uiXml = SAMPLE_UI_XML;
      expect(await act({ expectedStateHash: stateHash })).toMatchObject({ snapshot: delta });
    } finally {
      await close();
    }
  });
});

it("sanitizes serialized PalmoError messages and nested details", () => {
  const error = new PalmoError({ code: "STALE_UI_STATE", message: "original", retryable: true });
  const serialized = { ...error.toJSON(), message: "safe\nsecret", details: {
    reason: "target_shifted\nsecret", nested: [{ hint: "retry\nsecret" }, 1, ""],
  } };
  vi.spyOn(error, "toJSON").mockReturnValue(serialized);
  expect(toPalmoErrorEnvelope(error)).toEqual({
    code: error.code, retryable: true, message: "safe",
    details: { reason: "target_shifted", nested: [{ hint: "retry" }, 1, ""] },
  });
});
