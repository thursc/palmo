import { withGuardDumps } from "../helpers/guard-mock.js";
import { type ChildProcess, type ExecFileException } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { AdbScrcpyClient } from "@yume-chan/adb-scrcpy";

import {
  AndroidKeyEventAction,
  AndroidMotionEventAction,
  ScrcpyControlMessageWriter,
  ScrcpyOptions3_3_3,
  ScrcpyVideoCodecId,
  type ScrcpyMediaStreamPacket,
} from "@yume-chan/scrcpy";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TangoAdbTransport,
  type AdbServerClientLike,
  type AdbSessionLike,
  type AdbTransport,
} from "../../src/core/adb/transport.js";
import { resolveScrcpyServerCachePath } from "../../src/core/paths.js";
import { PalmoError } from "../../src/core/types.js";
import {
  captureScreenshot,
  encodePng,
  parsePngDimensions,
} from "../../src/core/ui/screenshot.js";
import {
  DEFAULT_SCRCPY_SERVER_VERSION,
  SCRCPY_SERVER_FILENAME,
  SCRCPY_SERVER_SHA256,
  SCRCPY_SERVER_URL,
  SCRCPY_SERVER_VERSION,
  ScrcpySessionManager,
  TangoScrcpySession,
  checkFfmpegAvailable,
  decodeVideoBufferToPngWithFfmpeg,
  detectScrcpyServerVersion,
  extractLastPngFromBuffer,
  resolveAndroidKeyCode,
  resolveFfmpegPath,
  resolveScrcpyServerPath,
  syncScrcpyServer,
  type ExecFileCallback,
  type ExecFileLike,
  type FastUiSession,
  type ScrcpyVideoStreamLike,
} from "../../src/core/ui/scrcpy.js";

const tempDirs: string[] = [];

function createTempDir(prefix = "palmo-scrcpy-test-"): string {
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

function makePng(width: number, height: number, red = 0x11): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = red;
    pixels[i * 4 + 1] = 0x55;
    pixels[i * 4 + 2] = 0xaa;
    pixels[i * 4 + 3] = 0xff;
  }
  return encodePng(width, height, 4, pixels);
}

function createFakeChildProcess(options?: {
  readonly onStdinEnd?: (input: Buffer) => void;
  readonly onKill?: (signal: NodeJS.Signals | number | undefined) => void;
  readonly exitOnSigterm?: boolean;
}): {
  readonly child: ChildProcess;
  readonly killSpy: ReturnType<typeof vi.fn>;
  readonly receivedChunks: Buffer[];
} {
  const emitter = new EventEmitter();
  const receivedChunks: Buffer[] = [];
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      receivedChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback();
    },
    final(callback) {
      options?.onStdinEnd?.(Buffer.concat(receivedChunks));
      callback();
    },
  });

  let killed = false;
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
    killed = true;
    options?.onKill?.(signal);
    if (signal === "SIGTERM" && options?.exitOnSigterm === true) {
      signalCode = "SIGTERM";
      emitter.emit("exit", null, "SIGTERM");
      emitter.emit("close", null, "SIGTERM");
    } else if (signal === "SIGKILL") {
      signalCode = "SIGKILL";
      emitter.emit("exit", null, "SIGKILL");
      emitter.emit("close", null, "SIGKILL");
    }
    return true;
  });

  const child = Object.assign(emitter, {
    stdin,
    stdout: null,
    stderr: null,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    get killed() {
      return killed;
    },
    kill: killSpy,
  }) as unknown as ChildProcess;

  return { child, killSpy, receivedChunks };
}

function createBinaryControlCapture(options?: {
  readonly onPacket?: (packet: Uint8Array) => void;
}): {
  readonly writer: ScrcpyControlMessageWriter;
  readonly packets: Uint8Array[];
} {
  const packets: Uint8Array[] = [];
  const writable = new WritableStream<{
    readonly value: Uint8Array;
    consume(): void;
  }>({
    write(chunk) {
      const copy = chunk.value.slice();
      packets.push(copy);
      chunk.consume();
      options?.onPacket?.(copy);
    },
  });

  const scrcpyOpts = new ScrcpyOptions3_3_3({
    control: true,
    video: false,
    audio: false,
    clipboardAutosync: false,
  });

  type WriterParam = ConstructorParameters<typeof ScrcpyControlMessageWriter>[0];
  const writer = new ScrcpyControlMessageWriter(
    writable.getWriter() as unknown as WriterParam,
    scrcpyOpts,
  );
  return { writer, packets };
}

const SAFE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{abc u0 com.example.app/.MainActivity t10}",
].join("\n");

const SAFE_WINDOWS = [
  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
  "  Window #0 Window{111 u0 com.example.app/com.example.app.MainActivity}:",
  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
  "    mAttrs={(0,0)(fillxfill) fl=0x81810100}",
  "  mCurrentFocus=Window{111 u0 com.example.app/com.example.app.MainActivity}",
].join("\n");

const SENSITIVE_ACTIVITIES = [
  "ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)",
  "  mResumedActivity: ActivityRecord{def u0 com.nu.production/.MainActivity t20}",
].join("\n");

const SECURE_WINDOWS = [
  "WINDOW MANAGER WINDOWS (dumpsys window windows)",
  "  Window #0 Window{222 u0 com.example.app/com.example.app.MainActivity}:",
  "    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true",
  "    mAttrs={(0,0)(fillxfill) fl=FLAG_SECURE}",
  "  mCurrentFocus=Window{222 u0 com.example.app/com.example.app.MainActivity}",
].join("\n");

function makeMockTransport(options?: {
  readonly activities?: () => string;
  readonly windows?: () => string;
  readonly shellBinaryPng?: Uint8Array;
}): {
  readonly transport: AdbTransport;
  readonly shellBinarySpy: ReturnType<typeof vi.fn>;
} {
  const shellBinarySpy = vi.fn(async () => ({
    stdout: options?.shellBinaryPng ?? makePng(20, 10, 0x99),
    stderr: "",
    exitCode: 0,
    truncated: false,
  }));

  const transport: AdbTransport = {
    listDevices: vi.fn(async () => [{ serial: "FAST-001", state: "device" as const }]),
    getDeviceProps: vi.fn(async () => ({})),
    shell: vi.fn(withGuardDumps(async (cmd) => {
      if (cmd.includes("dumpsys activity activities")) {
        return {
          stdout: options?.activities ? options.activities() : SAFE_ACTIVITIES,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      if (cmd.includes("dumpsys window windows")) {
        return {
          stdout: options?.windows ? options.windows() : SAFE_WINDOWS,
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    })),
    shellBinary: shellBinarySpy,
    enqueue: vi.fn(async (_serial, task) => task()),
  };

  return { transport, shellBinarySpy };
}

describe("scrcpy-server, ffmpeg, version, and Android keycode resolution", () => {
  it("resolves explicit serverPath, PALMO_SCRCPY_SERVER_PATH, and auto-detected cache with strict precedence", async () => {
    const dir = createTempDir();
    const emptyDataDir = createTempDir("palmo-empty-data-");
    const cachedDataDir = createTempDir("palmo-cached-data-");
    const validJar = path.join(dir, "scrcpy-server-v3.3.1");
    const explicitJar = path.join(dir, "scrcpy-server-v3.3.2");
    const emptyFile = path.join(dir, "empty-server");
    const subDir = path.join(dir, "nested-dir");
    writeFileSync(validJar, Buffer.from("fake-jar-bytes"));
    writeFileSync(explicitJar, Buffer.from("explicit-jar-bytes"));
    writeFileSync(emptyFile, Buffer.alloc(0));
    mkdirSync(subDir);

    const cachedBinPath = resolveScrcpyServerCachePath(cachedDataDir);
    mkdirSync(path.dirname(cachedBinPath), { recursive: true });
    writeFileSync(cachedBinPath, Buffer.from("cached-scrcpy-3.3.4-bytes"));

    // 1. Explicit PALMO_SCRCPY_SERVER_PATH validation (isolated from host PALMO_DATA_DIR)
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: emptyDataDir, PALMO_SCRCPY_SERVER_PATH: validJar },
      }),
    ).toBe(path.resolve(validJar));
    expect(
      await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: emptyDataDir } }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: emptyDataDir, PALMO_SCRCPY_SERVER_PATH: "   " },
      }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: {
          PALMO_DATA_DIR: emptyDataDir,
          PALMO_SCRCPY_SERVER_PATH: path.join(dir, "missing-server"),
        },
      }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: emptyDataDir, PALMO_SCRCPY_SERVER_PATH: emptyFile },
      }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: emptyDataDir, PALMO_SCRCPY_SERVER_PATH: subDir },
      }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: emptyDataDir, PALMO_SCRCPY_SERVER_PATH: `${validJar}\0bad` },
      }),
    ).toBeNull();

    // 2. Auto-detection when PALMO_SCRCPY_SERVER_PATH is absent (or blank whitespace)
    expect(
      await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: cachedDataDir } }),
    ).toBe(cachedBinPath);
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: cachedDataDir, PALMO_SCRCPY_SERVER_PATH: "   " },
      }),
    ).toBe(cachedBinPath);
    expect(await resolveScrcpyServerPath({ dataDir: cachedDataDir, env: {} })).toBe(
      cachedBinPath,
    );
    expect(detectScrcpyServerVersion(cachedBinPath)).toBe("3.3.4");

    // 3. Precedence: options.serverPath > env.PALMO_SCRCPY_SERVER_PATH > auto-detected cache
    expect(
      await resolveScrcpyServerPath({
        serverPath: explicitJar,
        env: { PALMO_DATA_DIR: cachedDataDir, PALMO_SCRCPY_SERVER_PATH: validJar },
      }),
    ).toBe(path.resolve(explicitJar));
    expect(
      await resolveScrcpyServerPath({
        env: { PALMO_DATA_DIR: cachedDataDir, PALMO_SCRCPY_SERVER_PATH: validJar },
      }),
    ).toBe(path.resolve(validJar));

    // Invalid explicit override does NOT silently fall back to cached binary
    expect(
      await resolveScrcpyServerPath({
        serverPath: path.join(dir, "missing-explicit"),
        env: { PALMO_DATA_DIR: cachedDataDir, PALMO_SCRCPY_SERVER_PATH: validJar },
      }),
    ).toBeNull();
    expect(
      await resolveScrcpyServerPath({
        env: {
          PALMO_DATA_DIR: cachedDataDir,
          PALMO_SCRCPY_SERVER_PATH: path.join(dir, "missing-env-override"),
        },
      }),
    ).toBeNull();

    // Auto-detection ignores empty cached files and directories
    const emptyCacheDataDir = createTempDir("palmo-empty-cache-file-");
    const emptyCacheFile = resolveScrcpyServerCachePath(emptyCacheDataDir);
    mkdirSync(path.dirname(emptyCacheFile), { recursive: true });
    writeFileSync(emptyCacheFile, Buffer.alloc(0));
    expect(
      await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: emptyCacheDataDir } }),
    ).toBeNull();

    const dirCacheDataDir = createTempDir("palmo-dir-cache-");
    mkdirSync(resolveScrcpyServerCachePath(dirCacheDataDir), { recursive: true });
    expect(
      await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: dirCacheDataDir } }),
    ).toBeNull();
  });

  it("detects scrcpy v3.x version from filename and resolves ffmpeg path safely", () => {
    expect(DEFAULT_SCRCPY_SERVER_VERSION).toBe("3.3.4");
    expect(detectScrcpyServerVersion("/opt/scrcpy/scrcpy-server-v3.1")).toBe("3.1");
    expect(detectScrcpyServerVersion("C:\\tools\\scrcpy-server-v3.3.2.jar")).toBe("3.3.2");
    expect(detectScrcpyServerVersion("/opt/scrcpy/scrcpy-server")).toBe("3.3.4");

    expect(resolveFfmpegPath({ env: {} })).toBe("ffmpeg");
    expect(resolveFfmpegPath({ env: { PALMO_FFMPEG_PATH: "  /usr/bin/ffmpeg  " } })).toBe(
      "/usr/bin/ffmpeg",
    );
    expect(() =>
      resolveFfmpegPath({ env: { PALMO_FFMPEG_PATH: "/usr/bin/ffmpeg\0" } }),
    ).toThrowError(PalmoError);
  });

  it("maps standard Android keycode names and numbers for binary key injection", () => {
    expect(resolveAndroidKeyCode("KEYCODE_BACK")).toBe(4);
    expect(resolveAndroidKeyCode("BACK")).toBe(4);
    expect(resolveAndroidKeyCode("KEYCODE_HOME")).toBe(3);
    expect(resolveAndroidKeyCode("ENTER")).toBe(66);
    expect(resolveAndroidKeyCode("66")).toBe(66);
    expect(resolveAndroidKeyCode("0")).toBe(0);
    expect(resolveAndroidKeyCode("999")).toBe(999);
    expect(resolveAndroidKeyCode("KEYCODE_APP_SWITCH")).toBe(187);
    expect(resolveAndroidKeyCode("KEYCODE_A")).toBe(29);
    expect(resolveAndroidKeyCode("1000")).toBeNull();
    expect(resolveAndroidKeyCode("UNKNOWN_CUSTOM_KEY")).toBeNull();
  });
});

