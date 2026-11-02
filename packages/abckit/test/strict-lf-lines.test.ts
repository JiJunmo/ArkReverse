import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { StrictLfLineReader } from "../src/strict-lf-lines.js";

test("NDJSON framing preserves Unicode line and paragraph separators inside strings", () => {
  const stream = new PassThrough();
  const reader = new StrictLfLineReader(stream);
  const lines: string[] = [];
  reader.on("line", (line) => lines.push(line));
  const first = JSON.stringify({ value: `before\u2028middle\u2029after` });
  const second = JSON.stringify({ value: "next" });
  const bytes = Buffer.from(`${first}\n${second}\n`, "utf8");
  stream.write(bytes.subarray(0, 11));
  stream.write(bytes.subarray(11, bytes.length - 2));
  stream.write(bytes.subarray(bytes.length - 2));
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [
    { value: `before\u2028middle\u2029after` },
    { value: "next" },
  ]);
  reader.close();
});

test("NDJSON framing rejects an unterminated line beyond its byte limit", () => {
  const stream = new PassThrough();
  const reader = new StrictLfLineReader(stream, 8);
  let failure: Error | undefined;
  reader.on("lineError", (error) => { failure = error; });
  stream.write(Buffer.from("123456789", "utf8"));
  assert.match(failure?.message ?? "", /exceeds 8 bytes/);
  reader.close();
});
