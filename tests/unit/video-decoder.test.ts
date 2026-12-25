import { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";

import {
  ScrcpyControlMessageWriter,
  ScrcpyOptions3_3_3,
  ScrcpyVideoCodecId,
  type ScrcpyMediaStreamPacket,
} from "@yume-chan/scrcpy";
import { describe, expect, it, vi } from "vitest";

import { PalmoError } from "../../src/core/types.js";
import { encodePng } from "../../src/core/ui/screenshot.js";
import {
  TangoScrcpySession,
  type ExecFileLike,
  type ScrcpyVideoStreamLike,
} from "../../src/core/ui/scrcpy.js";
import {
  PersistentH264Decoder,
  PngStreamFramer,
  type SpawnLike,
} from "../../src/core/ui/video-decoder.js";

function makePng(width: number, height: number, red: number): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    pixels[i * 4] = red;
    pixels[i * 4 + 1] = 0x22;
    pixels[i * 4 + 2] = 0x88;
    pixels[i * 4 + 3] = 0xff;
  }
  return encodePng(width, height, 4, pixels);
}

function createFakeSpawnedFfmpeg(options: {
  readonly onWrite?: (chunk: Buffer, emitStdout: (data: Uint8Array) => void, emitStderr: (text: string) => void) => void;
  readonly exitOnSigterm?: boolean;
} = {}): {
  readonly child: ChildProcess;
  readonly writes: Buffer[];
  readonly killSpy: ReturnType<typeof vi.fn>;
  readonly emitStdout: (data: Uint8Array) => void;
  readonly emitStderr: (text: string) => void;
  readonly emitExit: (code: number | null, signal: NodeJS.Signals | null) => void;
  readonly emitError: (err: NodeJS.ErrnoException) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const writes: Buffer[] = [];
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;

  const emitStdout = (data: Uint8Array): void => {
    stdout.write(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  };
  const emitStderr = (text: string): void => {
    stderr.write(Buffer.from(text, "utf8"));
  };
  const emitExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    exitCode = code;
    signalCode = signal;
    emitter.emit("exit", code, signal);
    emitter.emit("close", code, signal);
  };
  const emitError = (err: NodeJS.ErrnoException): void => {
    emitter.emit("error", err);
  };

  const stdin = new Writable({
    write(chunk, _enc, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      writes.push(buf);
      options.onWrite?.(buf, emitStdout, emitStderr);
      callback();
    },
  });

  const killSpy = vi.fn((signal?: NodeJS.Signals | number) => {
    if (signal === "SIGTERM" && options.exitOnSigterm === true) {
      emitExit(null, "SIGTERM");
    } else if (signal === "SIGKILL") {
      emitExit(null, "SIGKILL");
    }
    return true;
  });

  const child = Object.assign(emitter, {
    stdin,
    stdout,
    stderr,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    kill: killSpy,
  }) as unknown as ChildProcess;

  return { child, writes, killSpy, emitStdout, emitStderr, emitExit, emitError };
}

function createControlWriter(): ScrcpyControlMessageWriter {
  const writable = new WritableStream<{ readonly value: Uint8Array; consume(): void }>({
    write(chunk) {
      chunk.consume();
    },
  });
  const opts = new ScrcpyOptions3_3_3({
    control: true,
    video: true,
    audio: false,
    clipboardAutosync: false,
  });
  type WriterParam = ConstructorParameters<typeof ScrcpyControlMessageWriter>[0];
  return new ScrcpyControlMessageWriter(writable.getWriter() as unknown as WriterParam, opts);
}

function createVideoStream(): {
  readonly videoStream: ScrcpyVideoStreamLike;
  readonly pushPacket: (packet: ScrcpyMediaStreamPacket) => void;
} {
  let controller: ReadableStreamDefaultController<ScrcpyMediaStreamPacket> | null = null;
  const stream = new ReadableStream<ScrcpyMediaStreamPacket>({
    start(ctrl) {
      controller = ctrl;
    },
  });
  return {
    videoStream: {
      metadata: { codec: ScrcpyVideoCodecId.H264, width: 1080, height: 2400 },
      stream,
      width: 1080,
      height: 2400,
    },
    pushPacket: (packet) => controller?.enqueue(packet),
  };
}