describe("TangoScrcpySession binary control serialization (tap, swipe, type, key)", () => {
  it("serializes tap, interpolated swipe, type, and key via real @yume-chan/scrcpy v3 writer", async () => {
    const { writer, packets } = createBinaryControlCapture();
    const sleepCalls: number[] = [];
    let sizeListener: ((size: { width: number; height: number }) => void) | undefined;
    let resolveExited: (() => void) | undefined;
    const exited = new Promise<void>((res) => {
      resolveExited = res;
    });
    const closeClient = vi.fn(async () => {
      resolveExited?.();
    });

    const videoStream: ScrcpyVideoStreamLike = {
      metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
      width: 1080,
      height: 2400,
      stream: new ReadableStream<ScrcpyMediaStreamPacket>({ start() {} }),
      sizeChanged: (listener) => {
        sizeListener = listener;
      },
    };

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: writer,
      exited,
      videoStream,
      screenSize: { width: 1080, height: 2400 },
      closeClient,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(session.isOpen).toBe(true);

    // 1. Tap -> Down + Up binary packets
    await session.tap(250, 640);
    expect(packets).toHaveLength(2);
    const downView = new DataView(packets[0]!.buffer, packets[0]!.byteOffset, packets[0]!.byteLength);
    const upView = new DataView(packets[1]!.buffer, packets[1]!.byteOffset, packets[1]!.byteLength);
    expect(downView.getUint8(0)).toBe(2); // InjectTouch type
    expect(downView.getUint8(1)).toBe(AndroidMotionEventAction.Down);
    expect(downView.getBigUint64(2, false)).toBe(BigInt.asUintN(64, -2n)); // Finger pointer
    expect(downView.getUint32(10, false)).toBe(250);
    expect(downView.getUint32(14, false)).toBe(640);
    expect(downView.getUint16(18, false)).toBe(1080);
    expect(downView.getUint16(20, false)).toBe(2400);
    expect(downView.getUint16(22, false)).toBe(0xffff); // pressure = 1
    expect(upView.getUint8(1)).toBe(AndroidMotionEventAction.Up);
    expect(upView.getUint16(22, false)).toBe(0); // pressure = 0

    // 2. Dynamic sizeChanged updates subsequent touch dimensions (rotation)
    packets.length = 0;
    sizeListener?.({ width: 2400, height: 1080 });

    // 3. Interpolated swipe -> Down + N*Move + Up
    await session.swipe(100, 800, 500, 200, 160);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(2);
    expect(packets.length).toBe(sleepCalls.length + 2);
    const firstSwipe = new DataView(packets[0]!.buffer, packets[0]!.byteOffset, packets[0]!.byteLength);
    const midSwipe = new DataView(
      packets[Math.floor(packets.length / 2)]!.buffer,
      packets[Math.floor(packets.length / 2)]!.byteOffset,
      packets[Math.floor(packets.length / 2)]!.byteLength,
    );
    const lastMove = new DataView(
      packets[packets.length - 2]!.buffer,
      packets[packets.length - 2]!.byteOffset,
      packets[packets.length - 2]!.byteLength,
    );
    const upSwipe = new DataView(
      packets[packets.length - 1]!.buffer,
      packets[packets.length - 1]!.byteOffset,
      packets[packets.length - 1]!.byteLength,
    );
    expect(firstSwipe.getUint8(1)).toBe(AndroidMotionEventAction.Down);
    expect(firstSwipe.getUint32(10, false)).toBe(100);
    expect(firstSwipe.getUint32(14, false)).toBe(800);
    expect(firstSwipe.getUint16(18, false)).toBe(2400);
    expect(firstSwipe.getUint16(20, false)).toBe(1080);
    expect(midSwipe.getUint8(1)).toBe(AndroidMotionEventAction.Move);
    expect(midSwipe.getUint32(10, false)).toBeGreaterThan(100);
    expect(midSwipe.getUint32(10, false)).toBeLessThan(500);
    expect(lastMove.getUint8(1)).toBe(AndroidMotionEventAction.Move);
    expect(lastMove.getUint32(10, false)).toBe(500);
    expect(lastMove.getUint32(14, false)).toBe(200);
    expect(upSwipe.getUint8(1)).toBe(AndroidMotionEventAction.Up);
    expect(upSwipe.getUint32(10, false)).toBe(500);
    expect(upSwipe.getUint32(14, false)).toBe(200);

    // 4. Binary injectText
    packets.length = 0;
    await session.type("Palmo fast!");
    expect(packets).toHaveLength(1);
    const textPacket = packets[0]!;
    const textView = new DataView(textPacket.buffer, textPacket.byteOffset, textPacket.byteLength);
    expect(textView.getUint8(0)).toBe(1); // InjectText
    const textLen = textView.getUint32(1, false);
    expect(Buffer.from(textPacket.subarray(5, 5 + textLen)).toString("utf8")).toBe("Palmo fast!");

    // 5. Binary injectKeyCode (named and numeric)
    packets.length = 0;
    await session.key("KEYCODE_BACK");
    await session.key("66");
    expect(packets).toHaveLength(4);
    const backDown = new DataView(packets[0]!.buffer, packets[0]!.byteOffset, packets[0]!.byteLength);
    const backUp = new DataView(packets[1]!.buffer, packets[1]!.byteOffset, packets[1]!.byteLength);
    const enterDown = new DataView(packets[2]!.buffer, packets[2]!.byteOffset, packets[2]!.byteLength);
    expect(backDown.getUint8(0)).toBe(0); // InjectKeyCode
    expect(backDown.getUint8(1)).toBe(AndroidKeyEventAction.Down);
    expect(backDown.getUint32(2, false)).toBe(4);
    expect(backUp.getUint8(1)).toBe(AndroidKeyEventAction.Up);
    expect(backUp.getUint32(2, false)).toBe(4);
    expect(enterDown.getUint32(2, false)).toBe(66);

    // 6. Unknown keycode rejected
    await expect(session.key("NONEXISTENT_KEY_XYZ")).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: false,
    });

    await session.close();
    expect(session.isOpen).toBe(false);
    expect(closeClient).toHaveBeenCalledTimes(1);

    await expect(session.tap(10, 20)).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: true,
    });
  });

  it("redacts typed text from controller errors and times out hung control writes without deadlocking", async () => {
    const secret = "SUPER_SECRET_PIN_999";
    const closeClient1 = vi.fn(async () => undefined);
    const throwingController = {
      injectText: vi.fn(async (text: string) => {
        throw new Error(`Controller failed while writing "${text}"`);
      }),
    } as unknown as ScrcpyControlMessageWriter;

    const session1 = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: throwingController,
      exited: new Promise<void>(() => {}),
      screenSize: { width: 1080, height: 2400 },
      closeClient: closeClient1,
    });

    try {
      await session1.type(secret);
      expect.unreachable("Expected session1.type to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(PalmoError);
      const palmoErr = error as PalmoError;
      expect(palmoErr.code).toBe("SCRCPY_SESSION_ERROR");
      expect(palmoErr.message).not.toContain(secret);
      expect(palmoErr.message).toContain("redacted");
    }
    expect(session1.isOpen).toBe(false);
    expect(closeClient1).toHaveBeenCalledTimes(1);

    // Hung injectTouch times out within defaultControlTimeoutMs and closes session
    const closeClient2 = vi.fn(async () => undefined);
    const hungTouchController = {
      injectTouch: vi.fn(() => new Promise<void>(() => {})),
    } as unknown as ScrcpyControlMessageWriter;

    const session2 = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: hungTouchController,
      exited: new Promise<void>(() => {}),
      screenSize: { width: 1080, height: 2400 },
      closeClient: closeClient2,
      defaultControlTimeoutMs: 30,
    });

    await expect(session2.tap(50, 60)).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: true,
    });
    expect(session2.isOpen).toBe(false);
    expect(closeClient2).toHaveBeenCalledTimes(1);

    // Hung resetVideo() during requireFresh capture also times out cleanly without deadlocking
    const closeClient3 = vi.fn(async () => undefined);
    const hungResetController = {
      resetVideo: vi.fn(() => new Promise<void>(() => {})),
    } as unknown as ScrcpyControlMessageWriter;

    let videoCtrl: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
    const videoStream: ScrcpyVideoStreamLike = {
      metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
      width: 1080,
      height: 2400,
      stream: new ReadableStream<ScrcpyMediaStreamPacket>({
        start(c) {
          videoCtrl = c;
        },
      }),
    };

    const session3 = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: hungResetController,
      exited: new Promise<void>(() => {}),
      videoStream,
      screenSize: { width: 1080, height: 2400 },
      closeClient: closeClient3,
      defaultControlTimeoutMs: 30,
      retainIdleFrames: false,
    });

    // Emit an earlier idle frame so #keyframeSeq > 0 forces resetVideo() on next fresh capture
    videoCtrl!.enqueue({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
    videoCtrl!.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65]) });
    await new Promise((res) => setTimeout(res, 10));

    await expect(
      session3.captureFramePng!({ requireFresh: true, timeoutMs: 200 }),
    ).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: true,
    });
    expect(hungResetController.resetVideo).toHaveBeenCalledTimes(1);
    expect(session3.isOpen).toBe(false);
    expect(closeClient3).toHaveBeenCalledTimes(1);
  });
});

