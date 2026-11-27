import assert from "node:assert/strict";
import test from "node:test";
import type { HeadlessProjectSession } from "@arkreverse/application";
import { HeadlessWorkbenchCatalog } from "../src/headless-catalog.js";

test("bytecode navigation opens the page containing a callsite after instruction 500 and forwards cancellation", async () => {
  const offsets: number[] = [];
  const controller = new AbortController();
  const session = {
    summary: { projectId: "project" },
    project: { state: async () => ({ occurrences: [] }) },
    close: async () => {},
    sourceCoverage: async () => null,
    sourceUnits: () => [
      {
        sourceUnitKey: "unit",
        logicalPath: "entry.js",
        classes: [],
        functions: [{ entityKey: "fn", originalEntityId: "1" }],
        internalFunctions: [],
      },
    ],
    pandaPage: async (input: {
      instructionOffset?: number;
      signal?: AbortSignal;
    }) => {
      assert.ok(input.signal); assert.equal(input.signal.aborted, false);
      const offset = input.instructionOffset ?? 0;
      offsets.push(offset);
      return {
        functionEntityId: "1",
        displayName: "test",
        page: {
          offset,
          returned: 500,
          total: 1500,
          hasMore: offset < 1000,
        },
        instructions: Array.from({ length: 500 }, (_, i) => ({
          pc: String((offset + i) * 2),
          opcode: { name: "nop", value: 0 },
          operands: [],
        })),
      };
    },
  } as unknown as HeadlessProjectSession;
  const catalog = new HeadlessWorkbenchCatalog(async () => session);
  await catalog.refresh();
  const view = await catalog.getFunctionView(
    "project",
    "on-demand",
    "fn",
    "bytecode",
    new Map(),
    controller.signal,
    "1600",
  );
  assert.deepEqual(offsets, [0, 500]);
  assert.equal(view.mapping?.instructions?.[0]?.pc, "1000");
  assert.ok(
    view.mapping?.instructions?.some(
      (instruction) => instruction.pc === "1600",
    ),
  );
  await assert.rejects(
    catalog.getFunctionView(
      "project",
      "on-demand",
      "fn",
      "bytecode",
      new Map(),
      controller.signal,
      "1601",
    ),
    /没有该地址/,
  );
  const cancellation = new AbortController(); let observed: AbortSignal | undefined;
  let started!: () => void; const entered = new Promise<void>(resolve => { started = resolve; });
  session.pandaPage = async input => {
    observed = input.signal; started();
    return new Promise<never>((_resolve, reject) => input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true }));
  };
  const cancelled = catalog.getFunctionView("project", "on-demand", "fn", "bytecode", new Map(), cancellation.signal);
  await entered; cancellation.abort(new Error("test cancellation"));
  await assert.rejects(cancelled, /test cancellation/); assert.equal(observed?.aborted, true);
  await catalog.close();
});
