import assert from "node:assert/strict";
import test from "node:test";
import { syntaxTokens } from "./syntax-highlighter.js";

test("highlights JavaScript and ArkTS source without changing source offsets", () => {
  const content = `class Wallet extends UIAbility {\n  async onCreate(want) {\n    const name = "wallet"; // exact\n    return await Promise.resolve(name);\n  }\n}\n`;
  const tokens = syntaxTokens(content, "javascript");
  const values = tokens.map((token) => [content.slice(token.start, token.end), token.className]);
  assert.deepEqual(values.filter(([value]) => value === "class"), [["class", "syntax-keyword"]]);
  assert.deepEqual(values.filter(([value]) => value === "Wallet"), [["Wallet", "syntax-type"]]);
  assert.ok(values.some(([value, kind]) => value === "onCreate" && kind === "syntax-function"));
  assert.ok(values.some(([value, kind]) => value === '"wallet"' && kind === "syntax-string"));
  assert.ok(values.some(([value, kind]) => value === "// exact" && kind === "syntax-comment"));
  assert.ok(tokens.every((token, index) => index === 0 || tokens[index - 1].end <= token.start));
});

test("highlights JSON keys, values and literals", () => {
  const content = `{"name":"Wallet","enabled":true,"count":12}`;
  const values = syntaxTokens(content, "json").map((token) => [content.slice(token.start, token.end), token.className]);
  assert.ok(values.some(([value, kind]) => value === '"name"' && kind === "syntax-property"));
  assert.ok(values.some(([value, kind]) => value === '"Wallet"' && kind === "syntax-string"));
  assert.ok(values.some(([value, kind]) => value === "true" && kind === "syntax-literal"));
  assert.ok(values.some(([value, kind]) => value === "12" && kind === "syntax-number"));
});

test("skips syntax token DOM expansion for exceptionally large generated files", () => {
  assert.deepEqual(syntaxTokens("x".repeat(2_000_001), "javascript"), []);
});
