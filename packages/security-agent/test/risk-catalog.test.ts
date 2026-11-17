import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import { categoryForOperation, parseRiskCatalog } from "../src/index.js";

const catalog = {
  schemaVersion: 1,
  version: "v1",
  categories: [
    { id: "file-write", title: "文件写入", operationKind: "file-write", hints: ["fs.writeFile"] },
    { id: "db-read", title: "数据库读取", operationKind: "db-read", hints: ["rdbStore.querySql"] },
  ],
};

test("risk catalog accepts versioned categories", () => {
  const parsed = parseRiskCatalog(catalog);
  assert.equal(parsed.version, "v1");
  assert.equal(parsed.categories.length, 2);
  assert.equal(categoryForOperation(parsed, "db-read")[0]?.id, "db-read");
  assert.deepEqual(categoryForOperation(parsed, "log-output"), []);
});

test("risk catalog rejects duplicate ids and invalid operation kinds", () => {
  assert.throws(
    () => parseRiskCatalog({ ...catalog, categories: [catalog.categories[0], catalog.categories[0]] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => parseRiskCatalog({ ...catalog, categories: [{ ...catalog.categories[0], operationKind: "exec" }] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(
    () => parseRiskCatalog({ ...catalog, categories: [{ ...catalog.categories[0], hints: [] }] }),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  assert.throws(() => parseRiskCatalog({ ...catalog, version: "" }), PluginError);
  assert.throws(() => parseRiskCatalog(null), PluginError);
});
