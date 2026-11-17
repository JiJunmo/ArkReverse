import assert from "node:assert/strict";
import test from "node:test";
import { LeadInbox, leadEventId } from "../src/index.js";

const lead = {
  sourceTaskId: "task-a",
  targetTaskId: "task-b",
  resourceKey: "db:user-prefs",
  readWrite: "write" as const,
  conditions: ["only when logged in"],
  evidenceIds: ["ev-1"],
};

test("lead ids are deterministic and insensitive to list order", () => {
  const first = leadEventId(lead);
  const second = leadEventId({ ...lead, evidenceIds: ["ev-1"] });
  assert.equal(first, second);
  assert.match(first, /^lead:sha256:[a-f0-9]{64}$/);
  assert.notEqual(first, leadEventId({ ...lead, resourceKey: "db:other" }));
});

test("inbox deduplicates and consumes per target component", () => {
  const inbox = new LeadInbox();
  assert.deepEqual(inbox.enqueue(lead), { eventId: leadEventId(lead), queued: true });
  assert.deepEqual(inbox.enqueue(lead), { eventId: leadEventId(lead), queued: false });
  assert.equal(inbox.pending("task-b").length, 1);
  assert.equal(inbox.pending("task-c").length, 0);
  const consumed = inbox.consume("task-b");
  assert.equal(consumed.length, 1);
  assert.equal(consumed[0]?.resourceKey, "db:user-prefs");
  assert.equal(inbox.size, 0);
  assert.equal(inbox.enqueue(lead).queued, false);
});