describe("ffmpeg frame decoding, PNG extraction, timeout & cleanup", () => {
  it("extracts the latest complete PNG from multi-frame image2pipe stdout", () => {
    const firstPng = makePng(8, 8, 0x10);
    const latestPng = makePng(16, 12, 0xee);
    const combined = Buffer.concat([Buffer.from(firstPng), Buffer.from(latestPng)]);

    const extracted = extractLastPngFromBuffer(new Uint8Array(combined));
    expect(extracted).not.toBeNull();
    expect(parsePngDimensions(extracted!)).toEqual({ width: 16, height: 12 });
    expect(Buffer.from(extracted!).equals(Buffer.from(latestPng))).toBe(true);

    expect(extractLastPngFromBuffer(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it("pipes scrcpy SPS/PPS + GOP bytes to ffmpeg via execFile (shell=false) and captures latest PNG", async () => {
    const { writer } = createBinaryControlCapture();
    const spsPps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]);
    const idrFrame = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
    const pFrame = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22]);
    const firstPng = makePng(24, 12, 0x10);
    const secondPng = makePng(32, 16, 0xfe);

    let videoController: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
    const packetStream = new ReadableStream<ScrcpyMediaStreamPacket>({
      start(controller) {
        videoController = controller;
      },
    });

    let pipedBytes = Buffer.alloc(0);
    const execFileSpy = vi.fn<ExecFileLike>((file, args, options, callback: ExecFileCallback) => {
      expect(file).toBe("/custom/ffmpeg");
      expect(options.shell).toBe(false);
      expect(options.windowsHide).toBe(true);
      expect(args).toContain("h264");
      expect(args).toContain("image2pipe");

      const { child } = createFakeChildProcess({
        onStdinEnd: (buf) => {
          pipedBytes = buf;
          callback(null, Buffer.concat([Buffer.from(firstPng), Buffer.from(secondPng)]), Buffer.alloc(0));
        },
      });
      return child;
    });

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: writer,
      exited: new Promise<void>(() => {}),
      videoStream: {
        metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
        width: 1080,
        height: 2400,
        stream: packetStream,
      },
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      ffmpegPath: "/custom/ffmpeg",
      execFileImpl: execFileSpy,
    });

    // Enqueue config + keyframe + delta after starting captureFramePng to test async frame waiter
    const capturePromise = session.captureFramePng!({ timeoutMs: 2_000 });
    videoController!.enqueue({ type: "configuration", data: spsPps });
    videoController!.enqueue({ type: "data", keyframe: true, data: idrFrame });
    videoController!.enqueue({ type: "data", keyframe: false, data: pFrame });

    const png = await capturePromise;
    expect(parsePngDimensions(png)).toEqual({ width: 32, height: 16 });
    expect(pipedBytes.subarray(0, spsPps.byteLength).equals(Buffer.from(spsPps))).toBe(true);
    expect(pipedBytes.includes(Buffer.from(idrFrame))).toBe(true);

    await session.close();
  });

  it("maps ffmpeg ENOENT to FFMPEG_UNAVAILABLE, escalates SIGTERM->SIGKILL when ffmpeg ignores SIGTERM, and skips SIGKILL when SIGTERM succeeds", async () => {
    const enoentExec: ExecFileLike = (_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess();
      const err = Object.assign(new Error("spawn ffmpeg ENOENT"), {
        code: "ENOENT",
      }) as ExecFileException;
      queueMicrotask(() => cb(err, Buffer.alloc(0), Buffer.alloc(0)));
      return child;
    };

    await expect(
      decodeVideoBufferToPngWithFfmpeg(new Uint8Array([0, 0, 0, 1, 0x65]), {
        ffmpegPath: "missing-ffmpeg",
        execFileImpl: enoentExec,
      }),
    ).rejects.toMatchObject({
      code: "FFMPEG_UNAVAILABLE",
      retryable: false,
    });

    expect(await checkFfmpegAvailable("missing-ffmpeg", 500, enoentExec)).toBe(false);

    // 1. Child ignores SIGTERM -> MUST still escalate to SIGKILL after grace period even after timeout rejects
    const stubbornSignals: Array<NodeJS.Signals | number | undefined> = [];
    const stubbornExec: ExecFileLike = (_file, _args, options) => {
      expect(options.shell).toBe(false);
      const { child } = createFakeChildProcess({
        exitOnSigterm: false,
        onKill: (sig) => {
          stubbornSignals.push(sig);
        },
      });
      return child;
    };

    await expect(
      decodeVideoBufferToPngWithFfmpeg(new Uint8Array([0, 0, 0, 1, 0x65]), {
        timeoutMs: 20,
        forceKillGraceMs: 25,
        execFileImpl: stubbornExec,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: true,
    });
    expect(stubbornSignals).toEqual(["SIGTERM"]);

    await new Promise((res) => setTimeout(res, 50));
    expect(stubbornSignals).toEqual(["SIGTERM", "SIGKILL"]);

    // 2. Child exits cleanly on SIGTERM -> does NOT send SIGKILL
    const politeSignals: Array<NodeJS.Signals | number | undefined> = [];
    const politeExec: ExecFileLike = (_file, _args, options) => {
      expect(options.shell).toBe(false);
      const { child } = createFakeChildProcess({
        exitOnSigterm: true,
        onKill: (sig) => {
          politeSignals.push(sig);
        },
      });
      return child;
    };

    await expect(
      decodeVideoBufferToPngWithFfmpeg(new Uint8Array([0, 0, 0, 1, 0x65]), {
        timeoutMs: 20,
        forceKillGraceMs: 25,
        execFileImpl: politeExec,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: true,
    });

    await new Promise((res) => setTimeout(res, 50));
    expect(politeSignals).toEqual(["SIGTERM"]);
  });

  it("discards idle pre-authorization frames in requireFresh mode and runs beforeDecode strictly BEFORE ffmpeg", async () => {
    const { writer, packets: controlPackets } = createBinaryControlCapture();
    const sps = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]);
    const oldSensitiveIdr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0xde, 0xad]);
    const stalePFrame = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x41, 0xba, 0xad]);
    const freshSafeIdr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0xca, 0xfe]);
    const freshPng = makePng(40, 20, 0x22);

    let videoCtrl: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
    const packetStream = new ReadableStream<ScrcpyMediaStreamPacket>({
      start(c) {
        videoCtrl = c;
      },
    });

    const pipedInputs: Buffer[] = [];
    const execFileSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: (buf) => {
          pipedInputs.push(buf);
          cb(null, Buffer.from(freshPng), Buffer.alloc(0));
        },
      });
      return child;
    });

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: writer,
      exited: new Promise<void>(() => {}),
      videoStream: {
        metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
        width: 1080,
        height: 2400,
        stream: packetStream,
      },
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      execFileImpl: execFileSpy,
      retainIdleFrames: false,
    });

    // Emit pre-authorization sensitive frame while idle -> must be discarded!
    videoCtrl!.enqueue({ type: "configuration", data: sps });
    videoCtrl!.enqueue({ type: "data", keyframe: true, data: oldSensitiveIdr });
    await new Promise((res) => setTimeout(res, 10));

    // 1. Capture with requireFresh=true: must ignore any stale keyframe arriving WHILE resetVideo()
    // is still pending, ignore stale P-frame, and only decode freshSafeIdr arriving AFTER resetVideo() resolves
    const inFlightStaleIdr = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0xbe, 0xef]);
    let resolveResetWrite: (() => void) | undefined;
    const slowResetController = {
      resetVideo: vi.fn(
        () =>
          new Promise<void>((res) => {
            resolveResetWrite = res;
          }),
      ),
    } as unknown as ScrcpyControlMessageWriter;

    let slowVideoCtrl: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
    const slowSession = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: slowResetController,
      exited: new Promise<void>(() => {}),
      videoStream: {
        metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
        width: 1080,
        height: 2400,
        stream: new ReadableStream<ScrcpyMediaStreamPacket>({
          start(c) {
            slowVideoCtrl = c;
          },
        }),
      },
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      execFileImpl: execFileSpy,
      retainIdleFrames: false,
    });

    slowVideoCtrl!.enqueue({ type: "configuration", data: sps });
    slowVideoCtrl!.enqueue({ type: "data", keyframe: true, data: oldSensitiveIdr });
    await new Promise((res) => setTimeout(res, 10));

    const capturePendingReset = slowSession.captureFramePng!({
      requireFresh: true,
      timeoutMs: 2_000,
    });
    await new Promise((res) => setTimeout(res, 10));
    expect(slowResetController.resetVideo).toHaveBeenCalledTimes(1);

    // Stale keyframe arrives BEFORE resetVideo() resolves -> MUST be discarded!
    slowVideoCtrl!.enqueue({ type: "data", keyframe: true, data: inFlightStaleIdr });
    await new Promise((res) => setTimeout(res, 10));
    expect(execFileSpy).not.toHaveBeenCalled();

    // Now resetVideo() finishes -> only a keyframe arriving AFTER it is accepted!
    resolveResetWrite?.();
    await new Promise((res) => setTimeout(res, 10));
    slowVideoCtrl!.enqueue({ type: "data", keyframe: false, data: stalePFrame });
    slowVideoCtrl!.enqueue({ type: "data", keyframe: true, data: freshSafeIdr });

    const png1 = await capturePendingReset;
    expect(parsePngDimensions(png1)).toEqual({ width: 40, height: 20 });
    expect(execFileSpy).toHaveBeenCalledTimes(1);
    expect(pipedInputs[0]!.includes(Buffer.from(oldSensitiveIdr))).toBe(false);
    expect(pipedInputs[0]!.includes(Buffer.from(inFlightStaleIdr))).toBe(false);
    expect(pipedInputs[0]!.includes(Buffer.from(stalePFrame))).toBe(false);
    expect(pipedInputs[0]!.includes(Buffer.from(freshSafeIdr))).toBe(true);
    await slowSession.close();

    // 2. When beforeDecode throws POLICY_BLOCKED, ffmpeg MUST NOT be spawned at all!
    execFileSpy.mockClear();
    const captureBlocked = session.captureFramePng!({
      requireFresh: true,
      timeoutMs: 2_000,
      beforeDecode: async () => {
        throw new PalmoError({
          code: "POLICY_BLOCKED",
          message: "FLAG_SECURE opened mid-capture",
          retryable: false,
        });
      },
    });
    await new Promise((res) => setTimeout(res, 10));
    expect(controlPackets.length).toBeGreaterThanOrEqual(1);
    videoCtrl!.enqueue({ type: "data", keyframe: true, data: freshSafeIdr });

    await expect(captureBlocked).rejects.toMatchObject({
      code: "POLICY_BLOCKED",
      retryable: false,
    });
    expect(execFileSpy).not.toHaveBeenCalled();

    await session.close();
  });
});

