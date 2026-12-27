import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AdbNoneProtocolProcess,
  AdbServerClient,
  AdbShellProtocolProcess,
} from "@yume-chan/adb";

import {
  SerialQueue,
  TangoAdbTransport,
  parseGetPropOutput,
  resolveDevice,
  type AdbDeviceSummary,
  type AdbServerClientLike,
  type AdbSessionLike,
  type AdbTransport,
} from "../../src/core/adb/transport.js";
import { PalmoError } from "../../src/core/types.js";

import { checkUiAccess } from "../../src/core/guard/guard.js";
import { mockGuardShell } from "../helpers/guard-mock.js";

const encoder = new TextEncoder();

function makeChunkStream(
  chunks: readonly (string | Uint8Array)[],
  delayMs = 0,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

function makeHangingStream(onCancel?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start() {
      // Intentionally never emits or closes until cancelled.
    },
    cancel() {
      onCancel?.();
    },
  });
}

function makeShellProcess(options: {
  stdout?: ReadableStream<Uint8Array>;
  stderr?: ReadableStream<Uint8Array>;
  exited?: Promise<number>;
  kill?: () => void;
}): AdbShellProtocolProcess {
  return {
    stdin: new WritableStream(),
    stdout: (options.stdout ?? makeChunkStream([])) as unknown as AdbShellProtocolProcess["stdout"],
    stderr: (options.stderr ?? makeChunkStream([])) as unknown as AdbShellProtocolProcess["stderr"],
    exited: options.exited ?? Promise.resolve(0),
    kill: options.kill ?? (() => undefined),
  };
}

function makeNoneProcess(options: {
  output?: ReadableStream<Uint8Array>;
  exited?: Promise<void>;
  kill?: () => void;
}): AdbNoneProtocolProcess {
  return {
    stdin: new WritableStream(),
    output: (options.output ?? makeChunkStream([])) as unknown as AdbNoneProtocolProcess["output"],
    exited: options.exited ?? Promise.resolve(undefined),
    kill: options.kill ?? (() => undefined),
  };
}

function makeConnectionRefusedError(): Error {
  const err = new Error("connect ECONNREFUSED 127.0.0.1:5037") as Error & { code: string };
  err.code = "ECONNREFUSED";
  return err;
}

function makeServerDevice(
  serial: string,
  state: AdbServerClient.ConnectionState = "device",
  transportId = 1n,
): AdbServerClient.Device {
  return {
    serial,
    state,
    authenticating: state === "unauthorized",
    model: "TestModel",
    product: "test_prod",
    device: "test_dev",
    transportId,
  };
}

function makeStubTransport(devices: readonly AdbDeviceSummary[]): AdbTransport {
  return {
    listDevices: async () => devices,
    shell: async () => ({ stdout: "", stderr: "", exitCode: 0, truncated: false }),
    getDeviceProps: async () => ({}),
    enqueue: async (_serial, task) => task(),
  };
}

describe("resolveDevice", () => {
  it("throws NO_DEVICE when no devices are connected", async () => {
    const transport = makeStubTransport([]);
    await expect(resolveDevice(transport)).rejects.toMatchObject({
      name: "PalmoError",
      code: "NO_DEVICE",
      retryable: true,
    });
  });

  it("resolves the sole ready device when no serial is requested", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    const device = await resolveDevice(transport);
    expect(device.serial).toBe("SER1");
  });

  it("throws AMBIGUOUS_DEVICE with model info and MCP/CLI/env guidance when multiple devices exist and no serial is specified", async () => {
    const transport = makeStubTransport([
      { serial: "SER1", state: "device", model: "Pixel_9" },
      { serial: "SER2", state: "offline" },
      { serial: "SER3", state: "device", model: "   " },
    ]);
    await expect(resolveDevice(transport, undefined, {})).rejects.toMatchObject({
      code: "AMBIGUOUS_DEVICE",
      retryable: false,
      message:
        "Multiple Android devices connected: SER1 (device, model=Pixel_9), SER2 (offline), SER3 (device). Specify one via device (MCP), --device <serial> (CLI), or PALMO_DEVICE.",
    });
  });

  it("uses trimmed PALMO_DEVICE from env when no explicit serial is requested", async () => {
    const transport = makeStubTransport([
      { serial: "SER1", state: "device", model: "Pixel_9" },
      { serial: "SER2", state: "device", model: "SM-A556E" },
    ]);
    const device = await resolveDevice(transport, undefined, { PALMO_DEVICE: "  SER2  " });
    expect(device.serial).toBe("SER2");
  });

  it("gives explicit requestedSerial precedence over PALMO_DEVICE", async () => {
    const transport = makeStubTransport([
      { serial: "SER1", state: "device" },
      { serial: "SER2", state: "device" },
    ]);
    const device = await resolveDevice(transport, "SER1", { PALMO_DEVICE: "SER2" });
    expect(device.serial).toBe("SER1");
  });

  it("treats empty or whitespace-only PALMO_DEVICE as unset", async () => {
    const singleTransport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    const resolved = await resolveDevice(singleTransport, undefined, { PALMO_DEVICE: "   " });
    expect(resolved.serial).toBe("SER1");

    const multiTransport = makeStubTransport([
      { serial: "SER1", state: "device", model: "Pixel_9" },
      { serial: "SER2", state: "device" },
    ]);
    await expect(
      resolveDevice(multiTransport, undefined, { PALMO_DEVICE: "" }),
    ).rejects.toMatchObject({
      code: "AMBIGUOUS_DEVICE",
      retryable: false,
    });
  });

  it("throws DEVICE_NOT_FOUND when PALMO_DEVICE does not match any connected device", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    await expect(
      resolveDevice(transport, undefined, { PALMO_DEVICE: "MISSING" }),
    ).rejects.toMatchObject({
      code: "DEVICE_NOT_FOUND",
      retryable: false,
    });
  });

  it("rejects empty explicit requestedSerial even when PALMO_DEVICE is set", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    await expect(
      resolveDevice(transport, "   ", { PALMO_DEVICE: "SER1" }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
  });

  it("resolves an explicitly requested serial among multiple devices", async () => {
    const transport = makeStubTransport([
      { serial: "SER1", state: "device" },
      { serial: "SER2", state: "device" },
    ]);
    const device = await resolveDevice(transport, "SER2");
    expect(device.serial).toBe("SER2");
  });

  it("throws DEVICE_NOT_FOUND when requested serial is absent", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    await expect(resolveDevice(transport, "MISSING")).rejects.toMatchObject({
      code: "DEVICE_NOT_FOUND",
      retryable: false,
    });
  });

  it("throws DEVICE_UNAUTHORIZED for unauthorized devices", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "unauthorized" }]);
    await expect(resolveDevice(transport)).rejects.toMatchObject({
      code: "DEVICE_UNAUTHORIZED",
      retryable: true,
    });
    await expect(resolveDevice(transport, "SER1")).rejects.toMatchObject({
      code: "DEVICE_UNAUTHORIZED",
      retryable: true,
    });
  });

  it("throws DEVICE_OFFLINE for offline devices", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "offline" }]);
    await expect(resolveDevice(transport)).rejects.toMatchObject({
      code: "DEVICE_OFFLINE",
      retryable: true,
    });
    await expect(resolveDevice(transport, "SER1")).rejects.toMatchObject({
      code: "DEVICE_OFFLINE",
      retryable: true,
    });
  });

  it("rejects empty requested serial", async () => {
    const transport = makeStubTransport([{ serial: "SER1", state: "device" }]);
    await expect(resolveDevice(transport, "   ")).rejects.toMatchObject({
      code: "INVALID_ARGUMENTS",
      retryable: false,
    });
  });
});

