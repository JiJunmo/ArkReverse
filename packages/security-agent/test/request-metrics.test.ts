import assert from "node:assert/strict";
import test from "node:test";
import { modelRequestMetrics } from "../src/runtime/request-metrics.js";
import { AuditDatabase } from "../src/storage/database.js";

test("diagnostics use durable request timing and usage and isolate records by run", () => {
  const db = AuditDatabase.open(":memory:");
  try {
    db.recordRequestStart({
      requestId: "req-1",
      runId: "run",
      taskId: "run:0",
      componentTaskId: "run:0",
      role: "component",
      callKind: "analysis",
      estimatedTokens: 10,
      requestText: "请求",
    });
    db.recordRequestFinish({
      requestId: "req-1",
      state: "complete",
      inputTokens: 12,
      outputTokens: 5,
      elapsedMs: 1000,
      responseText: "ok",
    });
    db.recordRequestStart({
      requestId: "req-2",
      runId: "run",
      taskId: "run:0",
      componentTaskId: "run:0",
      role: "component",
      callKind: "analysis",
      estimatedTokens: 20,
      requestText: "pending",
    });
    db.recordRequestStart({
      requestId: "req-sum",
      runId: "run",
      taskId: "run:0",
      componentTaskId: "run:0",
      role: "component",
      callKind: "summary",
      estimatedTokens: 15,
      requestText: "summary",
    });
    db.recordRequestFinish({
      requestId: "req-sum",
      state: "failed",
      elapsedMs: 2000,
      error: "timeout",
    });
    db.recordRequestStart({
      requestId: "req-other",
      runId: "run-other",
      taskId: "run-other:0",
      componentTaskId: "run-other:0",
      role: "component",
      callKind: "analysis",
      estimatedTokens: 100,
      requestText: "other",
    });
    db.recordRequestFinish({
      requestId: "req-other",
      state: "complete",
      inputTokens: 1000,
      outputTokens: 50,
      elapsedMs: 500,
      responseText: "other",
    });

    const [analysis, summary] = modelRequestMetrics(db.modelRequestMeasurements("run"));
    assert.equal(analysis?.sent, 2);
    assert.equal(analysis?.complete, 1);
    assert.deepEqual(analysis?.providerTokens, { count: 1, median: 12, p95: 12, total: 12 });
    assert.deepEqual(analysis?.estimatedTokens, { count: 2, median: 15, p95: 20, total: 30 });
    assert.deepEqual(analysis?.elapsedMs, { count: 1, median: 1000, p95: 1000, total: 1000 });
    assert.equal(summary?.sent, 1);
    assert.equal(summary?.complete, 0);
    assert.equal(summary?.elapsedMs.total, 2000);
    assert.deepEqual(summary?.providerTokens, { count: 0, median: null, p95: null, total: null });
  } finally {
    db.close();
  }
});
