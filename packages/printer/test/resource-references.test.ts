import assert from "node:assert/strict";
import test from "node:test";
import { inspectResourceReferences } from "../src/resource-references.js";

test("resource syntax distinguishes declared calls/objects from ordinary numbers, strings and comments", () => {
  const text = `// $r("app.string.fake")
    const a=16777216, b="app.string.name", c={id:16777216};
    $r("app.string.name"); $rawfile("help.txt");
    const r={id:16777216,type:10003,params:["app.string.name"]};
    const s="$r(\\"app.string.fake\\")";
  `;
  const refs = inspectResourceReferences(text); assert.equal(refs.length, 3);
  assert.deepEqual(refs.map(ref => ref.kind), ["resource-call", "rawfile-call", "resource-object"]);
  assert.equal(refs[2]!.resourceId, 16777216);
  for (const ref of refs) assert.equal(ref.expression, text.slice(ref.start, ref.end));
});