describe("ScrcpySessionManager warmUp", () => {
  it.each(["shell", "legacy", "mock"])("reads wm size with an occupied queue and reuses control without ffmpeg (%s)", async (protocol) => {
    const serverPath = path.join(createTempDir(), "scrcpy-server-v3.3.4");
    writeFileSync(serverPath, "mock");
    const pending = new Promise<void>(() => {});
    const result = { stdout: "Physical size: 1080x1920", stderr: "", exitCode: 0, truncated: false };
    const spawnWaitText = vi.fn(async () => protocol === "legacy" ? result.stdout : result);
    const adb = {
      sync: vi.fn(), createSocket: vi.fn(), reverse: {}, disconnected: pending,
      subprocess: {
        shellProtocol: protocol === "shell" ? { isSupported: true, spawnWaitText }
          : { isSupported: false, spawnWaitText: async () => { throw new Error("unsupported"); } },
        noneProtocol: protocol === "legacy" ? { spawnWaitText } : {},
      },
      close: vi.fn(async () => undefined),
    } as unknown as AdbSessionLike;
    const transport = new TangoAdbTransport({
      client: { createAdb: async () => adb, getDevices: async () => [] },
    });
    if (protocol === "mock") vi.spyOn(transport, "shell").mockResolvedValue(result);
    const push = vi.spyOn(AdbScrcpyClient, "pushServer").mockResolvedValue(undefined);
    const start = vi.spyOn(AdbScrcpyClient, "start").mockResolvedValue({
      controller: {}, output: new ReadableStream<string>(), exited: pending,
      close: async () => undefined,
    } as unknown as AdbScrcpyClient);
    const checkFfmpeg = vi.fn(async () => false);
    const manager = new ScrcpySessionManager({ serverPath, checkFfmpeg });
    try {
      const warming = manager.warmUp("FAST-001", { transport });
      await transport.enqueue("FAST-001", async () => {
        expect(await warming).toBe(true);
        expect(await manager.getSession(transport, "FAST-001")).toBe(manager.getActiveSession("FAST-001"));
      });
      if (protocol === "mock") {
        expect(transport.shell).toHaveBeenCalledWith(
          "FAST-001", ["wm", "size"], expect.objectContaining({ allowConcurrent: true }),
        );
      } else {
        expect(spawnWaitText).toHaveBeenCalledWith("wm size");
      }
      expect(start).toHaveBeenCalledTimes(1);
      expect(checkFfmpeg).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      push.mockRestore();
      await manager.closeAll();
      await transport.close();
    }
  });

  it("handles wm size fallback with benign stderr (exitCode 0/null) and rejects real errors", async () => {
    const serverPath = path.join(createTempDir(), "scrcpy-server-v3.3.4");
    writeFileSync(serverPath, "mock");
    const pending = new Promise<void>(() => {});
    const injectTouch = vi.fn(async () => undefined);
    const push = vi.spyOn(AdbScrcpyClient, "pushServer").mockResolvedValue(undefined);
    const start = vi.spyOn(AdbScrcpyClient, "start").mockResolvedValue({
      controller: { injectTouch },
      output: new ReadableStream<string>(),
      exited: pending,
      close: async () => undefined,
    } as unknown as AdbScrcpyClient);

    const runConnect = async (opts: {
      readonly protocol: "shell" | "legacy" | "mock";
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
    }) => {
      const spawnWaitText = vi.fn(async () =>
        opts.protocol === "legacy"
          ? opts.stdout
          : { stdout: opts.stdout, stderr: opts.stderr, exitCode: opts.exitCode },
      );
      const adb = {
        sync: vi.fn(),
        createSocket: vi.fn(),
        reverse: {},
        disconnected: pending,
        subprocess: {
          shellProtocol:
            opts.protocol === "shell"
              ? { isSupported: true, spawnWaitText }
              : {
                  isSupported: false,
                  spawnWaitText: async () => {
                    throw new Error("unsupported");
                  },
                },
          noneProtocol: opts.protocol === "legacy" ? { spawnWaitText } : {},
        },
        close: vi.fn(async () => undefined),
      } as unknown as AdbSessionLike;
      const transport = new TangoAdbTransport({
        client: { createAdb: async () => adb, getDevices: async () => [] },
      });
      const shellSpy = vi.spyOn(transport, "shell").mockImplementation(async (_serial, cmd) => {
        if (cmd[0] === "wm") {
          return { stdout: opts.stdout, stderr: opts.stderr, exitCode: opts.exitCode, truncated: false };
        }
        // Omit cur= so #refreshControlDisplay rotates the parsed wm size directly.
        return {
          stdout: "Display: mDisplayId=0\n  mCurrentRotation=ROTATION_0",
          stderr: "",
          exitCode: 0,
          truncated: false,
        };
      });
      try {
        const session = await TangoScrcpySession.connect({
          transport,
          serial: "FAST-001",
          serverPath,
          video: false,
          sleep: async () => undefined,
        });
        try {
          await session.tap(100, 120);
        } finally {
          await session.close();
        }
      } finally {
        shellSpy.mockRestore();
        await transport.close();
      }
    };

    try {
      // 1. Benign stderr with exitCode 0 prefers Override size over Physical size
      await runConnect({
        protocol: "shell",
        stdout: "Physical size: 1080x1920\nOverride size: 720x1280",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: 0,
      });
      expect(injectTouch).toHaveBeenLastCalledWith(
        expect.objectContaining({ videoWidth: 720, videoHeight: 1280 }),
      );

      // 2. Benign stderr with exitCode null (shell protocol) succeeds
      await runConnect({
        protocol: "shell",
        stdout: "Physical size: 1080x1920",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: null,
      });
      expect(injectTouch).toHaveBeenLastCalledWith(
        expect.objectContaining({ videoWidth: 1080, videoHeight: 1920 }),
      );

      // 3. Benign stderr with exitCode null (transport.shell fallback) succeeds
      await runConnect({
        protocol: "mock",
        stdout: "Physical size: 1080x2400",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: null,
      });
      expect(injectTouch).toHaveBeenLastCalledWith(
        expect.objectContaining({ videoWidth: 1080, videoHeight: 2400 }),
      );

      // 4. Real failure: non-zero exitCode rejects even if stdout contains valid dimensions
      await expect(
        runConnect({
          protocol: "shell",
          stdout: "Physical size: 1080x1920",
          stderr: "Error: wm service unavailable",
          exitCode: 1,
        }),
      ).rejects.toMatchObject({
        code: "SCRCPY_SESSION_ERROR",
        message: expect.stringContaining("exit code 1"),
      });

      // 5. Real failure: exitCode null with error stderr and empty stdout fails parsing
      await expect(
        runConnect({
          protocol: "shell",
          stdout: "",
          stderr: "Error: wm service unavailable",
          exitCode: null,
        }),
      ).rejects.toMatchObject({
        code: "SCRCPY_SESSION_ERROR",
        message: expect.stringContaining('Unable to parse display dimensions from "wm size"'),
      });

      // 6. Real failure: legacy noneProtocol returning error output fails parsing
      await expect(
        runConnect({
          protocol: "legacy",
          stdout: "Error: wm service unavailable",
          stderr: "",
          exitCode: null,
        }),
      ).rejects.toMatchObject({
        code: "SCRCPY_SESSION_ERROR",
        message: expect.stringContaining('Unable to parse display dimensions from "wm size"'),
      });
    } finally {
      start.mockRestore();
      push.mockRestore();
    }
  });

  it("skips missing servers, retries connection failures and closes a late session", async () => {
    const { transport } = makeMockTransport();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<FastUiSession>();
    const sessionFactory = vi.fn(async () => {
      started.resolve();
      return late.promise;
    }).mockRejectedValueOnce(new Error("offline"));
    const missing = new ScrcpySessionManager({
      serverPath: path.join(createTempDir(), "missing"), sessionFactory,
    });
    expect(await missing.warmUp("FAST-001", { transport })).toBe(false);
    expect(sessionFactory).not.toHaveBeenCalled();
    const manager = new ScrcpySessionManager({ sessionFactory });
    expect(await manager.warmUp("FAST-001", { transport })).toBe(false);
    const warming = manager.warmUp("FAST-001", { transport });
    await started.promise;
    const closing = manager.closeAll();
    const close = vi.fn(async () => undefined);
    late.resolve({ serial: "FAST-001", isOpen: true, close, tap: vi.fn(), swipe: vi.fn(), key: vi.fn(), type: vi.fn() });
    await closing;
    expect(await warming).toBe(false);
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.hasActiveSession("FAST-001")).toBe(false);
    expect(await manager.warmUp("FAST-001", { transport })).toBe(false);
    expect(sessionFactory).toHaveBeenCalledTimes(2);
  });
});

