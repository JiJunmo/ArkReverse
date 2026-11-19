import assert from "node:assert/strict";
import test from "node:test";
import { NavigationHistory } from "./navigation-history.js";
import { lineOffsets, lineAt } from "./editor.js";
import { sourceCommand } from "./commands.js";
test("twenty navigation steps restore modes, selections and scroll; branching discards forward entries", () => {
  const history = new NavigationHistory();
  for (let i = 0; i < 21; i++)
    history.push({
      project: "p",
      unit: "u",
      file: `中文/${i}`,
      fn: null,
      view: i % 2 ? "runtime" : "source",
      start: i * 3,
      end: i * 3 + 2,
      scrollTop: i * 100,
    });
  for (let i = 19; i >= 0; i--) {
    const value = history.move(-1);
    assert.equal(value.file, `中文/${i}`);
    assert.equal(value.scrollTop, i * 100);
    assert.equal(value.start, i * 3);
  }
  assert.equal(history.move(-1), null);
  history.push({ project: "p", unit: "u", file: "branch", view: "source" });
  assert.equal(history.move(1), null);
  const before = history.entries.length;
  history.push(
    { project: "p", unit: "u", file: "branch", view: "source", start: 50 },
    true,
  );
  assert.equal(history.entries.length, before + 1);
  assert.equal(history.move(-1).file, "branch");
});
test("line positions preserve UTF-16 with Chinese and non-BMP text; large files have numeric rather than DOM line indexes", () => {
  assert.deepEqual(lineOffsets("中文😀\nnext"), [0, 5]);
  assert.equal(lineAt([0, 5], 4), 0);
  assert.equal(lineAt([0, 5], 5), 1);
  const starts = lineOffsets("a\n".repeat(100000));
  assert.equal(starts.length, 100001);
  assert.equal(lineAt(starts, 199998), 99999);
  assert.equal(sourceCommand({ key: "x" }, { sourceFocused: true }), "references");
  assert.equal(sourceCommand({ key: "g", ctrlKey: true }), "line");
});
