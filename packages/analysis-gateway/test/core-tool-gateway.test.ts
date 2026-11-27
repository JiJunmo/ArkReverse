import assert from "node:assert/strict";
import test from "node:test";
import { PluginError, type PluginCapability } from "@arkreverse/plugin-sdk";
import {
  AttachmentRegistry,
  CoreToolGateway,
  QueryScheduler,
  ToolPolicy,
  type CoreQueryOutput,
} from "../src/index.js";

const identity = { attachmentEpoch: "epoch-1", snapshotId: "snap-1" };
const capabilities: readonly PluginCapability[] = ["project.read", "source.generate"];

function setup(handlers: ConstructorParameters<typeof CoreToolGateway>[0]["handlers"]) {
  const attachments = new AttachmentRegistry();
  attachments.attach({ projectHandle: "handle-1", ...identity });
  const gateway = new CoreToolGateway({
    policy: new ToolPolicy(),
    scheduler: new QueryScheduler({ maxLightPerProject: 2 }),
    attachments,
    handlers,
  });
  return { gateway, attachments };
}

function invocation(tool: string, args: unknown = {}) {
  return { tool, args, capabilities, identity, requestId: "req-1" };
}

test("gateway stamps snapshot, evidence and coverage defaults", async () => {
  const { gateway } = setup({
    arkreverse_get_app_info: async () => ({ data: { components: [] } }),
  });
  const envelope = await gateway.invoke(invocation("arkreverse_get_app_info"));
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.snapshotId, "snap-1");
  assert.match(envelope.queryKey, /^arkreverse_get_app_info:[a-f0-9]{64}$/);
  assert.deepEqual(envelope.evidence, []);
  assert.deepEqual(envelope.coverage, { complete: false, nextCursor: null, truncated: false, gaps: ["coverage-unknown"] });
});

test("gateway preserves explicit evidence and coverage", async () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const { gateway } = setup({
    arkreverse_search: async () => ({
      data: { items: [] },
      evidence: [{ evidenceId: "src-1", hash }],
      coverage: { complete: false, nextCursor: "c-2", truncated: true, gaps: ["index-gap"] },
    }),
  });
  const envelope = await gateway.invoke(invocation("arkreverse_search"));
  assert.deepEqual(envelope.evidence, [{ evidenceId: "src-1", hash }]);
  assert.deepEqual(envelope.coverage, {
    complete: false,
    nextCursor: "c-2",
    truncated: true,
    gaps: ["index-gap"],
  });
});

test("gateway rejects unimplemented tools and malformed evidence", async () => {
  const { gateway } = setup({});
  await assert.rejects(
    gateway.invoke(invocation("arkreverse_get_graph")),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
  const badEvidence = setup({
    arkreverse_search: async () => ({ data: {}, evidence: [{ evidenceId: "x", hash: "nope" }] }),
  });
  await assert.rejects(
    badEvidence.gateway.invoke(invocation("arkreverse_search")),
    (error: unknown) => error instanceof PluginError && error.code === "INVALID_ARGUMENT",
  );
});

test("gateway enforces attachment identity before calling handlers", async () => {
  const { gateway, attachments } = setup({ arkreverse_get_app_info: async () => ({ data: {} }) });
  await assert.rejects(
    gateway.invoke({ ...invocation("arkreverse_get_app_info"), identity: { attachmentEpoch: "old", snapshotId: "snap-1" } }),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
  attachments.detach("epoch-1");
  await assert.rejects(
    gateway.invoke(invocation("arkreverse_get_app_info")),
    (error: unknown) => error instanceof PluginError && error.code === "PROJECT_DETACHED",
  );
});

test("gateway routes heavy tools through the serialized scheduler", async () => {
  let active = 0;
  let peak = 0;
  const { gateway } = setup({
    arkreverse_get_graph: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return { data: {} };
    },
  });
  await Promise.all([
    gateway.invoke(invocation("arkreverse_get_graph", { entity: "a" })),
    gateway.invoke(invocation("arkreverse_get_graph", { entity: "b" })),
  ]);
  assert.equal(peak, 1);
});

test("gateway forwards abort signals to running handlers", async () => {
  const { gateway } = setup({
    arkreverse_get_graph: async (_args, context): Promise<CoreQueryOutput> => {
      await new Promise<void>(resolve => context.signal.addEventListener("abort", () => resolve(), { once: true }));
      return { data: { aborted: context.signal.aborted } };
    },
  });
  const controller = new AbortController();
  const running = gateway.invoke({ ...invocation("arkreverse_get_graph"), signal: controller.signal });
  controller.abort();
  const envelope = await running;
  assert.deepEqual(envelope.data, { aborted: true });
});