describe("ScrcpySessionManager lifecycle (reuse, reconnect, video upgrade, closeAll)", () => {
  it("reuses sessions per serial, reconnects after disconnect, upgrades to video, and closes cleanly", async () => {
    const { transport } = makeMockTransport();
    const created: Array<{
      readonly video: boolean;
      open: boolean;
      readonly closeSpy: ReturnType<typeof vi.fn>;
      readonly session: FastUiSession;
    }> = [];

    const factory = vi.fn(async (opts: { readonly serial: string; readonly video: boolean }) => {
      const closeSpy = vi.fn(async () => {
        entry.open = false;
      });
      const entry: {
        readonly video: boolean;
        open: boolean;
        readonly closeSpy: ReturnType<typeof vi.fn>;
        readonly session: FastUiSession;
      } = {
        video: opts.video,
        open: true,
        closeSpy,
        session: {
          serial: opts.serial,
          get isOpen() {
            return entry.open;
          },
          tap: vi.fn(async () => undefined),
          swipe: vi.fn(async () => undefined),
          type: vi.fn(async () => undefined),
          key: vi.fn(async () => undefined),
          ...(opts.video
            ? { captureFramePng: vi.fn(async () => makePng(32, 16, 0x44)) }
            : {}),
          close: closeSpy,
        },
      };
      created.push(entry);
      return entry.session;
    });

    const manager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-reuse-"),
      env: {},
      sessionFactory: factory,
    });

    // 1. Reused across repeated getSession calls
    const s1 = await manager.getSession(transport, "FAST-001");
    const s2 = await manager.getSession(transport, "FAST-001");
    expect(s1).toBe(s2);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(created[0]?.video).toBe(false);

    // 2. Reconnects automatically when session drops (isOpen -> false)
    created[0]!.open = false;
    const s3 = await manager.getSession(transport, "FAST-001");
    expect(s3).not.toBe(s1);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(created[0]!.closeSpy).toHaveBeenCalledTimes(1);

    // 3. Upgrades control-only session when requireVideo=true
    const sVideo = await manager.getSession(transport, "FAST-001", { requireVideo: true });
    expect(sVideo).not.toBe(s3);
    expect(typeof sVideo.captureFramePng).toBe("function");
    expect(created[1]!.closeSpy).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(3);

    // 4. Subsequent control-only call reuses the video-enabled session without re-pushing!
    const sReusedVideo = await manager.getSession(transport, "FAST-001");
    expect(sReusedVideo).toBe(sVideo);
    expect(factory).toHaveBeenCalledTimes(3);

    // 5. closeAll closes active sessions and prevents new sessions
    await manager.closeAll();
    expect(created[2]!.closeSpy).toHaveBeenCalledTimes(1);
    expect(manager.isClosed).toBe(true);
    await expect(manager.getSession(transport, "FAST-001")).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      retryable: false,
    });
  });

  it("serializes concurrent session upgrades so slow close() never spawns duplicate sessions", async () => {
    const { transport } = makeMockTransport();
    let releaseClose: (() => void) | undefined;
    const slowClosePromise = new Promise<void>((res) => {
      releaseClose = res;
    });

    let factoryCalls = 0;
    const factory = vi.fn(async (opts: { readonly serial: string; readonly video: boolean }) => {
      factoryCalls += 1;
      const callIdx = factoryCalls;
      return {
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        ...(opts.video ? { captureFramePng: async () => makePng(16, 16) } : {}),
        close: async () => {
          if (callIdx === 1) {
            await slowClosePromise;
          }
        },
      } satisfies FastUiSession;
    });

    const manager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-upgrade-"),
      env: {},
      sessionFactory: factory,
    });
    // Start with control-only session
    await manager.getSession(transport, "FAST-001");
    expect(factory).toHaveBeenCalledTimes(1);

    // Fire two concurrent requireVideo=true calls while close() is pending
    const p1 = manager.getSession(transport, "FAST-001", { requireVideo: true });
    const p2 = manager.getSession(transport, "FAST-001", { requireVideo: true });
    await new Promise((res) => setTimeout(res, 10));
    releaseClose?.();

    const [v1, v2] = await Promise.all([p1, p2]);
    expect(v1).toBe(v2);
    expect(factory).toHaveBeenCalledTimes(2); // 1 initial control + 1 single video upgrade

    await manager.closeAll();
  });

  it("throws SCRCPY_UNAVAILABLE when unconfigured and FFMPEG_UNAVAILABLE when ffmpeg is missing", async () => {
    const { transport } = makeMockTransport();
    const emptyDataDir = createTempDir("palmo-unconfigured-");
    const unconfigured = new ScrcpySessionManager({ dataDir: emptyDataDir, env: {} });
    expect(await unconfigured.isAvailable()).toBe(false);
    expect(await unconfigured.isAvailable(transport)).toBe(false);
    await expect(unconfigured.getSession(transport, "FAST-001")).rejects.toMatchObject({
      code: "SCRCPY_UNAVAILABLE",
      retryable: false,
    });

    const dir = createTempDir();
    const fakeServer = path.join(dir, "scrcpy-server-v3.3.3");
    writeFileSync(fakeServer, Buffer.from("jar"));

    const noFfmpegManager = new ScrcpySessionManager({
      serverPath: fakeServer,
      checkFfmpeg: async () => false,
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        close: async () => undefined,
      }),
    });

    expect(await noFfmpegManager.isAvailable(transport)).toBe(true);
    expect(await noFfmpegManager.isVideoAvailable(transport)).toBe(false);
    await expect(
      noFfmpegManager.getSession(transport, "FAST-001", { requireVideo: true }),
    ).rejects.toMatchObject({
      code: "FFMPEG_UNAVAILABLE",
      retryable: false,
    });
  });

  it("refreshes control-only touch dimensions across warm rotations on display 0", async () => {
    const injectTouch = vi.fn(async () => undefined);
    const { transport } = makeMockTransport();
    let display = "";
    let nowMs = 1_000;
    vi.mocked(transport.shell).mockImplementation(async () => ({
      stdout: "Display: mDisplayId=1 cur=800x600\nDisplay: mDisplayId=0\n  " + display,
      stderr: display.includes("cur=1920x1200") ? "Warning: optional diagnostics unavailable" : "",
      exitCode: 0, truncated: false,
    }));
    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001", transport, screenSize: { width: 1200, height: 1920 },
      controller: { injectTouch } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}), closeClient: async () => undefined,
      sleep: async () => undefined,
      now: () => nowMs,
      controlDisplayCacheTtlMs: 5_000,
    });
    for (const rotation of [1, 2, 3, 0]) {
      display = `mCurrentRotation=ROTATION_${rotation * 90}`;
      const landscape = rotation % 2 === 1;
      const x = landscape ? 1600 : 900;
      await session.tap(x, 900);
      expect(injectTouch).toHaveBeenLastCalledWith(expect.objectContaining({
        pointerX: x, pointerY: 900, videoWidth: landscape ? 1920 : 1200,
        videoHeight: landscape ? 1200 : 1920,
      }));
      nowMs += 5_000; // expire TTL so next rotation re-queries display 0
    }
    display = "init=1920x1200 cur=1920x1200 mCurrentRotation=ROTATION_0";
    await session.swipe(200, 100, 1600, 900, 10);
    expect(injectTouch).toHaveBeenLastCalledWith(expect.objectContaining({
      pointerX: 1600, pointerY: 900, videoWidth: 1920, videoHeight: 1200,
    }));
    expect(transport.shell).toHaveBeenCalledTimes(5);
    display = "init=1200x1920";
    session.invalidateDisplayCache();
    injectTouch.mockClear();
    await expect(session.tap(100, 200)).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
    expect(injectTouch).not.toHaveBeenCalled();
    await session.close();
  });

  it("caches control-only display dimensions across 10 tap/swipe gestures (<=1 dumpsys) and invalidates cleanly (R1)", async () => {
    const injectTouch = vi.fn(async () => undefined);
    const { transport } = makeMockTransport();
    let nowMs = 10_000;
    let shouldFail = false;
    vi.mocked(transport.shell).mockImplementation(async () => {
      if (shouldFail) {
        return { stdout: "", stderr: "dumpsys failed", exitCode: 1, truncated: false };
      }
      return {
        stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0",
        stderr: "",
        exitCode: 0,
        truncated: false,
      };
    });

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: () => nowMs,
      controlDisplayCacheTtlMs: 5_000,
    });

    // 10 consecutive tap/swipe actions inside TTL execute at most 1 dumpsys window displays!
    for (let i = 0; i < 10; i += 1) {
      if (i % 2 === 0) {
        await session.tap(100 + i, 200 + i);
      } else {
        await session.swipe(100, 200, 500, 600, 10);
      }
    }
    expect(transport.shell).toHaveBeenCalledTimes(1);

    // Negative clock skew invalidates cache and refreshes
    nowMs -= 1;
    await session.tap(50, 50);
    expect(transport.shell).toHaveBeenCalledTimes(2);

    // Explicit invalidateDisplayCache() forces next refresh
    session.invalidateDisplayCache();
    await session.tap(60, 60);
    expect(transport.shell).toHaveBeenCalledTimes(3);

    // Failed dumpsys clears cache so subsequent retry queries again
    nowMs += 5_001;
    shouldFail = true;
    await expect(session.tap(70, 70)).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
    expect(transport.shell).toHaveBeenCalledTimes(4);
    shouldFail = false;
    await session.tap(70, 70);
    expect(transport.shell).toHaveBeenCalledTimes(5);

    await session.close();
  });

  it("refreshes immediately on out-of-bounds tap/swipe after fast rotation without advancing the clock (B-1)", async () => {
    const injectTouch = vi.fn(async () => undefined);
    const { transport } = makeMockTransport();
    const fixedNow = () => 50_000;
    let display = "init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0";
    vi.mocked(transport.shell).mockImplementation(async () => ({
      stdout: `Display: mDisplayId=0\n  ${display}`,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: fixedNow,
      controlDisplayCacheTtlMs: 5_000,
    });

    // Warm cache in portrait 1080x2400
    await session.tap(500, 500);
    expect(transport.shell).toHaveBeenCalledTimes(1);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 500,
        pointerY: 500,
        videoWidth: 1080,
        videoHeight: 2400,
      }),
    );

    // Rotate to landscape 2400x1080 inside the 5s TTL (clock stays frozen at 50_000!)
    display = "init=1080x2400 cur=2400x1080 mCurrentRotation=ROTATION_90";
    await session.tap(2100, 500);
    expect(transport.shell).toHaveBeenCalledTimes(2);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 2100,
        pointerY: 500,
        videoWidth: 2400,
        videoHeight: 1080,
      }),
    );

    // Rotate back to portrait 1080x2400; out-of-bounds swipe endpoint (y2=2100 > 1080) refreshes immediately
    display = "init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0";
    await session.swipe(500, 500, 500, 2100, 10);
    expect(transport.shell).toHaveBeenCalledTimes(3);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 500,
        pointerY: 2100,
        videoWidth: 1080,
        videoHeight: 2400,
      }),
    );

    await session.close();
  });

  it("invalidates the 5s control display cache immediately on divergent displayHint even inside min(W,H) x min(W,H)", async () => {
    const injectTouch = vi.fn(async () => undefined);
    const { transport } = makeMockTransport();
    const fixedNow = () => 60_000;
    let display = "init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0";
    vi.mocked(transport.shell).mockImplementation(async () => ({
      stdout: `Display: mDisplayId=0\n  ${display}`,
      stderr: "",
      exitCode: 0,
      truncated: false,
    }));

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: fixedNow,
      controlDisplayCacheTtlMs: 5_000,
    });

    // Warm cache in portrait 1080x2400 ROTATION_0
    await session.tap(400, 400);
    expect(transport.shell).toHaveBeenCalledTimes(1);

    // Matching hints reuse the 5s cache (still only 1 dumpsys)
    await session.tap(400, 400, { width: 1080, height: 2400, rotation: 0 });
    await session.swipe(200, 200, 600, 600, 10, { width: 1080, height: 2400 });
    await session.tap(300, 300, {});
    expect(transport.shell).toHaveBeenCalledTimes(1);

    // Rotate to landscape 2400x1080 ROTATION_90; tap inside 1080x1080 intersection with divergent rotation hint
    display = "init=1080x2400 cur=2400x1080 mCurrentRotation=ROTATION_90";
    await session.tap(300, 400, { rotation: 1 });
    expect(transport.shell).toHaveBeenCalledTimes(2);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 300,
        pointerY: 400,
        videoWidth: 2400,
        videoHeight: 1080,
      }),
    );

    // Degree notation matching ROTATION_90 still hits the 5s cache
    await session.tap(300, 400, { rotation: 90, width: 2400, height: 1080 });
    expect(transport.shell).toHaveBeenCalledTimes(2);

    // Same-dimension 180-degree flip (ROTATION_90 -> ROTATION_270) inside intersection invalidates cache immediately
    display = "init=1080x2400 cur=2400x1080 mCurrentRotation=ROTATION_270";
    await session.swipe(200, 200, 500, 500, 10, { rotation: 270 });
    expect(transport.shell).toHaveBeenCalledTimes(3);

    // Divergent width/height hint inside 1080x1080 intersection invalidates cache immediately
    display = "init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0";
    await session.tap(400, 400, { width: 1080, height: 2400 });
    expect(transport.shell).toHaveBeenCalledTimes(4);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 400,
        pointerY: 400,
        videoWidth: 1080,
        videoHeight: 2400,
      }),
    );

    // When cached display has cur= without rotation metadata, a rotation hint refreshes fail-safely
    display = "init=1080x2400 cur=1080x2400";
    session.invalidateDisplayCache();
    await session.tap(200, 200);
    expect(transport.shell).toHaveBeenCalledTimes(5);
    await session.tap(200, 200, { rotation: 0 });
    expect(transport.shell).toHaveBeenCalledTimes(6);

    await session.close();
  });

  it("re-evaluates displayHint after an in-flight refresh and caps follow-up refreshes to one (B2)", async () => {
    // (a) Concurrent Tap B with landscape hint re-refreshes after Tap A resolves portrait,
    // and Tap C without hint reuses the updated landscape cache.
    const injectTouchA = vi.fn(async () => undefined);
    const { transport: transportA } = makeMockTransport();
    const firstStartedA = Promise.withResolvers<void>();
    const firstRefreshA = Promise.withResolvers<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      truncated: boolean;
    }>();
    let callsA = 0;
    vi.mocked(transportA.shell).mockImplementation(async () => {
      callsA += 1;
      if (callsA === 1) {
        firstStartedA.resolve();
        return firstRefreshA.promise;
      }
      return {
        stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=2400x1080 mCurrentRotation=ROTATION_90",
        stderr: "",
        exitCode: 0,
        truncated: false,
      };
    });

    const sessionA = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport: transportA,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch: injectTouchA } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: () => 65_000,
      controlDisplayCacheTtlMs: 5_000,
    });

    const tapA = sessionA.tap(400, 400);
    await firstStartedA.promise;
    const tapB = sessionA.tap(300, 400, { width: 2400, height: 1080, rotation: 1 });
    await Promise.resolve();
    firstRefreshA.resolve({
      stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0",
      stderr: "",
      exitCode: 0,
      truncated: false,
    });
    await Promise.all([tapA, tapB]);

    expect(transportA.shell).toHaveBeenCalledTimes(2);
    expect(injectTouchA).toHaveBeenCalledWith(
      expect.objectContaining({
        pointerX: 400,
        pointerY: 400,
        videoWidth: 1080,
        videoHeight: 2400,
      }),
    );
    expect(injectTouchA).toHaveBeenCalledWith(
      expect.objectContaining({
        pointerX: 300,
        pointerY: 400,
        videoWidth: 2400,
        videoHeight: 1080,
      }),
    );

    // Tap C without hint reuses the refreshed 2400x1080 cache
    await sessionA.tap(500, 500);
    expect(transportA.shell).toHaveBeenCalledTimes(2);
    expect(injectTouchA).toHaveBeenLastCalledWith(
      expect.objectContaining({
        pointerX: 500,
        pointerY: 500,
        videoWidth: 2400,
        videoHeight: 1080,
      }),
    );
    await sessionA.close();

    // (b) Anti-loop: if the follow-up dumpsys also returns portrait, stop after 2 total refreshes.
    const injectTouchB = vi.fn(async () => undefined);
    const { transport: transportB } = makeMockTransport();
    const firstStartedB = Promise.withResolvers<void>();
    const firstRefreshB = Promise.withResolvers<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      truncated: boolean;
    }>();
    let callsB = 0;
    const portraitRes = {
      stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0",
      stderr: "",
      exitCode: 0,
      truncated: false,
    };
    vi.mocked(transportB.shell).mockImplementation(async () => {
      callsB += 1;
      if (callsB === 1) {
        firstStartedB.resolve();
        return firstRefreshB.promise;
      }
      return portraitRes;
    });

    const sessionB = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport: transportB,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch: injectTouchB } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: () => 66_000,
      controlDisplayCacheTtlMs: 5_000,
    });

    const loopTapA = sessionB.tap(400, 400);
    await firstStartedB.promise;
    const loopTapB = sessionB.tap(300, 400, { width: 2400, height: 1080, rotation: 1 });
    await Promise.resolve();
    firstRefreshB.resolve(portraitRes);
    await Promise.all([loopTapA, loopTapB]);

    expect(transportB.shell).toHaveBeenCalledTimes(2);
    expect(injectTouchB).toHaveBeenCalledWith(
      expect.objectContaining({
        pointerX: 300,
        pointerY: 400,
        videoWidth: 1080,
        videoHeight: 2400,
      }),
    );
    await sessionB.close();
  });

  it("handles exitCode: null with benign stderr vs real failures in control display refresh and ffmpeg decode", async () => {
    const injectTouch = vi.fn(async () => undefined);
    const { transport } = makeMockTransport();
    const fixedNow = () => 70_000;
    const responses: Array<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      truncated: boolean;
    }> = [
      {
        stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1920x1200 mCurrentRotation=ROTATION_90",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: null,
        truncated: false,
      },
      {
        stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: null,
        truncated: true,
      },
      {
        stdout: "",
        stderr: "Error: window service unavailable",
        exitCode: null,
        truncated: false,
      },
      {
        stdout: "Display: mDisplayId=0\n  init=1080x2400 cur=1080x2400 mCurrentRotation=ROTATION_0",
        stderr: "Warning: optional diagnostics unavailable",
        exitCode: 1,
        truncated: false,
      },
    ];
    let idx = 0;
    vi.mocked(transport.shell).mockImplementation(async () => responses[idx++]!);

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      transport,
      screenSize: { width: 1080, height: 2400 },
      controller: { injectTouch } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      closeClient: async () => undefined,
      sleep: async () => undefined,
      now: fixedNow,
      controlDisplayCacheTtlMs: 5_000,
    });

    // exitCode: null with benign stderr and valid display stdout succeeds
    await session.tap(200, 300);
    expect(injectTouch).toHaveBeenCalledTimes(2);
    expect(injectTouch).toHaveBeenLastCalledWith(
      expect.objectContaining({ videoWidth: 1920, videoHeight: 1200 }),
    );

    // Real failures (truncated with exitCode: null, error stderr with empty stdout, non-zero exitCode with benign stderr) reject without touching
    for (let attempt = 0; attempt < 3; attempt += 1) {
      session.invalidateDisplayCache();
      injectTouch.mockClear();
      await expect(session.tap(200, 300)).rejects.toMatchObject({ code: "SCRCPY_SESSION_ERROR" });
      expect(injectTouch).not.toHaveBeenCalled();
    }
    await session.close();

    // ffmpeg decode: benign stderr with null error succeeds; killed/null-code error surfaces stderr line
    const validPng = makePng(8, 8, 0x42);
    const benignFfmpeg: ExecFileLike = (_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: () =>
          cb(null, Buffer.from(validPng), Buffer.from("Warning: benign decoder notice\n")),
      });
      return child;
    };
    const decoded = await decodeVideoBufferToPngWithFfmpeg(new Uint8Array([0, 0, 0, 1, 0x65]), {
      execFileImpl: benignFfmpeg,
    });
    expect(Buffer.from(decoded)).toEqual(Buffer.from(validPng));

    const killedFfmpeg: ExecFileLike = (_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: () => {
          const err = Object.assign(new Error("ffmpeg killed"), {
            code: null,
          }) as unknown as ExecFileException;
          cb(err, Buffer.alloc(0), Buffer.from("Invalid data found when processing input\nsecond line"));
        },
      });
      return child;
    };
    await expect(
      decodeVideoBufferToPngWithFfmpeg(new Uint8Array([0, 0, 0, 1, 0x65]), {
        execFileImpl: killedFfmpeg,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      message: expect.stringContaining("Invalid data found when processing input"),
    });
  });

  it("opens dedicated ADB sessions via TangoAdbTransport.openAdbSession without touching shell cache", async () => {
    const closeSessionSpy = vi.fn(async () => undefined);
    const fakeSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => {}),
      subprocess: {
        shellProtocol: undefined,
        noneProtocol: {
          spawn: vi.fn(),
        },
      },
      close: closeSessionSpy,
    };

    const client: AdbServerClientLike = {
      getDevices: vi.fn(async () => []),
      createAdb: vi.fn(async () => fakeSession),
    };

    const transport = new TangoAdbTransport({ client });
    const opened = await transport.openAdbSession("FAST-001", { timeoutMs: 2_000 });
    expect(opened).toBe(fakeSession);
    expect(client.createAdb).toHaveBeenCalledWith({ serial: "FAST-001" });

    // Closing TangoAdbTransport does not forcibly close dedicated scrcpy sessions; caller owns it.
    await transport.close();
    expect(closeSessionSpy).not.toHaveBeenCalled();

    // Missing openAdbSession rejects cleanly in TangoScrcpySession.connect
    const { transport: noOpenTransport } = makeMockTransport();
    await expect(
      TangoScrcpySession.connect({
        transport: noOpenTransport,
        serial: "FAST-001",
        serverPath: "/tmp/scrcpy-server",
        video: false,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_UNAVAILABLE",
      retryable: false,
    });
  });
});

