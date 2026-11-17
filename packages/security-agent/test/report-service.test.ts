import assert from "node:assert/strict";
import test from "node:test";
import { renderReport, type ReportInput } from "../src/index.js";

const input: ReportInput = {
  runId: "run-1",
  projectId: "project-1",
  snapshotId: "snap-1",
  runConfigHash: "config-1",
  stopReason: "converged",
  toolVersion: "native@1",
  modelVersion: "openai:model@1",
  ruleVersion: "risk-catalog@v1",
  components: [
    {
      taskId: "task-1",
      componentId: "EntryAbility",
      state: "converged",
      roundsCompleted: 5,
      emptyStreak: 2,
      perRoundNew: [6, 0, 2, 0, 0],
      stopReason: "converged",
      coverageGaps: ["cfg-depth"],
    },
  ],
  risks: [
    {
      riskId: "risk:1",
      operationKind: "file-read",
      dataRole: "read",
      artifactId: "artifact-1",
      functionEntityKey: "EntryAbility:onCreate",
      pc: 16,
      status: "traced",
      componentIds: ["EntryAbility"],
    },
  ],
  findings: [
    {
      findingId: "finding-1",
      title: "Exported ability reads private data",
      status: "supported-static",
      rootCause: "missing permission check | caller unchecked",
      impact: "private data disclosure",
      preconditions: ["third-party caller"],
      traceIds: ["trace-1"],
      counterEvidence: [],
    },
  ],
  coverage: { searchedFunctions: 25, totalFunctions: null, truncated: false, gaps: ["index-page"] },
};

test("reports keep risk and finding counts independent", () => {
  const report = renderReport(input);
  assert.deepEqual(report.counts, {
    components: 1,
    rounds: 5,
    risks: 1,
    findings: 1,
    findingsByStatus: {
      "confirmed-dynamic": 0,
      "supported-static": 1,
      candidate: 0,
      "needs-evidence": 0,
      rejected: 0,
    },
  });
  assert.doesNotThrow(() => JSON.parse(report.json));
  assert.match(report.markdown, /## 统计/);
  assert.match(report.markdown, /## 覆盖与限制/);
  assert.match(report.markdown, /EntryAbility/);
});

test("reports never invent findings when everything is zero", () => {
  const report = renderReport({
    ...input,
    components: [],
    risks: [],
    findings: [],
    coverage: { searchedFunctions: 0, totalFunctions: 0, truncated: false, gaps: [] },
  });
  assert.equal(report.counts.findings, 0);
  assert.match(report.markdown, /没有达到候选或确认条件的漏洞/);
  assert.match(report.markdown, /未登记风险点/);
});

test("markdown cells escape pipes and newlines", () => {
  const report = renderReport({
    ...input,
    findings: [],
    risks: [{ ...input.risks[0]!, componentIds: ["A|B\nC"] }],
  });
  assert.match(report.markdown, /A\\\|B C/);
});
