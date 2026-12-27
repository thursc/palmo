import { randomBytes } from "node:crypto";
import type { AdbShellProtocolProcess } from "@yume-chan/adb";
import { PalmoError } from "../../types.js";
import { escapePosixArg } from "../escape.js";
import type { ShellExecResult } from "./types.js";
import type { ByteReadableStreamLike, OutputBudget } from "./streams.js";

// Keep only a possible partial delimiter out of the shared byte budget.
class ShellFrame {
  readonly #prefix: Buffer;
  readonly #stdout: boolean;
  readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  #pending = Buffer.alloc(0);
  #text = "";
  status: number | undefined;

  constructor(nonce: string, stdout: boolean) {
    this.#stdout = stdout;
    this.#prefix = Buffer.from(stdout ? "\n__PALMO_END_" + nonce + "=" : "\n__PALMO_ERR_" + nonce + "__\n");
  }

  push(chunk: Uint8Array, budget: OutputBudget): void {
    if (this.status !== undefined) throw new Error("Trailing shell output");
    const data = Buffer.concat([this.#pending, chunk]);
    const start = data.indexOf(this.#prefix);
    let end = start;
    if (start < 0) {
      const newline = data.lastIndexOf(10);
      const partial = newline >= 0 && this.#prefix
        .subarray(0, data.length - newline)
        .equals(data.subarray(newline));
      end = partial ? newline : data.length;
    } else {
      if (start !== data.lastIndexOf(this.#prefix)) throw new Error("Duplicate shell marker");
      const tail = data.subarray(start + this.#prefix.length).toString("latin1");
      if (!this.#stdout) {
        if (tail !== "") throw new Error("Trailing stderr");
        this.status = 0;
      } else if (/^(0|[1-9][0-9]{0,2})__\n$/.test(tail) && Number(tail.slice(0, -3)) <= 255) {
        this.status = Number(tail.slice(0, -3));
      } else if (!/^(?:[0-9]{1,3}_{0,2})?$/.test(tail)) {
        throw new Error("Invalid shell status");
      }
    }
    this.#pending = Buffer.from(data.subarray(end));
    const count = Math.min(end, budget.remaining);
    this.#text += this.#decoder.decode(data.subarray(0, count), { stream: true });
    budget.remaining -= count;
    if (count < end) {
      budget.truncated = true;
      budget.onLimitReached();
    }
  }

  finish(): string {
    return this.#text + this.#decoder.decode();
  }
}

export class PersistentShell {
  readonly #proc: AdbShellProtocolProcess;
  readonly #writer;
  readonly #remove: () => void;
  #idle: NodeJS.Timeout | undefined;
  #closed = false;
  #receive: ((stdout: boolean, data: Uint8Array) => void) | undefined;
  #fail: (() => void) | undefined;

  constructor(proc: AdbShellProtocolProcess, remove: () => void) {
    this.#proc = proc;
    this.#remove = remove;
    this.#writer = proc.stdin.getWriter();
    void this.#writer.closed.then(this.close, this.close);
    void proc.exited.then(this.close, this.close);
    void this.#pump(proc.stdout, true).then(this.close, this.close);
    void this.#pump(proc.stderr, false).then(this.close, this.close);
  }

  // Keep draining both pipes even between calls. Unsolicited bytes poison the channel.
  async #pump(stream: ByteReadableStreamLike, stdout: boolean): Promise<void> {
    const reader = stream.getReader();
    try {
      while (!this.#closed) {
        const chunk = await reader.read();
        if (chunk.done || !this.#receive) return;
        this.#receive(stdout, chunk.value);
      }
    } finally {
      this.close();
      reader.releaseLock();
    }
  }

  readonly close = (): void => {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#idle);
    this.#remove();
    this.#fail?.();
    this.#writer.releaseLock();
    void Promise.allSettled([this.#proc.kill()]);
  };

  async run(command: string, maxOutputBytes: number, signal: AbortSignal): Promise<ShellExecResult | undefined> {
    clearTimeout(this.#idle);
    // Let already-closed writer/exited notifications run before committing to a write.
    await Promise.resolve();
    if (this.#closed || signal.aborted) return undefined;
    const nonce = randomBytes(16).toString("hex");
    // Truncation closes this channel only. The signal remains reserved for the deadline.
    const budget: OutputBudget = { remaining: maxOutputBytes, truncated: false, onLimitReached: this.close };
    const out = new ShellFrame(nonce, true);
    const err = new ShellFrame(nonce, false);
    // Parse user syntax only inside the child, with no access to protocol stdin.
    const script = "( eval " + escapePosixArg(command) + " ) </dev/null\n" +
      "printf '\\n__PALMO_END_" + nonce + "=%d__\\n' \"$?\"\n" +
      "printf '\\n__PALMO_ERR_" + nonce + "__\\n' >&2\n";
    const frames = Promise.withResolvers<void>();
    let written = false;
    const complete = (): void => {
      if (written && out.status !== undefined && err.status !== undefined) frames.resolve();
    };
    this.#fail = () => frames.reject(new Error("Shell closed"));
    this.#receive = (stdout, data) => {
      (stdout ? out : err).push(data, budget);
      complete();
    };
    signal.addEventListener("abort", this.close, { once: true });
    try {
      // Even a failed write may have delivered the command. Never surface a
      // network cause to the bootstrap retry path beyond this point.
      void this.#writer.write(Buffer.from(script)).then(() => {
        written = true;
        complete();
      }, frames.reject);
      await frames.promise;
      // Give both pumps a turn to reject bytes already queued behind either marker.
      await Promise.resolve();
      if (this.#closed) throw new Error("Shell exited");
      this.#idle = setTimeout(this.close, 30_000);
      this.#idle.unref();
    } catch {
      this.close();
      // A deadline may expire while closing an oversized response.
      signal.throwIfAborted();
      if (!budget.truncated) {
        throw new PalmoError({
          code: "ADB_COMMAND_FAILED",
          message: "Persistent shell lost synchronization. Command outcome unknown.",
          retryable: false,
        });
      }
    } finally {
      signal.removeEventListener("abort", this.close);
      this.#receive = undefined;
      this.#fail = undefined;
    }
    return {
      stdout: out.finish(),
      stderr: err.finish(),
      exitCode: budget.truncated ? null : (out.status ?? null),
      truncated: budget.truncated,
    };
  }
}