describe("captureScreenshot with scrcpy driver, fallback, reconnect, and strict TOCTOU", () => {
  it("uses persistent scrcpy video frame in open mode, resizes proportionally, and retries once on reused session drop", async () => {
    const scrcpyPng = makePng(2000, 1000, 0x33);
    const { transport, shellBinarySpy } = makeMockTransport();
    let captureAttempts = 0;

    const factory = vi.fn(async (opts: { readonly serial: string }) => {
      let open = true;
      return {
        serial: opts.serial,
        get isOpen() {
          return open;
        },
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        captureFramePng: vi.fn(async () => {
          captureAttempts += 1;
          // Succeed on 1st call, fail once on 2nd call (reused), succeed on 3rd call (reconnected)
          if (captureAttempts === 2) {
            open = false;
            throw new PalmoError({
              code: "SCRCPY_SESSION_ERROR",
              message: "stream dropped",
              retryable: true,
            });
          }
          return scrcpyPng;
        }),
        close: async () => {
          open = false;
        },
      } satisfies FastUiSession;
    });

    const manager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-shot-"),
      env: {},
      sessionFactory: factory,
    });

    const first = await captureScreenshot(transport, undefined, {
      driver: "auto",
      scrcpyManager: manager,
      guardOptions: { mode: "open" },
      maxDimension: 1000,
    });
    expect(first.driver).toBe("scrcpy");
    expect(first.width).toBe(1000);
    expect(first.height).toBe(500);
    expect(first.resized).toBe(true);
    expect(shellBinarySpy).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(manager.hasActiveVideoSession("FAST-001")).toBe(true);

    // Second call triggers reused-session error -> auto-evict + single clean reconnect
    const second = await captureScreenshot(transport, undefined, {
      driver: "scrcpy",
      scrcpyManager: manager,
      guardOptions: { mode: "open" },
      maxDimension: 1000,
    });
    expect(second.driver).toBe("scrcpy");
    expect(factory).toHaveBeenCalledTimes(2);
    expect(captureAttempts).toBe(3);

    await manager.closeAll();
  });

  it("falls back cleanly to ADB in auto mode when ffmpeg/scrcpy is unavailable, but fails explicitly in scrcpy mode", async () => {
    const adbPng = makePng(64, 32, 0xcc);
    const { transport, shellBinarySpy } = makeMockTransport({ shellBinaryPng: adbPng });
    const emptyDataDir = createTempDir("palmo-shot-unconfigured-");
    const unconfigured = new ScrcpySessionManager({ dataDir: emptyDataDir, env: {} });

    const autoFallback = await captureScreenshot(transport, undefined, {
      driver: "auto",
      scrcpyManager: unconfigured,
    });
    expect(autoFallback.driver).toBe("adb");
    expect(shellBinarySpy).toHaveBeenCalledTimes(1);

    await expect(
      captureScreenshot(transport, undefined, {
        driver: "scrcpy",
        scrcpyManager: unconfigured,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_UNAVAILABLE",
      retryable: false,
    });

    const noFfmpeg = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-noffmpeg-"),
      env: {},
      checkFfmpeg: async () => false,
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        close: async () => undefined,
      }),
    });

    const autoNoFfmpeg = await captureScreenshot(transport, undefined, {
      driver: "auto",
      scrcpyManager: noFfmpeg,
    });
    expect(autoNoFfmpeg.driver).toBe("adb");
    expect(shellBinarySpy).toHaveBeenCalledTimes(2);

    await expect(
      captureScreenshot(transport, undefined, {
        driver: "scrcpy",
        scrcpyManager: noFfmpeg,
      }),
    ).rejects.toMatchObject({
      code: "FFMPEG_UNAVAILABLE",
      retryable: false,
    });
  });

  it("enforces strict pre-flight, post-flight BEFORE ffmpeg decode, fresh frame requirement, and closes video session after strict capture", async () => {
    const dir = createTempDir();
    const blockedOut = path.join(dir, "blocked-scrcpy.png");
    const allowedOut = path.join(dir, "allowed-scrcpy.png");
    const validPng = makePng(40, 20, 0x66);

    // 1. Pre-flight sensitive app blocks BEFORE factory is ever invoked
    const preFlightFactory = vi.fn(async (opts: { readonly serial: string }) => ({
      serial: opts.serial,
      isOpen: true,
      tap: async () => undefined,
      swipe: async () => undefined,
      type: async () => undefined,
      key: async () => undefined,
      captureFramePng: async () => validPng,
      close: async () => undefined,
    }));
    const preFlightManager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-preflight-"),
      env: {},
      sessionFactory: preFlightFactory,
    });
    const { transport: sensitiveTransport } = makeMockTransport({
      activities: () => SENSITIVE_ACTIVITIES,
    });

    await expect(
      captureScreenshot(sensitiveTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: preFlightManager,
        outputPath: blockedOut,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(preFlightFactory).not.toHaveBeenCalled();
    expect(existsSync(blockedOut)).toBe(false);

    // 2. Post-flight TOCTOU FLAG_SECURE runs BEFORE ffmpeg decode (0 ffmpeg calls!) and closes video session
    let windowCalls = 0;
    const { transport: toctouTransport } = makeMockTransport({
      windows: () => {
        windowCalls += 1;
        return windowCalls === 1 ? SAFE_WINDOWS : SECURE_WINDOWS;
      },
    });

    const ffmpegSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: () => cb(null, Buffer.from(validPng), Buffer.alloc(0)),
      });
      return child;
    });
    const videoCloseSpy = vi.fn(async () => undefined);

    const toctouManager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-toctou-"),
      env: {},
      sessionFactory: async (opts) => {
        let videoCtrl: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
        const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
          start(c) {
            videoCtrl = c;
            c.enqueue({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
            c.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65]) });
          },
        });
        const { writer } = createBinaryControlCapture({
          onPacket: () => {
            // Simulate scrcpy-server v3 responding asynchronously to resetVideo() with a fresh IDR keyframe
            setTimeout(() => {
              videoCtrl?.enqueue({
                type: "data",
                keyframe: true,
                data: new Uint8Array([0, 0, 0, 1, 0x65, 0x01]),
              });
            }, 1);
          },
        });
        return TangoScrcpySession.fromClient({
          serial: opts.serial,
          controller: writer,
          exited: new Promise<void>(() => {}),
          videoStream: {
            metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
            width: 1080,
            height: 2400,
            stream,
          },
          screenSize: { width: 1080, height: 2400 },
          closeClient: videoCloseSpy,
          execFileImpl: ffmpegSpy,
          retainIdleFrames: opts.retainIdleFrames,
        });
      },
    });

    await expect(
      captureScreenshot(toctouTransport, undefined, {
        driver: "scrcpy",
        scrcpyManager: toctouManager,
        outputPath: blockedOut,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(ffmpegSpy).not.toHaveBeenCalled();
    expect(existsSync(blockedOut)).toBe(false);
    expect(videoCloseSpy).toHaveBeenCalledTimes(1);
    expect(toctouManager.hasActiveVideoSession("FAST-001")).toBe(false);

    // 3. Successful strict capture discards any prior persistent open-mode video session,
    // opens an exclusive post-authorization video session, runs ffmpeg once, writes file,
    // AND closes the video session in finally (no continuous capture left running).
    const { transport: safeTransport } = makeMockTransport();
    const openShot = await captureScreenshot(safeTransport, undefined, {
      driver: "scrcpy",
      scrcpyManager: toctouManager,
      guardOptions: { mode: "open" },
    });
    expect(openShot.driver).toBe("scrcpy");
    expect(toctouManager.hasActiveVideoSession("FAST-001")).toBe(true);
    expect(videoCloseSpy).toHaveBeenCalledTimes(1); // only from step 2

    const okShot = await captureScreenshot(safeTransport, undefined, {
      driver: "scrcpy",
      scrcpyManager: toctouManager,
      outputPath: allowedOut,
    });
    expect(okShot.driver).toBe("scrcpy");
    expect(ffmpegSpy).toHaveBeenCalledTimes(2); // 1 open + 1 strict
    expect(existsSync(allowedOut)).toBe(true);
    // Closed BOTH the prior open-mode session (forceNewSession) AND the exclusive strict session in finally!
    expect(videoCloseSpy).toHaveBeenCalledTimes(3);
    expect(toctouManager.hasActiveVideoSession("FAST-001")).toBe(false);

    // 4. Auto-fallback TOCTOU: if beforeDecode passes in strict mode, then ffmpeg throws FFMPEG_UNAVAILABLE,
    // fallback ADB screencap MUST re-run post-flight assertUiAllowed and block if FLAG_SECURE opened during screencap!
    const fallbackBlockedOut = path.join(dir, "fallback-blocked.png");
    let fallbackWindowCalls = 0;
    const { transport: fallbackToctouTransport, shellBinarySpy: fallbackAdbSpy } =
      makeMockTransport({
        windows: () => {
          fallbackWindowCalls += 1;
          // 1 = pre-flight (safe), 2 = scrcpy beforeDecode (safe), 3 = post-flight after ADB screencap (FLAG_SECURE!)
          return fallbackWindowCalls <= 2 ? SAFE_WINDOWS : SECURE_WINDOWS;
        },
        shellBinaryPng: validPng,
      });

    const enoentExec: ExecFileLike = (_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess();
      const err = Object.assign(new Error("spawn ffmpeg ENOENT"), {
        code: "ENOENT",
      }) as ExecFileException;
      queueMicrotask(() => cb(err, Buffer.alloc(0), Buffer.alloc(0)));
      return child;
    };

    const fallbackManager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-fallback-"),
      env: {},
      sessionFactory: async (opts) => {
        let videoCtrl: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | undefined;
        const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
          start(c) {
            videoCtrl = c;
            c.enqueue({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
            c.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65]) });
          },
        });
        const { writer } = createBinaryControlCapture({
          onPacket: () => {
            setTimeout(() => {
              videoCtrl?.enqueue({
                type: "data",
                keyframe: true,
                data: new Uint8Array([0, 0, 0, 1, 0x65, 0x02]),
              });
            }, 1);
          },
        });
        return TangoScrcpySession.fromClient({
          serial: opts.serial,
          controller: writer,
          exited: new Promise<void>(() => {}),
          videoStream: {
            metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
            width: 1080,
            height: 2400,
            stream,
          },
          screenSize: { width: 1080, height: 2400 },
          closeClient: async () => undefined,
          execFileImpl: enoentExec,
          retainIdleFrames: opts.retainIdleFrames,
        });
      },
    });

    await expect(
      captureScreenshot(fallbackToctouTransport, undefined, {
        driver: "auto",
        scrcpyManager: fallbackManager,
        outputPath: fallbackBlockedOut,
      }),
    ).rejects.toMatchObject({ code: "POLICY_BLOCKED", retryable: false });
    expect(fallbackAdbSpy).toHaveBeenCalledTimes(1);
    expect(fallbackWindowCalls).toBe(3); // Confirmed post-flight guard ran AGAIN after ADB fallback!
    expect(existsSync(fallbackBlockedOut)).toBe(false);

    await preFlightManager.closeAll();
    await toctouManager.closeAll();
    await fallbackManager.closeAll();
  });

  it("reuses warm open-mode decoded PNG without redundant ffmpeg/resetVideo calls and preserves warm session on caller/ffmpeg errors (R3)", async () => {
    const validPng = makePng(32, 16, 0x77);
    let videoCtrl!: ReadableStreamDefaultController<ScrcpyMediaStreamPacket>;
    const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
      start(c) {
        videoCtrl = c;
        c.enqueue({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
        c.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65]) });
        // 15 delta frames (> old threshold 10, < new threshold 60)
        for (let i = 0; i < 15; i += 1) {
          c.enqueue({ type: "data", keyframe: false, data: new Uint8Array([0, 0, 0, 1, 0x41, i]) });
        }
      },
    });
    const resetVideoSpy = vi.fn(async () => undefined);
    const ffmpegSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: () => cb(null, Buffer.from(validPng), Buffer.alloc(0)),
      });
      return child;
    });

    const warmSession = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: { resetVideo: resetVideoSpy } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      videoStream: {
        metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
        width: 1080,
        height: 2400,
        stream,
      },
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      execFileImpl: ffmpegSpy,
      retainIdleFrames: true,
    });

    // Wait briefly for initial stream packets to pump
    await new Promise((resolve) => setTimeout(resolve, 10));

    const frame1 = await warmSession.captureFramePng!({ timeoutMs: 1_000 });
    const frame2 = await warmSession.captureFramePng!({ timeoutMs: 1_000 });
    expect(frame1).toEqual(validPng);
    expect(frame2).toEqual(validPng);
    expect(ffmpegSpy).toHaveBeenCalledTimes(1); // reused cached PNG for idle frame!
    expect(resetVideoSpy).not.toHaveBeenCalled(); // GOP=16 did not trigger thrashing resetVideo!

    // Mutating returned buffer must not corrupt cache
    frame2[0] = 0x00;
    const frame3 = await warmSession.captureFramePng!({ timeoutMs: 1_000 });
    expect(frame3[0]).toBe(0x89);
    expect(ffmpegSpy).toHaveBeenCalledTimes(1);

    // Arriving video packet invalidates cached PNG immediately
    videoCtrl.enqueue({ type: "data", keyframe: false, data: new Uint8Array([0, 0, 0, 1, 0x41, 99]) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await warmSession.captureFramePng!({ timeoutMs: 1_000 });
    expect(ffmpegSpy).toHaveBeenCalledTimes(2);

    // Strict requireFresh capture on the same session NEVER reuses #lastDecodedPng
    const beforeDecodeSpy = vi.fn(async () => undefined);
    setTimeout(() => {
      videoCtrl.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65, 9]) });
    }, 5);
    await warmSession.captureFramePng!({
      requireFresh: true,
      timeoutMs: 1_000,
      beforeDecode: beforeDecodeSpy,
    });
    expect(resetVideoSpy).toHaveBeenCalledTimes(1);
    expect(beforeDecodeSpy).toHaveBeenCalledTimes(1);
    expect(ffmpegSpy).toHaveBeenCalledTimes(3);

    await warmSession.close();

    // Open-mode captureScreenshot preserves healthy warm session on FFMPEG_UNAVAILABLE / INVALID_ARGUMENTS
    const { transport } = makeMockTransport();
    const closeSpy = vi.fn(async () => undefined);
    let callCount = 0;
    const manager = new ScrcpySessionManager({
      dataDir: createTempDir("palmo-mgr-preserve-"),
      env: {},
      sessionFactory: async (opts) => ({
        serial: opts.serial,
        isOpen: true,
        tap: async () => undefined,
        swipe: async () => undefined,
        type: async () => undefined,
        key: async () => undefined,
        captureFramePng: async () => {
          callCount += 1;
          if (callCount === 1) {
            throw new PalmoError({
              code: "FFMPEG_UNAVAILABLE",
              message: "ffmpeg missing",
              retryable: false,
            });
          }
          return validPng;
        },
        close: closeSpy,
      }),
    });

    await expect(
      captureScreenshot(transport, undefined, {
        driver: "scrcpy",
        scrcpyManager: manager,
        guardOptions: { mode: "open" },
      }),
    ).rejects.toMatchObject({ code: "FFMPEG_UNAVAILABLE" });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(manager.hasActiveVideoSession("FAST-001")).toBe(true);

    const recovered = await captureScreenshot(transport, undefined, {
      driver: "scrcpy",
      scrcpyManager: manager,
      guardOptions: { mode: "open" },
    });
    expect(recovered.driver).toBe("scrcpy");
    expect(closeSpy).not.toHaveBeenCalled();
    await manager.closeAll();
  });

  it("triggers resetVideo when open-mode GOP exceeds 60 packets and decodes with one-shot ffmpeg", async () => {
    const validPng = makePng(16, 16, 0x55);
    let videoCtrl!: ReadableStreamDefaultController<ScrcpyMediaStreamPacket>;
    const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
      start(c) {
        videoCtrl = c;
        c.enqueue({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
        c.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65]) });
        // 1 keyframe + 60 delta packets = 61 packets (> RESET_VIDEO_GOP_THRESHOLD = 60)
        for (let i = 0; i < 60; i += 1) {
          c.enqueue({ type: "data", keyframe: false, data: new Uint8Array([0, 0, 0, 1, 0x41, i]) });
        }
      },
    });
    const resetVideoSpy = vi.fn(async () => {
      setTimeout(() => {
        videoCtrl.enqueue({ type: "data", keyframe: true, data: new Uint8Array([0, 0, 0, 1, 0x65, 0x01]) });
      }, 1);
    });
    const ffmpegSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const { child } = createFakeChildProcess({
        onStdinEnd: () => cb(null, Buffer.from(validPng), Buffer.alloc(0)),
      });
      return child;
    });

    const session = TangoScrcpySession.fromClient({
      serial: "FAST-001",
      controller: { resetVideo: resetVideoSpy } as unknown as ScrcpyControlMessageWriter,
      exited: new Promise<void>(() => {}),
      videoStream: {
        metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
        width: 1080,
        height: 2400,
        stream,
      },
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      execFileImpl: ffmpegSpy,
      retainIdleFrames: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    const png = await session.captureFramePng!({ timeoutMs: 1_000 });
    expect(Buffer.from(png)).toEqual(Buffer.from(validPng));
    expect(resetVideoSpy).toHaveBeenCalledTimes(1);
    expect(ffmpegSpy).toHaveBeenCalledTimes(1);

    await session.close();
  });
});

