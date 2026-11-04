import assert from "node:assert/strict";
import test from "node:test";
import { McpAdapterError, McpJobRegistry } from "../src/index.js";

test("long-running jobs expose ownership, cancellation, and terminal report gating", async () => {
  const jobs = new McpJobRegistry();
  const job = jobs.start("project-a", "full-source-search", signal => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  assert.match(job.reportUri, /project-a\/job\//);
  assert.throws(() => jobs.status("project-b", job.jobId), (error: unknown) =>
    error instanceof McpAdapterError && error.code === "NOT_FOUND");
  assert.equal(jobs.cancel("project-a", job.jobId).state, "cancelling");
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(jobs.status("project-a", job.jobId).state, "cancelled");
  assert.throws(() => jobs.result("project-a", job.jobId), (error: unknown) =>
    error instanceof McpAdapterError && error.code === "CONFLICT");
});

test("job registry cancels active work and bounds retained terminal reports", async () => {
  const jobs = new McpJobRegistry({ maxRetainedTerminalJobs: 1 });
  const active = jobs.start("project-a", "source-export", signal => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  jobs.cancelAll();
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.equal(jobs.status("project-a", active.jobId).state, "cancelled");

  const first = jobs.start("project-a", "full-source-search", async () => ({ ordinal: 1 }));
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  const second = jobs.start("project-a", "full-source-search", async () => ({ ordinal: 2 }));
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.throws(() => jobs.status("project-a", first.jobId), (error: unknown) =>
    error instanceof McpAdapterError && error.code === "NOT_FOUND");
  assert.deepEqual(jobs.result("project-a", second.jobId), { ordinal: 2 });
});

test("cancelling remains active until resource cleanup settles; queued cancellation does not wait for a worker", async () => {
  const jobs = new McpJobRegistry({ maximumRunningJobs: 1, maximumQueuedJobs: 1 });
  let cleaned = false;
  const running = jobs.start("a", "source-export", signal => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { setTimeout(() => { cleaned = true; reject(signal.reason); }, 10); }, { once: true });
  }));
  const queued = jobs.start("b", "source-export", async () => { throw new Error("must never run"); });
  assert.equal(queued.state, "queued");
  assert.throws(() => jobs.start("c", "source-export", async () => null), /queue is full/);
  assert.equal(jobs.cancel("b", queued.jobId).state, "cancelled"); assert.equal(jobs.active("b"), false);
  assert.equal(jobs.cancel("a", running.jobId).state, "cancelling"); assert.equal(jobs.active("a"), true);
  await jobs.settled(); assert.equal(cleaned, true); assert.equal(jobs.active(), false);
  assert.equal(jobs.status("a", running.jobId).state, "cancelled");
});
