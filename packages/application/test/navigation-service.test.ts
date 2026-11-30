import assert from "node:assert/strict";
import test from "node:test";
import { NavigationService } from "../src/navigation-service.js";
import { SourceSearchTaskService } from "../src/source-search-task-service.js";
import type { SourceResultV1 } from "@arkreverse/protocol";
test("navigation checks source identity and returns explicit unresolved rather than resolving matching string text", async () => {
  const view = {
    sourceId: "sha256:current",
    text: 'foo(); "foo"',
    symbols: [
      {
        range: { start: 0, end: 3 },
        role: "reference",
        target: { resolution: "exact", entityKey: "fn" },
      },
    ],
  } as unknown as SourceResultV1;
  const service = new NavigationService({
    units: () => [],
    source: async () => view,
  });
  assert.equal(
    (
      await service.resolve({
        sourceUnitKey: "unit",
        sourceId: view.sourceId,
        offset: 1,
      })
    ).target.resolution,
    "exact",
  );
  // Caret placed right at the end of `foo` before `(` (`foo|()`) should still resolve to `foo`.
  assert.equal(
    (
      await service.resolve({
        sourceUnitKey: "unit",
        sourceId: view.sourceId,
        offset: 3,
      })
    ).target.resolution,
    "exact",
  );
  assert.equal(
    (
      await service.resolve({
        sourceUnitKey: "unit",
        sourceId: view.sourceId,
        offset: 9,
      })
    ).target.resolution,
    "unresolved",
  );
  await assert.rejects(
    service.resolve({ sourceUnitKey: "unit", sourceId: "old", offset: 1 }),
    /源码版本/,
  );
  await assert.rejects(
    service.resolve({
      sourceUnitKey: "unit",
      sourceId: view.sourceId,
      offset: -1,
    }),
    /字符位置/,
  );
});
test("source search cancellation reaches the executor and cannot become a false completed job", async () => {
  let cancelled = false;
  const service = new SourceSearchTaskService(async (_query, _full, signal) => {
    await new Promise<void>((_accept, reject) => {
      if (signal.aborted) {
        cancelled = true;
        reject(signal.reason);
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          cancelled = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
    throw new Error("unreachable");
  });
  const task = service.start("text", "full");
  assert.throws(() => service.start("other", "cached"), /已有/);
  service.cancel(task.id);
  await service.close();
  assert.equal(service.get(task.id).state, "cancelled");
  assert.equal(cancelled, true);
});
