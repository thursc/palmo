import { PalmoError } from "../../types.js";
import type { UiDaemonProcessLike } from "./types.js";

function protocolError(message: string): PalmoError {
  return new PalmoError({ code: "UI_DAEMON_PROTOCOL_ERROR", message, retryable: true });
}

export class NdjsonLineReader {
  readonly #reader: ReturnType<UiDaemonProcessLike["stdout"]["getReader"]>;
  readonly #maxLineBytes: number;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });
  #remaining: Uint8Array = new Uint8Array(0);
  #line = new Uint8Array(0);

  constructor(stream: UiDaemonProcessLike["stdout"], maxLineBytes: number) {
    this.#reader = stream.getReader();
    this.#maxLineBytes = maxLineBytes;
  }

  async readLine(): Promise<string | null> {
    let length = 0;
    while (true) {
      if (this.#remaining.length === 0) {
        const { done, value } = await this.#reader.read();
        if (done) {
          if (length !== 0) throw protocolError("UI daemon NDJSON line ended without LF.");
          return null;
        }
        if (!value?.length) continue;
        this.#remaining = value;
      }

      // Scan only new bytes. Reserve one extra byte for a CR split from its LF.
      const chunk = this.#remaining;
      const lf = chunk.indexOf(0x0a);
      const end = lf < 0 ? chunk.length : lf;
      const needed = length + end;
      const last = end ? chunk[end - 1] : this.#line[length - 1];
      const payloadBytes = needed - (last === 0x0d ? 1 : 0);
      if (payloadBytes > this.#maxLineBytes) {
        throw protocolError(`UI daemon NDJSON line exceeded ${this.#maxLineBytes}-byte limit.`);
      }
      if (needed > this.#line.length) {
        const capacity = Math.max(needed, this.#line.length * 2, 1024);
        const grown = new Uint8Array(Math.min(this.#maxLineBytes + 1, capacity));
        grown.set(this.#line.subarray(0, length));
        this.#line = grown;
      }
      this.#line.set(chunk.subarray(0, end), length);
      length = needed;
      this.#remaining = chunk.subarray(end + 1);
      if (lf < 0) continue;
      try {
        return this.#decoder.decode(this.#line.subarray(0, payloadBytes));
      } catch {
        throw protocolError("UI daemon emitted invalid UTF-8.");
      }
    }
  }

  async cancel(): Promise<void> {
    this.#remaining = new Uint8Array(0);
    this.#line = new Uint8Array(0);
    try {
      await this.#reader.cancel();
    } finally {
      this.#reader.releaseLock();
    }
  }
}
