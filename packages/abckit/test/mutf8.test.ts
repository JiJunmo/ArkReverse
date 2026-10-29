import assert from "node:assert/strict";
import test from "node:test";
import { decodeModifiedUtf8Base64 } from "../src/index.js";

test("decodes ASCII, multibyte text, modified NUL, and surrogate pairs exactly", () => {
  assert.equal(decodeModifiedUtf8Base64(Buffer.from("message").toString("base64"), 7), "message");
  assert.equal(decodeModifiedUtf8Base64("5pqC5LiN5pSv5oyB5LiL6L29", 6), "暂不支持下载");
  assert.equal(decodeModifiedUtf8Base64(Buffer.from([0xc0, 0x80]).toString("base64"), 1), "\0");
  assert.equal(decodeModifiedUtf8Base64(Buffer.from([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80]).toString("base64"), 2), "😀");
});

test("rejects malformed, non-canonical, and length-mismatched modified UTF-8", () => {
  assert.equal(decodeModifiedUtf8Base64(Buffer.from([0]).toString("base64")), undefined);
  assert.equal(decodeModifiedUtf8Base64(Buffer.from([0xc1, 0x81]).toString("base64")), undefined);
  assert.equal(decodeModifiedUtf8Base64(Buffer.from([0xe0, 0x80, 0x80]).toString("base64")), undefined);
  assert.equal(decodeModifiedUtf8Base64(Buffer.from("ok").toString("base64"), 3), undefined);
});