describe("SerialQueue", () => {
  it("serializes concurrent tasks on the same serial while allowing different serials in parallel", async () => {
    const queue = new SerialQueue();
    const events: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const t1 = queue.enqueue("SER-A", async () => {
      events.push("A1:start");
      await firstGate;
      events.push("A1:end");
      return "a1";
    });

    const t2 = queue.enqueue("SER-A", async () => {
      events.push("A2:start");
      events.push("A2:end");
      return "a2";
    });

    const tB = queue.enqueue("SER-B", async () => {
      events.push("B1:start");
      events.push("B1:end");
      return "b1";
    });

    expect(await tB).toBe("b1");
    expect(events).toEqual(["A1:start", "B1:start", "B1:end"]);

    releaseFirst();
    expect(await Promise.all([t1, t2])).toEqual(["a1", "a2"]);
    expect(events).toEqual(["A1:start", "B1:start", "B1:end", "A1:end", "A2:start", "A2:end"]);
  });

  it("supports re-entrant enqueue on the same serial without deadlocking and serializes concurrent inner calls", async () => {
    const queue = new SerialQueue();
    let active = 0;
    let peak = 0;
    const order: string[] = [];

    const result = await queue.enqueue("SER-A", async () => {
      const [first, second] = await Promise.all([
        queue.enqueue("SER-A", async () => {
          active += 1;
          peak = Math.max(peak, active);
          order.push("inner1:start");
          const leaf = await queue.enqueue("SER-A", async () => {
            order.push("leaf1");
            return "leaf-ok";
          });
          await new Promise((resolve) => setTimeout(resolve, 15));
          order.push("inner1:end");
          active -= 1;
          return leaf;
        }),
        queue.enqueue("SER-A", async () => {
          active += 1;
          peak = Math.max(peak, active);
          order.push("inner2:start");
          order.push("inner2:end");
          active -= 1;
          return "inner2-ok";
        }),
      ]);
      return `${first}+${second}`;
    });

    expect(result).toBe("leaf-ok+inner2-ok");
    expect(peak).toBe(1);
    expect(order).toEqual([
      "inner1:start",
      "leaf1",
      "inner1:end",
      "inner2:start",
      "inner2:end",
    ]);
  });

  it("routes escaped callbacks from a closed turn to the root queue so they never overlap a later turn", async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    let active = 0;
    let peak = 0;

    let triggerLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      triggerLate = resolve;
    });

    let latePromise!: Promise<string>;
    await queue.enqueue("SER-A", async () => {
      events.push("A:start");
      // Escaped promise continuation inherits turn A's AsyncLocalStorage context,
      // but triggers only after turn A has closed and turn B is running.
      latePromise = lateGate.then(() =>
        queue.enqueue("SER-A", async () => {
          active += 1;
          peak = Math.max(peak, active);
          events.push("late:start");
          events.push("late:end");
          active -= 1;
          return "late-ok";
        }),
      );
      events.push("A:end");
    });

    await queue.enqueue("SER-A", async () => {
      active += 1;
      peak = Math.max(peak, active);
      events.push("B:start");
      triggerLate();
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push("B:end");
      active -= 1;
    });

    expect(await latePromise).toBe("late-ok");
    expect(peak).toBe(1);
    expect(events).toEqual([
      "A:start",
      "A:end",
      "B:start",
      "B:end",
      "late:start",
      "late:end",
    ]);
  });

  it("continues processing subsequent tasks after an earlier task rejects", async () => {
    const queue = new SerialQueue();
    const failing = queue.enqueue("SER-A", async () => {
      throw new Error("boom");
    });
    const succeeding = queue.enqueue("SER-A", async () => "recovered");

    await expect(failing).rejects.toThrow("boom");
    expect(await succeeding).toBe("recovered");
  });

  it("allows controlled concurrent inner tasks between sequential barriers without overlapping outer turns", async () => {
    const queue = new SerialQueue();
    let inFlight = 0;
    let peak = 0;
    const events: string[] = [];

    let releaseBarrier!: () => void;
    let readyCount = 0;
    const allThreeEntered = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const turnA = queue.enqueue("SER-A", async () => {
      await queue.enqueue("SER-A", async () => {
        events.push("seq-before");
      });

      await Promise.all(
        [1, 2, 3].map((idx) =>
          queue.enqueue(
            "SER-A",
            async () => {
              inFlight += 1;
              peak = Math.max(peak, inFlight);
              events.push(`conc${idx}:start`);
              readyCount += 1;
              if (readyCount === 3) {
                releaseBarrier();
              }
              await allThreeEntered;
              events.push(`conc${idx}:end`);
              inFlight -= 1;
            },
            { concurrent: true },
          ),
        ),
      );

      await queue.enqueue("SER-A", async () => {
        expect(inFlight).toBe(0);
        events.push("seq-after");
      });
    });

    const turnB = queue.enqueue("SER-A", async () => {
      expect(inFlight).toBe(0);
      events.push("turnB");
    });

    await Promise.all([turnA, turnB]);
    expect(peak).toBe(3);
    expect(events[0]).toBe("seq-before");
    expect(events.slice(-2)).toEqual(["seq-after", "turnB"]);
  });
});

