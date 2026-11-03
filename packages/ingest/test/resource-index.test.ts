import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parseResourceIndex } from "../src/resource-index.js";

const golden = JSON.parse(await readFile(new URL("../../../../fixtures/resources/compiled.json", import.meta.url), "utf8")) as {
  formats: Record<string, { base64: string; resourceTable: string }> };
for (const [format, fixture] of Object.entries(golden.formats)) {
  test(`official restool ${format} matches controlled source values, qualifiers and independent ID header`, () => {
    const bytes = Buffer.from(fixture.base64, "base64"), result = parseResourceIndex(bytes);
    assert.equal(result.status, "decoded", JSON.stringify(result.diagnostics)); assert.equal(result.format, `restool-${format}`);
    assert.equal(result.entries.length, 5); assert.equal(result.entries.reduce((sum, entry) => sum + entry.values.length, 0), 10);
    for (const entry of result.entries) assert.match(fixture.resourceTable, new RegExp(`${entry.type} ${entry.name} ${entry.hexId}`));
    const greeting = result.entries.find(entry => entry.name === "greeting")!;
    assert.deepEqual(greeting.values.map(value => value.value), ["Hello", "Hello US", "你好"]);
    assert.deepEqual(greeting.values[1]!.qualifiers.map(value => value.label), ["language:en", "region:US"]);
    assert.deepEqual(result.entries.find(entry => entry.name === "background")!.values.map(value => [value.qualifiers.map(q => q.label), value.value]),
      [[[], "#FFFFFF"], [["dark"], "#000000"]]);
    assert.deepEqual(result.entries.find(entry => entry.name === "mark")!.values.map(value => value.value),
      ["entry/resources/base/media/mark.svg", "entry/resources/dark/media/mark.svg", "entry/resources/xldpi/media/mark.svg"]);
    assert.deepEqual(result.entries.find(entry => entry.name === "mark")!.values[2]!.qualifiers.map(q => q.label), ["density:320"]);
    for (const entry of result.entries) for (const value of entry.values) {
      assert.ok(value.rawOffset >= 136); assert.ok(value.rawOffset + value.byteLength <= bytes.length);
      assert.equal(value.status, "decoded");
    }
  });
  test(`${format} rejects truncation, oversized qualifiers, false declared sizes and corrupt offsets`, () => {
    const original = Buffer.from(fixture.base64, "base64");
    const mutations = [original.subarray(0, original.length - 1), Buffer.from(original), Buffer.from(original), Buffer.from(original)];
    mutations[1]!.writeUInt32LE(0xffffffff, 132); mutations[2]!.writeUInt32LE(4, 128);
    mutations[3]!.writeUInt32LE(0xfffffffe, format === "v1" ? 140 : 136);
    for (const bytes of mutations) { const result = parseResourceIndex(bytes); assert.equal(result.status, "invalid"); assert.equal(result.entries.length, 0); }
  });
}
test("unknown resource format stays explicitly unsupported", () => {
  assert.equal(parseResourceIndex(Buffer.from("RestoolV99 new layout")).status, "unsupported");
});