describe("PngStreamFramer", () => {
  it("extracts multiple back-to-back PNGs, handles 1-byte fragmentation, and skips garbage prefix", () => {
    const framer = new PngStreamFramer();
    const png1 = makePng(2, 2, 0x10);
    const png2 = makePng(3, 2, 0xf0);
    const garbage = new Uint8Array([0x00, 0xde, 0xad, 0x89, 0x50]);

    const combined = new Uint8Array(garbage.byteLength + png1.byteLength + png2.byteLength);
    combined.set(garbage, 0);
    combined.set(png1, garbage.byteLength);
    combined.set(png2, garbage.byteLength + png1.byteLength);

    const out: Uint8Array[] = [];
    for (let i = 0; i < combined.byteLength; i += 1) {
      out.push(...framer.push(combined.subarray(i, i + 1)));
    }
    expect(out).toHaveLength(2);
    expect(Buffer.from(out[0]!)).toEqual(Buffer.from(png1));
    expect(Buffer.from(out[1]!)).toEqual(Buffer.from(png2));
    expect(framer.bufferedBytes).toBe(0);
  });

  it("rejects buffer overflow and malformed IEND chunks", () => {
    const small = new PngStreamFramer(128);
    expect(() => small.push(new Uint8Array(200))).toThrow(PalmoError);
    expect(small.bufferedBytes).toBe(0);

    const badIend = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x01, 0x49, 0x45, 0x4e, 0x44, 0xaa, 0x00, 0x00, 0x00, 0x00,
    ]);
    const framer = new PngStreamFramer();
    expect(() => framer.push(badIend)).toThrow(PalmoError);
  });
});

