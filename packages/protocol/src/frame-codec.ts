import type { Envelope } from "./envelope.js";

export const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const HEADER_BYTES = 4;

export class FrameCodecError extends Error {
  constructor(
    readonly code: "FRAME_EMPTY" | "FRAME_TOO_LARGE" | "FRAME_INVALID_JSON",
    message: string,
  ) {
    super(message);
    this.name = "FrameCodecError";
  }
}

export function encodeFrame(
  envelope: Envelope,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
): Buffer {
  const payload = Buffer.from(JSON.stringify(envelope), "utf8");
  assertPayloadLength(payload.length, maxFrameBytes);

  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, HEADER_BYTES);
  return frame;
}

export class FrameDecoder {
  private buffered = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {}

  push(chunk: Uint8Array): Envelope[] {
    if (chunk.byteLength === 0) {
      return [];
    }

    this.buffered = Buffer.concat([this.buffered, Buffer.from(chunk)]);
    const decoded: Envelope[] = [];

    while (this.buffered.length >= HEADER_BYTES) {
      const payloadLength = this.buffered.readUInt32LE(0);
      assertPayloadLength(payloadLength, this.maxFrameBytes);
      const frameLength = HEADER_BYTES + payloadLength;
      if (this.buffered.length < frameLength) {
        break;
      }

      const payload = this.buffered.subarray(HEADER_BYTES, frameLength);
      this.buffered = this.buffered.subarray(frameLength);
      try {
        decoded.push(JSON.parse(payload.toString("utf8")) as Envelope);
      } catch (error) {
        throw new FrameCodecError(
          "FRAME_INVALID_JSON",
          `Frame payload is not valid JSON: ${String(error)}`,
        );
      }
    }

    return decoded;
  }

  get pendingBytes(): number {
    return this.buffered.length;
  }
}

function assertPayloadLength(length: number, maxFrameBytes: number): void {
  if (length === 0) {
    throw new FrameCodecError("FRAME_EMPTY", "Zero-length protocol frames are invalid");
  }
  if (length > maxFrameBytes) {
    throw new FrameCodecError(
      "FRAME_TOO_LARGE",
      `Frame payload ${length} exceeds limit ${maxFrameBytes}`,
    );
  }
}