type ShellReply = {
  out: ReadableStreamDefaultController<Uint8Array>;
  err: ReadableStreamDefaultController<Uint8Array>;
  end: string;
  sync: string;
};

async function guardOutput(script: string) {
  const result = await mockGuardShell(script, (cmd) => ({
    stdout: cmd.includes("activities")
      ? "ACTIVITY MANAGER ACTIVITIES\n  mResumedActivity: ActivityRecord{abc u0 com.example.notes/.Main t1}\n  KeyguardController:\n    mKeyguardShowing=false\n"
      : "WINDOW MANAGER WINDOWS\n  Window #0 Window{abc u0 com.example.notes/.Main}:\n" +
        "    mOwnerUid=10123 package=com.example.notes\n    mViewVisibility=0x0 mHasSurface=true isOnScreen=true isVisible=true\n" +
        "    mAttrs={(0,0)(fillxfill) fl=0x81810100}\n  mCurrentFocus=Window{abc u0 com.example.notes/.Main}\n",
    stderr: "", exitCode: 0, truncated: false,
  }));
  return result.stdout;
}

function fakePersistent(first?: (reply: ShellReply) => void | Promise<void>, env?: NodeJS.ProcessEnv) {
  const scripts: string[] = [];
  const kill = vi.fn();
  const disconnected = Promise.withResolvers<void>();
  const spawn = vi.fn(async (command: string | readonly string[]) => {
    if (command[0] !== "sh") {
      const cmd = typeof command === "string" ? command : command.join(" ");
      return makeShellProcess({ stdout: makeChunkStream([cmd.includes("__PALMO_ACT_RC_") ? await guardOutput(cmd) : "isolated"]) });
    }
    let out!: ShellReply["out"];
    let err!: ShellReply["err"];
    const stdout = new ReadableStream<Uint8Array>({ start(c) { out = c; } });
    const stderr = new ReadableStream<Uint8Array>({ start(c) { err = c; } });
    const stdin = new WritableStream<Uint8Array>({
      write(bytes) {
        const script = new TextDecoder().decode(bytes);
        scripts.push(script);
        const nonce = /__PALMO_END_([a-f0-9]{32})=%d__/.exec(script)?.[1];
        if (!nonce || !script.includes("__PALMO_ERR_" + nonce + "__")) throw new Error("bad frame");
        const end = "\n__PALMO_END_" + nonce + "=17__\n";
        const sync = "\n__PALMO_ERR_" + nonce + "__\n";
        if (first && scripts.length === 1) return first({ out, err, end, sync });
        if (script.includes("__PALMO_ACT_RC_")) {
          return guardOutput(script).then((output) => {
            out.enqueue(encoder.encode(output + end.replace("=17", "=0")));
            err.enqueue(encoder.encode(sync));
          });
        }
        for (const byte of encoder.encode("ol\u00e1\n" + end)) out.enqueue(Uint8Array.of(byte));
        for (const byte of encoder.encode("warn" + sync)) err.enqueue(Uint8Array.of(byte));
      },
    });
    return {
      stdin, stdout, stderr, exited: new Promise<number>(() => undefined), kill,
    } as unknown as AdbShellProtocolProcess;
  });
  const session: AdbSessionLike = {
    disconnected: disconnected.promise,
    subprocess: { shellProtocol: { isSupported: true, spawn }, noneProtocol: { spawn: vi.fn() } },
    close: vi.fn(async () => undefined),
  };
  const transport = new TangoAdbTransport({
    ...(env !== undefined && { env }),
    client: { createAdb: async () => session, getDevices: vi.fn() },
  });
  return { transport, spawn, scripts, kill, disconnected };
}