describe("syncScrcpyServer (download, pinned SHA-256, idempotency, --force, size cap, atomic write)", () => {
  function sha256Hex(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
  }

  function makeStreamingResponse(
    chunks: readonly Uint8Array[],
    init: { status?: number; headers?: Record<string, string>; url?: string } = {},
  ): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const res = new Response(stream, {
      status: init.status ?? 200,
      ...(init.headers !== undefined ? { headers: init.headers } : {}),
    });
    if (init.url !== undefined) {
      Object.defineProperty(res, "url", { value: init.url, configurable: true });
    }
    return res;
  }

  it("exports verified official scrcpy v3.3.4 release constants", () => {
    expect(SCRCPY_SERVER_VERSION).toBe("3.3.4");
    expect(SCRCPY_SERVER_FILENAME).toBe("scrcpy-server-v3.3.4");
    expect(SCRCPY_SERVER_URL).toBe(
      "https://github.com/Genymobile/scrcpy/releases/download/v3.3.4/scrcpy-server-v3.3.4",
    );
    expect(SCRCPY_SERVER_SHA256).toBe(
      "8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e",
    );
  });

  it("downloads atomically with SHA-256 verification, is idempotent, supports force, and enables auto-detection", async () => {
    const dataDir = createTempDir("palmo-scrcpy-sync-");
    const part1 = Buffer.from("PK\x03\x04scrcpy-server-v3.3.4-");
    const part2 = Buffer.from("mock-dex-payload-bytes");
    const fullBytes = Buffer.concat([part1, part2]);
    const expectedHash = sha256Hex(fullBytes);

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe(SCRCPY_SERVER_URL);
      return makeStreamingResponse([part1, part2], {
        headers: { "content-length": String(fullBytes.byteLength) },
        url: "https://objects.githubusercontent.com/github-production-release-asset/scrcpy-server-v3.3.4",
      });
    });

    // 1. Initial sync downloads, verifies SHA-256, and writes atomically
    const manager = new ScrcpySessionManager({ dataDir, env: {} });
    expect(await manager.isAvailable()).toBe(false);

    const first = await syncScrcpyServer({
      dataDir,
      fetchImpl: fetchMock,
      expectedSha256: expectedHash,
    });
    const expectedTarget = resolveScrcpyServerCachePath(dataDir);
    expect(first.path).toBe(expectedTarget);
    expect(first.url).toBe(SCRCPY_SERVER_URL);
    expect(first.version).toBe("3.3.4");
    expect(first.sha256).toBe(expectedHash);
    expect(first.sizeBytes).toBe(fullBytes.byteLength);
    expect(first.alreadyUpToDate).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Buffer.compare(readFileSync(expectedTarget), fullBytes)).toBe(0);
    expect(readdirSync(path.dirname(expectedTarget))).toEqual([SCRCPY_SERVER_FILENAME]);

    // Auto-detection immediately picks up the synced binary without PALMO_SCRCPY_SERVER_PATH
    expect(
      await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: dataDir } }),
    ).toBe(expectedTarget);
    expect(await manager.isAvailable()).toBe(true);

    // Mocked sessionFactory without dataDir/env never probes host PALMO_DATA_DIR;
    // with explicit dataDir/env it passes the synced path from that isolated dataDir.
    const { transport: mockTransport } = makeMockTransport();
    const seenServerPaths: string[] = [];
    const bareFactoryMgr = new ScrcpySessionManager({
      sessionFactory: async (opts) => {
        seenServerPaths.push(opts.serverPath);
        return {
          serial: opts.serial,
          isOpen: true,
          tap: async () => undefined,
          swipe: async () => undefined,
          type: async () => undefined,
          key: async () => undefined,
          close: async () => undefined,
        };
      },
    });
    await bareFactoryMgr.getSession(mockTransport, "FAST-ISO");
    expect(seenServerPaths).toEqual(["<mock-scrcpy-server>"]);
    await bareFactoryMgr.closeAll();

    const isolatedSyncedMgr = new ScrcpySessionManager({
      dataDir,
      env: {},
      sessionFactory: async (opts) => {
        seenServerPaths.push(opts.serverPath);
        return {
          serial: opts.serial,
          isOpen: true,
          tap: async () => undefined,
          swipe: async () => undefined,
          type: async () => undefined,
          key: async () => undefined,
          close: async () => undefined,
        };
      },
    });
    await isolatedSyncedMgr.getSession(mockTransport, "FAST-ISO");
    expect(seenServerPaths[1]).toBe(expectedTarget);
    await isolatedSyncedMgr.closeAll();

    // 2. Second sync is idempotent and does NOT call fetch
    const second = await syncScrcpyServer({
      dataDir,
      fetchImpl: fetchMock,
      expectedSha256: expectedHash,
    });
    expect(second.alreadyUpToDate).toBe(true);
    expect(second.path).toBe(expectedTarget);
    expect(second.version).toBe("3.3.4");
    expect(second.sha256).toBe(expectedHash);
    expect(second.sizeBytes).toBe(fullBytes.byteLength);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. force: true re-downloads even when already valid
    const forced = await syncScrcpyServer({
      dataDir,
      force: true,
      fetchImpl: fetchMock,
      expectedSha256: expectedHash,
    });
    expect(forced.alreadyUpToDate).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 4. Corrupted cached file triggers automatic re-download without force
    writeFileSync(expectedTarget, Buffer.from("corrupted-bytes"));
    const repaired = await syncScrcpyServer({
      dataDir,
      fetchImpl: fetchMock,
      expectedSha256: expectedHash,
    });
    expect(repaired.alreadyUpToDate).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(Buffer.compare(readFileSync(expectedTarget), fullBytes)).toBe(0);
  });

  it("rejects SHA-256 mismatch without writing any file or clobbering existing valid binary", async () => {
    const emptyDir = createTempDir("palmo-scrcpy-badhash-");
    const targetPath = resolveScrcpyServerCachePath(emptyDir);
    const tamperedBytes = Buffer.from("tampered-binary-bytes");

    const tamperedFetch = vi.fn<typeof fetch>(async () =>
      makeStreamingResponse([tamperedBytes]),
    );

    // Default pinned SCRCPY_SERVER_SHA256 rejects synthetic/tampered payload and writes nothing
    await expect(
      syncScrcpyServer({
        dataDir: emptyDir,
        fetchImpl: tamperedFetch,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_CHECKSUM_MISMATCH",
      retryable: false,
    });
    expect(existsSync(targetPath)).toBe(false);
    expect(existsSync(path.dirname(targetPath))).toBe(false);

    // Existing valid binary is preserved untouched if force download returns bad checksum
    const validBytes = Buffer.from("known-good-server-bytes");
    const validHash = sha256Hex(validBytes);
    await syncScrcpyServer({
      dataDir: emptyDir,
      fetchImpl: vi.fn<typeof fetch>(async () => makeStreamingResponse([validBytes])),
      expectedSha256: validHash,
    });

    await expect(
      syncScrcpyServer({
        dataDir: emptyDir,
        force: true,
        fetchImpl: tamperedFetch,
        expectedSha256: validHash,
      }),
    ).rejects.toMatchObject({
      code: "SCRCPY_CHECKSUM_MISMATCH",
      retryable: false,
    });
    expect(Buffer.compare(readFileSync(targetPath), validBytes)).toBe(0);
    expect(readdirSync(path.dirname(targetPath))).toEqual([SCRCPY_SERVER_FILENAME]);
  });

  it("enforces maxBytes (header and streaming), HTTPS-only URLs, HTTP/network errors, timeout, and non-regular targets", async () => {
    const dataDir = createTempDir("palmo-scrcpy-guards-");
    const targetPath = resolveScrcpyServerCachePath(dataDir);

    // 1. Oversized declared content-length
    await expect(
      syncScrcpyServer({
        dataDir,
        maxBytes: 16,
        fetchImpl: vi.fn<typeof fetch>(async () =>
          makeStreamingResponse([Buffer.alloc(32)], {
            headers: { "content-length": "32" },
          }),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });
    expect(existsSync(targetPath)).toBe(false);

    // 2. Oversized streaming body without content-length
    await expect(
      syncScrcpyServer({
        dataDir,
        maxBytes: 16,
        fetchImpl: vi.fn<typeof fetch>(async () =>
          makeStreamingResponse([Buffer.alloc(10), Buffer.alloc(10)]),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });
    expect(existsSync(targetPath)).toBe(false);

    // 3. Empty payload rejected
    await expect(
      syncScrcpyServer({
        dataDir,
        fetchImpl: vi.fn<typeof fetch>(async () => makeStreamingResponse([])),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });

    // 4. Non-HTTPS URLs rejected before calling fetch
    const neverFetch = vi.fn<typeof fetch>(async () => {
      throw new Error("fetch should not be called");
    });
    await expect(
      syncScrcpyServer({
        dataDir,
        url: "http://example.com/scrcpy-server-v3.3.4",
        fetchImpl: neverFetch,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_URL", retryable: false });
    await expect(
      syncScrcpyServer({
        dataDir,
        url: "file:///tmp/scrcpy-server-v3.3.4",
        fetchImpl: neverFetch,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_URL", retryable: false });
    expect(neverFetch).not.toHaveBeenCalled();

    // 5. Redirect downgrade to http:// rejected
    await expect(
      syncScrcpyServer({
        dataDir,
        fetchImpl: vi.fn<typeof fetch>(async () =>
          makeStreamingResponse([Buffer.from("downgraded")], {
            url: "http://insecure.example.com/scrcpy-server-v3.3.4",
          }),
        ),
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_URL", retryable: false });

    // 6. HTTP 503 (retryable), HTTP 404 (non-retryable), network error (retryable), timeout (retryable)
    await expect(
      syncScrcpyServer({
        dataDir,
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("down", { status: 503 })),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    await expect(
      syncScrcpyServer({
        dataDir,
        fetchImpl: vi.fn<typeof fetch>(async () => new Response("missing", { status: 404 })),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });

    await expect(
      syncScrcpyServer({
        dataDir,
        fetchImpl: vi.fn<typeof fetch>(async () => {
          throw new Error("ECONNRESET");
        }),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    await expect(
      syncScrcpyServer({
        dataDir,
        timeoutMs: 25,
        fetchImpl: vi.fn<typeof fetch>(
          () => new Promise<Response>(() => {}),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    await expect(
      syncScrcpyServer({
        dataDir,
        timeoutMs: 25,
        fetchImpl: vi.fn<typeof fetch>(async () => {
          const stalledStream = new ReadableStream<Uint8Array>({
            start() {},
          });
          return new Response(stalledStream, { status: 200 });
        }),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    // 7. Invalid arguments rejected
    await expect(
      syncScrcpyServer({ dataDir, expectedSha256: "not-a-sha256", fetchImpl: neverFetch }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS", retryable: false });
    await expect(
      syncScrcpyServer({ dataDir, timeoutMs: 0, fetchImpl: neverFetch }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS", retryable: false });
    await expect(
      syncScrcpyServer({ dataDir, maxBytes: -1, fetchImpl: neverFetch }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENTS", retryable: false });

    // 8. Directory at targetPath rejected before network fetch
    mkdirSync(targetPath, { recursive: true });
    await expect(
      syncScrcpyServer({ dataDir, fetchImpl: neverFetch }),
    ).rejects.toMatchObject({ code: "SCRCPY_IO_ERROR", retryable: false });
    expect(neverFetch).not.toHaveBeenCalled();

    // 9. Symlink at targetPath rejected by both syncScrcpyServer and resolveScrcpyServerPath (when OS permits symlink creation)
    const symlinkDataDir = createTempDir("palmo-scrcpy-symlink-");
    const symlinkTarget = resolveScrcpyServerCachePath(symlinkDataDir);
    const realFile = path.join(symlinkDataDir, "real-binary");
    writeFileSync(realFile, Buffer.from("real-bytes"));
    mkdirSync(path.dirname(symlinkTarget), { recursive: true });
    let symlinkCreated = false;
    try {
      symlinkSync(realFile, symlinkTarget);
      symlinkCreated = true;
    } catch {
      // On Windows without Developer Mode/admin privileges, symlink creation returns EPERM.
    }
    if (symlinkCreated) {
      expect(
        await resolveScrcpyServerPath({ env: { PALMO_DATA_DIR: symlinkDataDir } }),
      ).toBeNull();
      await expect(
        syncScrcpyServer({
          dataDir: symlinkDataDir,
          fetchImpl: neverFetch,
          expectedSha256: sha256Hex(Buffer.from("real-bytes")),
        }),
      ).rejects.toMatchObject({ code: "SCRCPY_IO_ERROR", retryable: false });
    }
  });

  it("enforces HTTPS-only manual redirects, blocks HTTPS->HTTP->HTTPS chains, caps hops, survives pending cancel(), and aggregates 1-byte/multi-slab streams", async () => {
    const dataDir = createTempDir("palmo-scrcpy-redirect-");
    const payload = Buffer.from("redirected-scrcpy-server-v3.3.4-bytes");
    const payloadSha256 = sha256Hex(payload);

    // 1. Valid HTTPS -> HTTPS (absolute + relative) redirect chain succeeds
    const redirectUrlsSeen: string[] = [];
    const httpsRedirectFetch = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.redirect).toBe("manual");
      const url = String(input);
      redirectUrlsSeen.push(url);
      if (redirectUrlsSeen.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/hop1" },
        });
      }
      if (redirectUrlsSeen.length === 2) {
        return new Response(null, {
          status: 307,
          headers: { location: "/assets/scrcpy-server-v3.3.4" },
        });
      }
      return makeStreamingResponse([payload]);
    });

    const redirected = await syncScrcpyServer({
      dataDir,
      fetchImpl: httpsRedirectFetch,
      expectedSha256: payloadSha256,
    });
    expect(redirected.alreadyUpToDate).toBe(false);
    expect(redirected.sha256).toBe(payloadSha256);
    expect(redirectUrlsSeen).toEqual([
      SCRCPY_SERVER_URL,
      "https://objects.githubusercontent.com/hop1",
      "https://objects.githubusercontent.com/assets/scrcpy-server-v3.3.4",
    ]);

    // 2. HTTPS -> HTTP -> HTTPS chain is blocked immediately at the HTTP hop without issuing an HTTP request
    const downgradeDir = createTempDir("palmo-scrcpy-downgrade-");
    const downgradeUrlsSeen: string[] = [];
    const downgradeFetch = vi.fn<typeof fetch>(async (input, init) => {
      expect(init?.redirect).toBe("manual");
      const url = String(input);
      downgradeUrlsSeen.push(url);
      if (url === SCRCPY_SERVER_URL) {
        return new Response(null, {
          status: 302,
          headers: { location: "http://insecure.example.com/hop-back-to-https" },
        });
      }
      // Must never be reached
      return new Response(null, {
        status: 302,
        headers: { location: "https://objects.githubusercontent.com/final" },
      });
    });

    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        fetchImpl: downgradeFetch,
        expectedSha256: payloadSha256,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_URL", retryable: false });
    expect(downgradeUrlsSeen).toEqual([SCRCPY_SERVER_URL]);
    expect(existsSync(resolveScrcpyServerCachePath(downgradeDir))).toBe(false);

    // 3. Redirect loop / exceeding max hops fails closed with SCRCPY_SYNC_FAILED
    let loopCalls = 0;
    const loopFetch = vi.fn<typeof fetch>(async () => {
      loopCalls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/hop-${loopCalls}` },
      });
    });
    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        fetchImpl: loopFetch,
        expectedSha256: payloadSha256,
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });
    expect(loopCalls).toBe(6); // initial request + 5 redirects -> rejected on 6th redirect response

    // 4. Redirect missing Location header fails cleanly
    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        fetchImpl: vi.fn<typeof fetch>(async () => new Response(null, { status: 302 })),
        expectedSha256: payloadSha256,
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });

    // 5. Pending cancel() (never resolves) must NOT hang on content-length overflow, stream overflow, HTTP 503, or timeout
    const makeHungCancelStream = (
      mode: "overflow" | "stalled" | "idle",
    ): ReadableStream<Uint8Array> =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (mode === "overflow") {
            controller.enqueue(new Uint8Array(10));
            controller.enqueue(new Uint8Array(10));
          }
        },
        cancel() {
          return new Promise<void>(() => {});
        },
      });

    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        maxBytes: 16,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(makeHungCancelStream("idle"), {
              status: 200,
              headers: { "content-length": "64" },
            }),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });

    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        maxBytes: 16,
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(makeHungCancelStream("overflow"), { status: 200 }),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: false });

    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(makeHungCancelStream("idle"), { status: 503 }),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    await expect(
      syncScrcpyServer({
        dataDir: downgradeDir,
        timeoutMs: 25,
        fetchImpl: vi.fn<typeof fetch>(
          async () => new Response(makeHungCancelStream("stalled"), { status: 200 }),
        ),
      }),
    ).rejects.toMatchObject({ code: "SCRCPY_SYNC_FAILED", retryable: true });

    // 6. Slab aggregation handles both thousands of 1-byte chunks and >64 KiB multi-slab chunks cleanly
    const slabDir = createTempDir("palmo-scrcpy-slabs-");
    const oneByteCount = 5_000;
    const bigChunkSize = 140 * 1024;
    const expectedCombined = new Uint8Array(oneByteCount + bigChunkSize);
    for (let i = 0; i < expectedCombined.byteLength; i += 1) {
      expectedCombined[i] = i & 0xff;
    }
    const combinedSha256 = sha256Hex(expectedCombined);

    const slabFetch = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < oneByteCount; i += 1) {
            controller.enqueue(new Uint8Array([expectedCombined[i] ?? 0]));
          }
          controller.enqueue(expectedCombined.subarray(oneByteCount));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });

    const slabRes = await syncScrcpyServer({
      dataDir: slabDir,
      fetchImpl: slabFetch,
      expectedSha256: combinedSha256,
    });
    expect(slabRes.sizeBytes).toBe(expectedCombined.byteLength);
    expect(slabRes.sha256).toBe(combinedSha256);
    expect(Buffer.compare(readFileSync(slabRes.path), Buffer.from(expectedCombined))).toBe(0);
  });
});
