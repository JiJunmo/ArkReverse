import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Checkpoint, CheckpointMetadata } from "@langchain/langgraph-checkpoint";
import { openCheckpointStore } from "../src/index.js";

const config = { configurable: { thread_id: "thread-1" } };

function checkpoint(id: string): Checkpoint {
  return {
    v: 1,
    id,
    ts: new Date().toISOString(),
    channel_values: {},
    channel_versions: {},
    versions_seen: {},
  } as Checkpoint;
}

function metadata(): CheckpointMetadata {
  return { source: "input", step: 0, writes: null, parents: {} } as unknown as CheckpointMetadata;
}

test("sqlite checkpoint store survives close and reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "security-checkpoints-"));
  const path = join(dir, "agent-checkpoints.sqlite");
  try {
    const store = openCheckpointStore(path);
    await store.saver.put(config, checkpoint("checkpoint-1"), metadata());
    const first = await store.saver.getTuple(config);
    assert.equal(first?.checkpoint.id, "checkpoint-1");
    assert.equal(first?.metadata?.source, "input");
    store.close();

    const reopened = openCheckpointStore(path);
    const second = await reopened.saver.getTuple(config);
    assert.equal(second?.checkpoint.id, "checkpoint-1");
    await reopened.saver.put(config, checkpoint("checkpoint-2"), metadata());
    const latest = await reopened.saver.getTuple(config);
    assert.equal(latest?.checkpoint.id, "checkpoint-2");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
