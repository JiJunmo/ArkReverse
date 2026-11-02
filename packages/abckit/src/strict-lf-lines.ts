import { EventEmitter } from "node:events";
import type { Readable } from "node:stream";

/** Frames NDJSON on byte 0x0a only; U+2028/U+2029 remain valid JSON string data. */
export class StrictLfLineReader extends EventEmitter {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private closed = false;

  constructor(private readonly stream: Readable, private readonly maximumLineBytes = 32 * 1024 * 1024) {
    super();
    if (!Number.isSafeInteger(maximumLineBytes) || maximumLineBytes < 1) {
      throw new Error("maximumLineBytes must be a positive safe integer");
    }
    stream.on("data", this.onData);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.off("data", this.onData);
    this.buffer = Buffer.alloc(0);
    this.removeAllListeners();
  }

  private readonly onData = (chunk: Buffer | Uint8Array): void => {
    if (this.closed) return;
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    let newline = this.buffer.indexOf(0x0a);
    while (newline >= 0) {
      if (newline > this.maximumLineBytes) {
        this.fail(new Error(`NDJSON line exceeds ${this.maximumLineBytes} bytes`)); return;
      }
      const line = this.buffer.subarray(0, newline).toString("utf8");
      this.buffer = this.buffer.subarray(newline + 1);
      this.emit("line", line);
      newline = this.buffer.indexOf(0x0a);
    }
    if (this.buffer.length > this.maximumLineBytes) this.fail(
      new Error(`NDJSON line exceeds ${this.maximumLineBytes} bytes`));
  };

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stream.off("data", this.onData);
    this.buffer = Buffer.alloc(0);
    this.emit("lineError", error);
  }
}
