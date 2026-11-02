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
  assert.equal(jobs.cancel("project-a", job.jobId).state, "cancelled");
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