describe("PersistentH264Decoder", () => {
  it("keeps one ffmpeg process alive across multiple frames and shuts down cleanly", async () => {
    const png1 = makePng(2, 2, 0x11);
    const png2 = makePng(2, 2, 0x99);
    const outputs = [png1, png2];
    let frameIndex = 0;

    const fake = createFakeSpawnedFfmpeg({
      exitOnSigterm: true,
      onWrite: (_chunk, emitStdout) => {
        const next = outputs[frameIndex];
        frameIndex += 1;
        if (next !== undefined) {
          emitStdout(next);
        }
      },
    });
    const spawnImpl = vi.fn<SpawnLike>(() => fake.child);

    const decoder = new PersistentH264Decoder({ spawnImpl, frameTimeoutMs: 500 });
    const f1 = await decoder.decode(new Uint8Array([1, 2, 3]), {
      config: new Uint8Array([0, 0, 0, 1, 0x67]),
    });
    expect(decoder.hasSentConfig).toBe(true);
    expect(decoder.isAlive).toBe(true);

    const f2 = await decoder.decode(new Uint8Array([4, 5, 6]));
    expect(Buffer.from(f1)).toEqual(Buffer.from(png1));
    expect(Buffer.from(f2)).toEqual(Buffer.from(png2));
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(fake.writes[0]?.subarray(0, 5)).toEqual(Buffer.from([0, 0, 0, 1, 0x67]));
    expect(fake.writes[1]).toEqual(Buffer.from([4, 5, 6]));

    await decoder.close();
    await decoder.close();
    expect(fake.killSpy).toHaveBeenCalledWith("SIGTERM");
    expect(decoder.isClosed).toBe(true);
    expect(decoder.isAlive).toBe(false);
  });

  it("maps ENOENT to FFMPEG_UNAVAILABLE, handles stderr exit, and kills stalled ffmpeg on timeout", async () => {
    const enoentSpawn = vi.fn<SpawnLike>(() => {
      const err: NodeJS.ErrnoException = new Error("spawn ffmpeg ENOENT");
      err.code = "ENOENT";
      throw err;
    });
    const missingDecoder = new PersistentH264Decoder({ spawnImpl: enoentSpawn });
    await expect(missingDecoder.decode(new Uint8Array([1, 2]))).rejects.toMatchObject({
      code: "FFMPEG_UNAVAILABLE",
    });

    const crashing = createFakeSpawnedFfmpeg({
      onWrite: (_chunk, _emitStdout, emitStderr) => {
        emitStderr("Invalid NAL unit\n");
        crashing.emitExit(1, null);
      },
    });
    const crashDecoder = new PersistentH264Decoder({ spawnImpl: () => crashing.child });
    await expect(crashDecoder.decode(new Uint8Array([1, 2]))).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      message: expect.stringContaining("Invalid NAL unit"),
    });

    const stalling = createFakeSpawnedFfmpeg({ exitOnSigterm: false });
    const stallDecoder = new PersistentH264Decoder({
      spawnImpl: () => stalling.child,
      frameTimeoutMs: 30,
      forceKillGraceMs: 20,
    });
    await expect(stallDecoder.decode(new Uint8Array([1, 2]))).rejects.toMatchObject({
      code: "SCRCPY_SESSION_ERROR",
      message: expect.stringContaining("timed out"),
    });
    expect(stalling.killSpy).toHaveBeenCalledWith("SIGTERM");
    await new Promise((r) => setTimeout(r, 40));
    expect(stalling.killSpy).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("TangoScrcpySession persistent decoder integration", () => {
  it("reuses one persistent ffmpeg in open mode across changing frames and sends incremental packets", async () => {
    const png1 = makePng(2, 2, 0x20);
    const png2 = makePng(2, 2, 0x80);
    let idx = 0;
    const fake = createFakeSpawnedFfmpeg({
      exitOnSigterm: true,
      onWrite: (_chunk, emitStdout) => {
        emitStdout(idx++ === 0 ? png1 : png2);
      },
    });
    const spawnSpy = vi.fn<SpawnLike>(() => fake.child);
    const execFileSpy = vi.fn<ExecFileLike>();
    const { videoStream, pushPacket } = createVideoStream();

    const session = TangoScrcpySession.fromClient({
      serial: "MOCK-001",
      controller: createControlWriter(),
      exited: new Promise<void>(() => undefined),
      videoStream,
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      retainIdleFrames: true,
      spawnImpl: spawnSpy,
      execFileImpl: execFileSpy,
    });

    pushPacket({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
    pushPacket({ type: "data", keyframe: true, data: new Uint8Array([1, 1, 1]) });

    const out1 = await session.captureFramePng!();
    const out1Cached = await session.captureFramePng!();
    expect(Buffer.from(out1)).toEqual(Buffer.from(png1));
    expect(Buffer.from(out1Cached)).toEqual(Buffer.from(png1));
    expect(fake.writes).toHaveLength(1);

    // Incremental P-frame only writes the new packet bytes.
    pushPacket({ type: "data", keyframe: false, data: new Uint8Array([2, 2, 2]) });
    await new Promise<void>((r) => setImmediate(r));
    const out2 = await session.captureFramePng!();
    expect(Buffer.from(out2)).toEqual(Buffer.from(png2));
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(execFileSpy).not.toHaveBeenCalled();
    expect(fake.writes).toHaveLength(2);
    expect(fake.writes[1]).toEqual(Buffer.from([2, 2, 2]));

    await session.close();
    expect(fake.killSpy).toHaveBeenCalledWith("SIGTERM");
  });

  it("falls back automatically to one-shot ffmpeg when persistent decoder fails in open mode", async () => {
    const fallbackPng = makePng(2, 2, 0xcc);
    const failing = createFakeSpawnedFfmpeg({
      exitOnSigterm: true,
      onWrite: () => failing.emitExit(1, null),
    });
    const spawnSpy = vi.fn<SpawnLike>(() => failing.child);
    const execFileSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const dummy = createFakeSpawnedFfmpeg({ exitOnSigterm: true });
      queueMicrotask(() => {
        cb(null, Buffer.from(fallbackPng), Buffer.alloc(0));
      });
      return dummy.child;
    });
    const { videoStream, pushPacket } = createVideoStream();

    const session = TangoScrcpySession.fromClient({
      serial: "MOCK-001",
      controller: createControlWriter(),
      exited: new Promise<void>(() => undefined),
      videoStream,
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      retainIdleFrames: true,
      spawnImpl: spawnSpy,
      execFileImpl: execFileSpy,
    });

    pushPacket({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
    pushPacket({ type: "data", keyframe: true, data: new Uint8Array([9, 9, 9]) });

    const out = await session.captureFramePng!();
    expect(Buffer.from(out)).toEqual(Buffer.from(fallbackPng));
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(execFileSpy).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it("NEVER uses PersistentH264Decoder in strict mode (requireFresh or beforeDecode)", async () => {
    const strictPng = makePng(2, 2, 0x44);
    const spawnSpy = vi.fn<SpawnLike>(() => createFakeSpawnedFfmpeg().child);
    const beforeDecode = vi.fn(async () => undefined);
    const execFileSpy = vi.fn<ExecFileLike>((_file, _args, _opts, cb) => {
      const dummy = createFakeSpawnedFfmpeg({ exitOnSigterm: true });
      queueMicrotask(() => {
        cb(null, Buffer.from(strictPng), Buffer.alloc(0));
      });
      return dummy.child;
    });
    const { videoStream, pushPacket } = createVideoStream();

    const session = TangoScrcpySession.fromClient({
      serial: "MOCK-001",
      controller: createControlWriter(),
      exited: new Promise<void>(() => undefined),
      videoStream,
      screenSize: { width: 1080, height: 2400 },
      closeClient: async () => undefined,
      retainIdleFrames: false,
      spawnImpl: spawnSpy,
      execFileImpl: execFileSpy,
    });

    const capturePromise = session.captureFramePng!({
      requireFresh: true,
      beforeDecode,
    });
    pushPacket({ type: "configuration", data: new Uint8Array([0, 0, 0, 1, 0x67]) });
    pushPacket({ type: "data", keyframe: true, data: new Uint8Array([7, 7, 7]) });

    const out = await capturePromise;
    expect(Buffer.from(out)).toEqual(Buffer.from(strictPng));
    expect(beforeDecode).toHaveBeenCalledTimes(1);
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(execFileSpy).toHaveBeenCalledTimes(1);
    await session.close();
  });
});