describe("persistent shell", () => {
  it("reuses one persistent shell for nested pre- and post-flight strict guards", async () => {
    const { transport, spawn, scripts } = fakePersistent();
    try {
      const results = await transport.enqueue("S", async () => [
        await checkUiAccess(transport, "S", { mode: "strict" }),
        await checkUiAccess(transport, "S", { mode: "strict" }),
      ]);
      expect(results).toMatchObject([{ allowed: true }, { allowed: true }]);
      expect(spawn).toHaveBeenCalledOnce();
      expect(scripts).toHaveLength(2);
    } finally {
      await transport.close();
    }
  });

  it("isolates overlapping strict guards while the persistent shell is opening or busy", async () => {
    const { transport, spawn, scripts } = fakePersistent();
    try {
      const check = () => checkUiAccess(transport, "S", { mode: "strict" });
      await transport.enqueue("S", async () => {
        for (let i = 0; i < 2; i++) {
          expect(await Promise.all([check(), check()])).toMatchObject([{ allowed: true }, { allowed: true }]);
        }
      });
      expect(scripts).toHaveLength(2);
      expect(spawn).toHaveBeenCalledTimes(3);
      expect(spawn.mock.calls.filter(([cmd]) => cmd[0] === "sh")).toHaveLength(1);
    } finally {
      await transport.close();
    }
  });

  it.each(["off", "spawn failure"])("runs strict guard one-shot on %s", async (mode) => {
    const { transport, spawn, scripts } = fakePersistent(undefined, mode === "off" ? { PALMO_PERSISTENT_SHELL: "off" } : {});
    if (mode !== "off") spawn.mockRejectedValueOnce(new Error("no stdin"));
    try {
      const access = await checkUiAccess(transport, "S", { mode: "strict" });
      expect(access.allowed, access.message).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(mode === "off" ? 1 : 2);
      expect(scripts).toHaveLength(0);
    } finally {
      await transport.close();
    }
  });

  it.each(["timeout", "truncation"])("closes the guard channel without replay on %s", async (fault) => {
    const { transport, kill, spawn } = fakePersistent(({ out }) => {
      if (fault === "truncation") out.enqueue(new Uint8Array(8 * 1024 * 1024 + 256));
    });
    try {
      expect(await checkUiAccess(transport, "S", { mode: "strict", timeoutMs: fault === "timeout" ? 40 : 2000 }))
        .toMatchObject({ allowed: false, reason: "DUMP_PARSE_FAILED" });
      expect(kill).toHaveBeenCalledOnce();
      expect(spawn).toHaveBeenCalledOnce();
    } finally {
      await transport.close();
    }
  });

  beforeEach(() => { vi.stubEnv("PALMO_PERSISTENT_SHELL", undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("serializes, quotes and frames multiline commands with distinct nonces and a shared byte cap", async () => {
    const { transport, spawn, scripts } = fakePersistent();
    const results = await Promise.all([
      transport.shell("S", "printf 'a'\nexit 17 # comment", { maxOutputBytes: 9 }),
      transport.shell("S", ["echo", "second"]),
    ]);
    for (const result of results) {
      expect(result).toEqual({ stdout: "ol\u00e1\n", stderr: "warn", exitCode: 17, truncated: false });
    }
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[0]).toEqual(["sh"]);
    expect(scripts[0]).toContain("( eval 'printf '\\''a'\\''\nexit 17 # comment' ) </dev/null\n");
    expect(scripts[0]).toContain("=%d__\\n' \"$?\"\n");
    expect(scripts[0]).toContain("__\\n' >&2\n");
    expect(new Set(scripts.map((s) => /__PALMO_END_(\w+)=/.exec(s)?.[1])).size).toBe(2);
    await transport.close();
  });

  it("isolates concurrent and binary calls without disturbing an idle shell", async () => {
    const { transport, spawn, scripts } = fakePersistent();
    await transport.shell("S", "first");
    expect((await transport.shell("S", "parallel", { allowConcurrent: true })).stdout).toBe("isolated");
    expect((await transport.shellBinary("S", "binary")).stdout).toEqual(encoder.encode("isolated"));
    await transport.shell("S", "last");
    expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["sh"], ["parallel"], ["binary"]]);
    expect(scripts).toHaveLength(2);
    await transport.close();
  });

  it.each(["off", "0", "FaLsE"])("respects PALMO_PERSISTENT_SHELL=%s", async (value) => {
    vi.stubEnv("PALMO_PERSISTENT_SHELL", value);
    try {
      const { transport, spawn } = fakePersistent();
      await transport.shell("S", "once");
      expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["once"]]);
      await transport.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("isolates injected shell settings from process.env", async () => {
    const disabled = fakePersistent(undefined, { PALMO_PERSISTENT_SHELL: " Off " });
    vi.stubEnv("PALMO_PERSISTENT_SHELL", "off");
    const enabled = fakePersistent(undefined, {});
    await disabled.transport.shell("S", "once");
    await enabled.transport.shell("S", "persistent");
    expect(disabled.spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["once"]]);
    expect(enabled.spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["sh"]]);
    await Promise.all([disabled.transport.close(), enabled.transport.close()]);
  });

  it.each(["spawn", "missing stdin", "closed stdin"])("falls back before delivery on %s", async (mode) => {
    const { transport, spawn } = fakePersistent();
    spawn.mockImplementationOnce(async () => {
      if (mode === "spawn") throw new Error("unsupported");
      const proc = makeShellProcess({ exited: new Promise(() => undefined) });
      if (mode === "closed stdin") await proc.stdin.close();
      else Reflect.deleteProperty(proc, "stdin");
      return proc;
    });
    expect((await transport.shell("S", "once")).stdout).toBe("isolated");
    expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["sh"], ["once"]]);
    await transport.close();
  });

  it("prioritizes a deadline expiring during truncation cleanup", async () => {
    vi.useFakeTimers();
    try {
      const { transport, kill } = fakePersistent(({ out }) => out.enqueue(encoder.encode("123456")));
      kill.mockImplementationOnce(() => { vi.advanceTimersByTime(50); });
      await expect(transport.shell("S", "echo test", { timeoutMs: 50, maxOutputBytes: 5 }))
        .rejects.toMatchObject({ code: "SHELL_TIMEOUT" });
      expect(kill).toHaveBeenCalledTimes(1);
      await transport.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["EOF", "write", "duplicate out", "duplicate err", "split duplicate", "trailing", "invalid", "missing",
    "timeout", "blocked write", "truncated"])("discards on %s without replay", async (mode) => {
    vi.useFakeTimers();
    try {
      const { transport, spawn, scripts, kill } = fakePersistent(({ out, err, end, sync }) => {
        switch (mode) {
          case "EOF": return out.close();
          case "write": throw makeConnectionRefusedError();
          case "timeout": return;
          case "missing": return out.enqueue(encoder.encode(end));
          case "truncated": return out.enqueue(encoder.encode("123456"));
          case "blocked write":
            out.enqueue(encoder.encode(end));
            err.enqueue(encoder.encode(sync));
            return new Promise<void>(() => undefined);
          case "split duplicate":
            out.enqueue(encoder.encode(end));
            err.enqueue(encoder.encode(sync));
            return out.enqueue(encoder.encode(end));
          case "duplicate out": return out.enqueue(encoder.encode(end + end));
          case "duplicate err": return err.enqueue(encoder.encode(sync + sync));
          case "trailing": return err.enqueue(encoder.encode(sync + "extra"));
          case "invalid": return out.enqueue(encoder.encode(end.replace("=17", "=999")));
        }
      });
      const call = transport.shell("S", "input tap 1 2", { timeoutMs: 50, maxOutputBytes: 5 });
      const timeout = ["timeout", "missing", "blocked write"].includes(mode);
      const check = mode === "truncated"
        ? expect(call).resolves.toEqual({ stdout: "12345", stderr: "", truncated: true, exitCode: null })
        : expect(call).rejects.toMatchObject(timeout
          ? { code: "SHELL_TIMEOUT", retryable: true, message: 'Shell command timed out after 50ms on device "S".' }
          : { code: "ADB_COMMAND_FAILED", retryable: false });
      await vi.advanceTimersByTimeAsync(timeout ? 50 : 0);
      await check;
      expect(kill).toHaveBeenCalledTimes(1);
      expect(scripts).toHaveLength(1);
      expect(scripts[0]).toContain("input tap 1 2");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect((await transport.shell("S", "next")).stdout).toBe("ol\u00e1\n");
      expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual([["sh"], ["sh"]]);
      expect(scripts).toHaveLength(2);
      expect(scripts[1]).toContain("next");
      await transport.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an in-flight command immediately on close", async () => {
    const started = Promise.withResolvers<void>();
    const { transport, kill, spawn } = fakePersistent(() => started.resolve());
    const check = expect(transport.shell("S", "wait")).rejects.toMatchObject({
      code: "ADB_COMMAND_FAILED", retryable: false,
    });
    await started.promise;
    await transport.close();
    await check;
    expect(kill).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("clears idle timers on expiry, session disconnect and close", async () => {
    vi.useFakeTimers();
    try {
      const { transport, kill, disconnected } = fakePersistent();
      await transport.shell("S", "one");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(kill).toHaveBeenCalledTimes(1);
      await transport.shell("S", "two");
      disconnected.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(kill).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      const another = fakePersistent();
      await another.transport.shell("S", "three");
      await another.transport.close();
      expect(another.kill).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TangoAdbTransport", () => {
  it("requests all device states including offline and maps transportId safely to string", async () => {
    const getDevices = vi.fn(async () => [
      makeServerDevice("DEV1", "device", 11n),
      makeServerDevice("DEV2", "offline", 12n),
      makeServerDevice("DEV3", "unauthorized", 13n),
    ]);

    const client: AdbServerClientLike = {
      getDevices,
      createAdb: vi.fn(),
    };

    const transport = new TangoAdbTransport({ client });
    const devices = await transport.listDevices();

    expect(getDevices).toHaveBeenCalledWith(["device", "unauthorized", "offline"]);
    expect(devices).toEqual([
      {
        serial: "DEV1",
        state: "device",
        model: "TestModel",
        product: "test_prod",
        device: "test_dev",
        transportId: "11",
      },
      {
        serial: "DEV2",
        state: "offline",
        model: "TestModel",
        product: "test_prod",
        device: "test_dev",
        transportId: "12",
      },
      {
        serial: "DEV3",
        state: "unauthorized",
        model: "TestModel",
        product: "test_prod",
        device: "test_dev",
        transportId: "13",
      },
    ]);
  });

  it("uses the injected PALMO_ADB_PATH instead of the host path for bootstrap", async () => {
    vi.stubEnv("PALMO_ADB_PATH", "host-adb");
    try {
      const getDevices = vi.fn(async () => []).mockRejectedValueOnce(makeConnectionRefusedError());
      const startServer = vi.fn(async () => undefined);
      const transport = new TangoAdbTransport({
        env: { PALMO_ADB_PATH: "  injected-adb  " },
        client: { getDevices, createAdb: vi.fn() },
        startServer,
      });
      await transport.listDevices();
      expect(startServer).toHaveBeenCalledWith("injected-adb", expect.any(Number));
      await transport.close();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("bootstraps ADB server once on ECONNREFUSED and retries cleanly", async () => {
    let attempts = 0;
    const getDevices = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw makeConnectionRefusedError();
      }
      return [makeServerDevice("BOOT1", "device", 7n)];
    });
    const startServer = vi.fn(async () => undefined);

    const transport = new TangoAdbTransport({
      adbPath: "C:\\tools\\adb.exe",
      bootstrapTimeoutMs: 5_000,
      client: { getDevices, createAdb: vi.fn() },
      startServer,
    });

    const devices = await transport.listDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.serial).toBe("BOOT1");
    expect(startServer).toHaveBeenCalledTimes(1);
    expect(startServer).toHaveBeenCalledWith("C:\\tools\\adb.exe", 5_000);
    expect(getDevices).toHaveBeenCalledTimes(2);
  });

  it("throws retryable ADB_UNAVAILABLE when bootstrap fails or reconnect still refuses", async () => {
    const startServerFail = vi.fn(async () => {
      throw new Error("spawn adb ENOENT");
    });

    const transport1 = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => {
          throw makeConnectionRefusedError();
        }),
        createAdb: vi.fn(),
      },
      startServer: startServerFail,
    });

    await expect(transport1.listDevices()).rejects.toMatchObject({
      code: "ADB_UNAVAILABLE",
      retryable: true,
    });

    const startServerOk = vi.fn(async () => undefined);
    const transport2 = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => {
          throw makeConnectionRefusedError();
        }),
        createAdb: vi.fn(),
      },
      startServer: startServerOk,
    });

    await expect(transport2.listDevices()).rejects.toMatchObject({
      code: "ADB_UNAVAILABLE",
      retryable: true,
    });
    expect(startServerOk).toHaveBeenCalledTimes(1);
  });

  it("executes shell commands via shellProtocol with verbatim single-element argv and serializes per device", async () => {
    const observedCommands: (string | readonly string[])[] = [];
    const timeline: string[] = [];
    const closeSpy = vi.fn(async () => undefined);

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command) => {
            observedCommands.push(command);
            const cmdText = Array.isArray(command) ? command.join(" ") : command;
            timeline.push(`start:${cmdText}`);
            return makeShellProcess({
              stdout: makeChunkStream([`out:${cmdText}`], 15),
              stderr: makeChunkStream(["warn"], 5),
              exited: new Promise<number>((resolve) => {
                setTimeout(() => {
                  timeline.push(`end:${cmdText}`);
                  resolve(0);
                }, 20);
              }),
            });
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: closeSpy,
    };

    const transport = new TangoAdbTransport({
      persistentShell: false, // Exercise the one-shot process contract.
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("S1")]),
        createAdb: vi.fn(async () => session),
      },
    });

    const [r1, r2] = await Promise.all([
      transport.shell("S1", ["echo", "hello 'world'"]),
      transport.shell("S1", ["echo", "second"]),
    ]);

    expect(r1).toEqual({
      stdout: "out:'echo' 'hello '\\''world'\\'''",
      stderr: "warn",
      exitCode: 0,
      truncated: false,
    });
    expect(r2.exitCode).toBe(0);
    expect(observedCommands[0]).toEqual(["'echo' 'hello '\\''world'\\'''"]);
    expect(timeline).toEqual([
      "start:'echo' 'hello '\\''world'\\'''",
      "end:'echo' 'hello '\\''world'\\'''",
      "start:'echo' 'second'",
      "end:'echo' 'second'",
    ]);

    await transport.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back to noneProtocol when shellProtocol is unavailable", async () => {
    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: undefined,
        noneProtocol: {
          spawn: vi.fn(async () =>
            makeNoneProcess({
              output: makeChunkStream(["legacy-output\n"]),
            }),
          ),
        },
      },
      close: async () => undefined,
    };

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("LEGACY")]),
        createAdb: vi.fn(async () => session),
      },
    });

    const res = await transport.shell("LEGACY", ["uname", "-a"]);
    expect(res).toEqual({
      stdout: "legacy-output\n",
      stderr: "",
      exitCode: null,
      truncated: false,
    });
  });

  it("enforces timeoutMs and kills hung shell commands with SHELL_TIMEOUT", async () => {
    const killSpy = vi.fn();
    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () =>
            makeShellProcess({
              stdout: makeHangingStream(),
              stderr: makeHangingStream(),
              exited: new Promise<number>(() => undefined),
              kill: killSpy,
            }),
          ),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: async () => undefined,
    };

    const transport = new TangoAdbTransport({
      persistentShell: false, // Exercise the one-shot process contract.
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("HANG")]),
        createAdb: vi.fn(async () => session),
      },
    });

    await expect(
      transport.shell("HANG", ["sleep", "60"], { timeoutMs: 40 }),
    ).rejects.toMatchObject({
      code: "SHELL_TIMEOUT",
      retryable: true,
    });
    expect(killSpy).toHaveBeenCalledTimes(1);
  });

  it("truncates oversized output safely at maxOutputBytes without false positives at exact boundary", async () => {
    const killSpy = vi.fn();
    let call = 0;

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () => {
            call += 1;
            if (call === 1) {
              return makeShellProcess({
                stdout: makeChunkStream(["0123456789", "ABCDEFGHIJ"]),
                stderr: makeChunkStream([]),
                exited: new Promise<number>(() => undefined),
                kill: killSpy,
              });
            }
            return makeShellProcess({
              stdout: makeChunkStream(["0123456789"]),
              stderr: makeChunkStream([]),
              exited: Promise.resolve(0),
            });
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: async () => undefined,
    };

    const transport = new TangoAdbTransport({
      persistentShell: false, // Exercise the one-shot process contract.
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("CAP")]),
        createAdb: vi.fn(async () => session),
      },
    });

    const truncatedRes = await transport.shell("CAP", ["dumpsys"], { maxOutputBytes: 12 });
    expect(truncatedRes.truncated).toBe(true);
    expect(truncatedRes.stdout).toBe("0123456789AB");
    expect(killSpy).toHaveBeenCalledTimes(1);

    const exactRes = await transport.shell("CAP", ["echo", "exact"], { maxOutputBytes: 10 });
    expect(exactRes.truncated).toBe(false);
    expect(exactRes.stdout).toBe("0123456789");
    expect(exactRes.exitCode).toBe(0);
  });

  it("enforces timeoutMs during createAdb session open, closes late sessions, and unblocks queue", async () => {
    const lateCloseSpy = vi.fn(async () => undefined);
    const fastSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async () =>
            makeShellProcess({
              stdout: makeChunkStream(["recovered\n"]),
              exited: Promise.resolve(0),
            }),
          ),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: async () => undefined,
    };

    let calls = 0;
    const createAdb = vi.fn(async (): Promise<AdbSessionLike> => {
      calls += 1;
      if (calls === 1) {
        return new Promise<AdbSessionLike>((resolve) => {
          setTimeout(() => {
            resolve({
              disconnected: new Promise<void>(() => undefined),
              subprocess: {
                shellProtocol: { isSupported: true, spawn: vi.fn() },
                noneProtocol: { spawn: vi.fn() },
              },
              close: lateCloseSpy,
            });
          }, 70);
        });
      }
      return fastSession;
    });

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("SLOW_OPEN")]),
        createAdb,
      },
    });

    vi.useFakeTimers();
    try {
      const slowPromise = transport.shell("SLOW_OPEN", ["echo", "hi"], { timeoutMs: 20 });
      const slowAssertion = expect(slowPromise).rejects.toMatchObject({
        code: "SHELL_TIMEOUT",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(20);
      await slowAssertion;
      expect(lateCloseSpy).not.toHaveBeenCalled();

      // Queue must not remain blocked and next command should succeed with a fresh session.
      const nextRes = await transport.shell("SLOW_OPEN", ["echo", "after"]);
      expect(nextRes.stdout).toBe("recovered\n");

      // Advance past late createAdb resolution (70ms total) and verify abandoned session was closed.
      await vi.advanceTimersByTimeAsync(50);
      expect(lateCloseSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams many tiny chunks cleanly with O(1) abort listeners", async () => {
    const tinyChunks = Array.from({ length: 2_500 }, () => "x");
    const addListenerSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const removeListenerSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");

    try {
      const session: AdbSessionLike = {
        disconnected: new Promise<void>(() => undefined),
        subprocess: {
          shellProtocol: {
            isSupported: true,
            spawn: vi.fn(async () =>
              makeShellProcess({
                stdout: makeChunkStream(tinyChunks),
                stderr: makeChunkStream([]),
                exited: Promise.resolve(0),
              }),
            ),
          },
          noneProtocol: { spawn: vi.fn() },
        },
        close: async () => undefined,
      };

      const transport = new TangoAdbTransport({
        persistentShell: false, // Exercise the one-shot process contract.
        client: {
          getDevices: vi.fn(async () => [makeServerDevice("MANY_CHUNKS")]),
          createAdb: vi.fn(async () => session),
        },
      });

      const res = await transport.shell("MANY_CHUNKS", ["cat", "/proc/meminfo"], {
        maxOutputBytes: 4_096,
      });
      expect(res.truncated).toBe(false);
      expect(res.stdout.length).toBe(2_500);
      expect(res.exitCode).toBe(0);
      // Constant listeners (createAdb + spawn + kill + stdout + stderr + exited), never O(chunks).
      expect(addListenerSpy.mock.calls.length).toBeLessThanOrEqual(8);
      expect(removeListenerSpy.mock.calls.length).toBe(addListenerSpy.mock.calls.length);
    } finally {
      addListenerSpy.mockRestore();
      removeListenerSpy.mockRestore();
    }
  });

  it("parses getprop single and multi-key responses including multiline values", async () => {
    const parsed = parseGetPropOutput(
      [
        "[ro.product.model]: [SM-S928B]",
        "[ro.product.manufacturer]: [samsung]",
        "[ro.empty.prop]: []",
        "[ro.multiline]: [line1",
        "line2]",
      ].join("\n"),
    );

    expect(parsed).toEqual({
      "ro.product.model": "SM-S928B",
      "ro.product.manufacturer": "samsung",
      "ro.empty.prop": "",
      "ro.multiline": "line1\nline2",
    });

    const spawn = vi.fn(async (command: string | readonly string[]) => {
      const cmd = Array.isArray(command) ? command.join(" ") : command;
      if (cmd === "'getprop' 'ro.product.model'") {
        return makeShellProcess({
          stdout: makeChunkStream(["Pixel 9\n"]),
        });
      }
      return makeShellProcess({
        stdout: makeChunkStream([
          "[ro.product.model]: [Pixel 9]\n[ro.product.manufacturer]: [Google]\n",
        ]),
      });
    });

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: { isSupported: true, spawn },
        noneProtocol: { spawn: vi.fn() },
      },
      close: async () => undefined,
    };

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("PIX")]),
        createAdb: vi.fn(async () => session),
      },
    });

    expect(await transport.getDeviceProps("PIX", ["ro.product.model"])).toEqual({
      "ro.product.model": "Pixel 9",
    });
    expect(
      await transport.getDeviceProps("PIX", [
        "ro.product.model",
        "ro.product.manufacturer",
        "ro.missing",
      ]),
    ).toEqual({
      "ro.product.model": "Pixel 9",
      "ro.product.manufacturer": "Google",
      "ro.missing": "",
    });
    await expect(transport.getDeviceProps("PIX", ["bad;key"])).rejects.toBeInstanceOf(PalmoError);
  });

  it("runs allowConcurrent shell calls in parallel inside an enqueued turn while coalescing cold createAdb to a single session", async () => {
    let activeSpawns = 0;
    let peakSpawns = 0;
    let entered = 0;
    let releaseAll!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      releaseAll = resolve;
    });
    const sessionCloseSpy = vi.fn(async () => undefined);

    const session: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: {
          isSupported: true,
          spawn: vi.fn(async (command) => {
            const cmd = Array.isArray(command) ? command.join(" ") : command;
            activeSpawns += 1;
            peakSpawns = Math.max(peakSpawns, activeSpawns);
            entered += 1;
            if (entered === 3) {
              releaseAll();
            }
            return makeShellProcess({
              stdout: makeChunkStream([`ok:${cmd}`]),
              exited: allEntered.then(() => {
                activeSpawns -= 1;
                return 0;
              }),
            });
          }),
        },
        noneProtocol: { spawn: vi.fn() },
      },
      close: sessionCloseSpy,
    };

    const createAdbSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return session;
    });

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("CONC-1")]),
        createAdb: createAdbSpy,
      },
    });

    const results = await transport.enqueue("CONC-1", () =>
      Promise.all([
        transport.shell("CONC-1", ["dumpsys", "activity", "activities"], { allowConcurrent: true }),
        transport.shell("CONC-1", ["dumpsys", "window", "windows"], { allowConcurrent: true }),
        transport.shell("CONC-1", ["rm", "-f", "/data/local/tmp/t.xml"], { allowConcurrent: true }),
      ]),
    );

    expect(createAdbSpy).toHaveBeenCalledTimes(1);
    expect(peakSpawns).toBe(3);
    expect(results.every((r) => r.exitCode === 0)).toBe(true);

    await transport.close();
    expect(sessionCloseSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects pending concurrent callers and closes late session without calling spawn if transport.close() runs during createAdb", async () => {
    const spawnSpy = vi.fn();
    const lateCloseSpy = vi.fn(async () => undefined);
    let resolveCreateAdb!: (session: AdbSessionLike) => void;
    let createStartedResolve!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      createStartedResolve = resolve;
    });

    const lateSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: { isSupported: true, spawn: spawnSpy },
        noneProtocol: { spawn: vi.fn() },
      },
      close: lateCloseSpy,
    };

    const transport = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("CLOSE-RACE")]),
        createAdb: vi.fn(
          () =>
            new Promise<AdbSessionLike>((resolve) => {
              resolveCreateAdb = resolve;
              createStartedResolve();
            }),
        ),
      },
    });

    const p1 = transport.shell("CLOSE-RACE", ["dumpsys", "activity", "activities"], {
      allowConcurrent: true,
    });
    const p2 = transport.shell("CLOSE-RACE", ["dumpsys", "window", "windows"], {
      allowConcurrent: true,
    });

    await createStarted;
    await transport.close();

    // Pending callers must reject immediately with ADB_UNAVAILABLE (never receive the abandoned session)
    await expect(p1).rejects.toMatchObject({ code: "ADB_UNAVAILABLE", retryable: false });
    await expect(p2).rejects.toMatchObject({ code: "ADB_UNAVAILABLE", retryable: false });

    // Late createAdb resolution closes the session immediately and never invokes spawn
    resolveCreateAdb(lateSession);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lateCloseSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).not.toHaveBeenCalled();

    // Microtask race: createAdb resolves, then await Promise.resolve(), then transport.close()
    // runs BEFORE callers resume from await #getOrCreateSession -> must still reject with ADB_UNAVAILABLE and never spawn!
    const spawnSpy2 = vi.fn();
    const closeSpy2 = vi.fn(async () => undefined);
    let resolveCreateAdb2!: (session: AdbSessionLike) => void;
    let createStartedResolve2!: () => void;
    const createStarted2 = new Promise<void>((resolve) => {
      createStartedResolve2 = resolve;
    });
    const racedSession: AdbSessionLike = {
      disconnected: new Promise<void>(() => undefined),
      subprocess: {
        shellProtocol: { isSupported: true, spawn: spawnSpy2 },
        noneProtocol: { spawn: vi.fn() },
      },
      close: closeSpy2,
    };
    const transport2 = new TangoAdbTransport({
      client: {
        getDevices: vi.fn(async () => [makeServerDevice("MICROTASK-RACE")]),
        createAdb: vi.fn(
          () =>
            new Promise<AdbSessionLike>((resolve) => {
              resolveCreateAdb2 = resolve;
              createStartedResolve2();
            }),
        ),
      },
    });

    const r1 = transport2.shell("MICROTASK-RACE", ["dumpsys", "activity", "activities"], {
      allowConcurrent: true,
    });
    const r2 = transport2.shell("MICROTASK-RACE", ["dumpsys", "window", "windows"], {
      allowConcurrent: true,
    });
    await createStarted2;
    resolveCreateAdb2(racedSession);
    await Promise.resolve();
    await transport2.close();

    await expect(r1).rejects.toMatchObject({ code: "ADB_UNAVAILABLE", retryable: false });
    await expect(r2).rejects.toMatchObject({ code: "ADB_UNAVAILABLE", retryable: false });
    expect(closeSpy2).toHaveBeenCalledTimes(1);
    expect(spawnSpy2).not.toHaveBeenCalled();
  });

  it("times out listDevices cleanly and closes sockets when ADB daemon accepts and hangs (Audit 2B B2)", async () => {
    expect(() => new TangoAdbTransport({ listDevicesTimeoutMs: 0 })).toThrowError(
      /listDevicesTimeoutMs/,
    );

    const startHangingServer = async (sendOkay: boolean) => {
      const sockets: Socket[] = [];
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      const server = createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => undefined);
        socket.once("close", () => resolveClosed());
        if (sendOkay) {
          socket.on("data", () => {
            socket.write("OKAY");
            socket.removeAllListeners("data");
            socket.resume();
          });
        } else {
          socket.resume();
        }
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const { port } = server.address() as AddressInfo;
      return {
        port,
        closedPromise,
        close: async () => {
          for (const s of sockets) {
            s.destroy();
          }
          await new Promise<void>((resolve) => server.close(() => resolve()));
        },
      };
    };

    // 1. Accepts TCP and never replies to host:devices-l
    const silentServer = await startHangingServer(false);
    try {
      const transport = new TangoAdbTransport({
        host: "127.0.0.1",
        port: silentServer.port,
        listDevicesTimeoutMs: 30,
      });
      await expect(transport.listDevices()).rejects.toMatchObject({
        code: "ADB_TIMEOUT",
        retryable: true,
      });
      await silentServer.closedPromise;
    } finally {
      await silentServer.close();
    }

    // 2. Accepts TCP, replies OKAY, then hangs before sending device list payload
    const okayHangServer = await startHangingServer(true);
    try {
      const transport = new TangoAdbTransport({
        host: "127.0.0.1",
        port: okayHangServer.port,
        listDevicesTimeoutMs: 30,
      });
      await expect(transport.listDevices()).rejects.toMatchObject({
        code: "ADB_TIMEOUT",
        retryable: true,
      });
      await okayHangServer.closedPromise;
    } finally {
      await okayHangServer.close();
    }

    // 3. Injected client.getDevices hang times out via fake timers
    vi.useFakeTimers();
    try {
      const mockTransport = new TangoAdbTransport({
        listDevicesTimeoutMs: 25,
        client: {
          getDevices: vi.fn(() => new Promise<AdbServerClient.Device[]>(() => undefined)),
          createAdb: vi.fn(),
        },
      });
      const pending = mockTransport.listDevices();
      const assertion = expect(pending).rejects.toMatchObject({
        code: "ADB_TIMEOUT",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(25);
      await assertion;

      // 4. Custom connector ignoring AbortSignal still closes late connection after timeout
      const lateClose = vi.fn(async () => undefined);
      const lateConnector: AdbServerClient.ServerConnector = {
        connect: vi.fn(
          () =>
            new Promise((resolve) => {
              setTimeout(() => {
                resolve({
                  readable: new ReadableStream<Uint8Array>(),
                  writable: new WritableStream<Uint8Array>(),
                  closed: new Promise<void>(() => undefined),
                  close: lateClose,
                });
              }, 80);
            }),
        ),
        addReverseTunnel: vi.fn(),
        removeReverseTunnel: vi.fn(),
        clearReverseTunnels: vi.fn(),
      };
      const connectorTransport = new TangoAdbTransport({
        listDevicesTimeoutMs: 25,
        connector: lateConnector,
      });
      const pendingConn = connectorTransport.listDevices();
      const connAssertion = expect(pendingConn).rejects.toMatchObject({
        code: "ADB_TIMEOUT",
        retryable: true,
      });
      await vi.advanceTimersByTimeAsync(25);
      await connAssertion;
      await vi.advanceTimersByTimeAsync(60);
      expect(lateClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
