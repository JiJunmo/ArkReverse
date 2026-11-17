import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { EvidenceStore } from "../src/index.js";

const base = {
  origin: "source" as const,
  locator: "EntryAbility:onCreate@0x10",
  mime: "text/plain",
  quality: "exact" as const,
  tool: "arkreverse_get_function",
  argsHash: "sha256:" + "a".repeat(64),
  producer: "native-raw@1",
};

test("evidence identity is content and locator addressed", () => {
  const store = new EvidenceStore();
  const first = store.put({ ...base, content: "const a = 1;" });
  const same = store.put({ ...base, content: "const a = 1;" });
  const otherLocator = store.put({ ...base, locator: "Other@0x20", content: "const a = 1;" });
  assert.equal(first.evidenceId, same.evidenceId);
  assert.notEqual(first.evidenceId, otherLocator.evidenceId);
  assert.equal(store.blobCount, 1);
  assert.match(first.hash, /^sha256:[a-f0-9]{64}$/);
  assert.equal(store.list().length, 2);
});

test("bounded reads report offsets and truncation", () => {
  const store = new EvidenceStore();
  const descriptor = store.put({ ...base, content: "0123456789" });
  const first = store.read(descriptor.evidenceId, { offset: 0, limit: 4 });
  assert.equal(first.text, "0123");
  assert.equal(first.truncated, true);
  const second = store.read(descriptor.evidenceId, { offset: 4, limit: 100 });
  assert.equal(second.text, "456789");
  assert.equal(second.truncated, false);
  assert.equal(second.bytes, 6);
  const clamped = store.read(descriptor.evidenceId, { offset: 100, limit: 10 });
  assert.equal(clamped.text, "");
  assert.equal(clamped.bytes, 0);
});

test("unknown evidence is rejected with a typed error", () => {
  const store = new EvidenceStore();
  assert.throws(
    () => store.stat("evidence:missing"),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => store.read("evidence:missing"),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});
