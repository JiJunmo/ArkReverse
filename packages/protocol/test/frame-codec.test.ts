import assert from "node:assert/strict";
import test from "node:test";
import {
  FrameCodecError,
  FrameDecoder,
  PROTOCOL_VERSION,
  encodeFrame,
  type RequestEnvelope,
} from "../src/index.js";

const request: RequestEnvelope = {
  protocol: PROTOCOL_VERSION,
  kind: "request",
  requestId: "request-1",
  method: "hello",
  params: {},
};

test("decodes a frame split across arbitrary chunks", () => {
  const frame = encodeFrame(request);
  const decoder = new FrameDecoder();

  assert.deepEqual(decoder.push(frame.subarray(0, 2)), []);
  assert.deepEqual(decoder.push(frame.subarray(2, 7)), []);
  assert.deepEqual(decoder.push(frame.subarray(7)), [request]);
  assert.equal(decoder.pendingBytes, 0);
});

test("decodes multiple frames from one chunk", () => {
  const decoder = new FrameDecoder();
  const frames = Buffer.concat([encodeFrame(request), encodeFrame(request)]);
  assert.deepEqual(decoder.push(frames), [request, request]);
});

test("rejects a declared frame larger than its configured limit", () => {
  const header = Buffer.alloc(4);
  header.writeUInt32LE(17, 0);
  assert.throws(
    () => new FrameDecoder(16).push(header),
    (error: unknown) =>
      error instanceof FrameCodecError && error.code === "FRAME_TOO_LARGE",
  );
});

