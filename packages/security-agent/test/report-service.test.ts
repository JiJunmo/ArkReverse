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
      attackerVector: "malicious-app",
      taintedSource: "want.parameters.path",
      sinkOperation: "fs.open(path)",
      exploitScenario: "第三方应用构造恶意 Want 拉起 EntryAbility 即可触发任意私有文件读取。",
      rootCauseLocation: "EntryAbility:onCreate@16",
      missingControl: "缺少调用方权限与路径边界校验",
      impactBoundary: "仅限应用沙箱可读文件",
      rootCause: "missing permission check | caller unchecked",
      impact: "private data disclosure",
      preconditions: ["third-party caller"],
      traceIds: ["trace-1"],
      steps: [
        { artifactId: "artifact-1", functionEntityKey: "EntryAbility:onCreate", pc: 16, description: "读取外部 want.parameters.path 并直接传入 fs.open" },
      ],
      counterEvidence: [],
    },
  ],
  analyzedPaths: [
    {
      component: "EntryAbility",
      path: "EntryAbility.onCreate -> fs.open",
      verdict: "exploitable",
      conclusion: "外部可控路径直达文件读取接口且无权限拦截",
    },
  ],
  coverage: { searchedFunctions: 25, totalFunctions: null, truncated: false, gaps: ["index-page"] },
};

test("reports keep risk and finding counts independent and render two-part structure without AI telemetry", () => {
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
  assert.match(report.markdown, /## 一、安全问题分析报告/);
  assert.match(report.markdown, /#### 漏洞原理/);
  assert.match(report.markdown, /#### 静态分析代码链路/);
  assert.match(report.markdown, /#### 可能造成的危害/);
  assert.match(report.markdown, /#### 如何触发/);
  assert.match(report.markdown, /## 二、已分析组件与路径/);
  assert.match(report.markdown, /\| 组件 \| 分析路径 \| 判定结论 \| 说明 \|/);
  assert.match(report.markdown, /EntryAbility/);
  assert.doesNotMatch(report.markdown, /## 统计|## 组件轮次|## 覆盖与限制|模型用量|Token/);
});

test("reports never invent findings when everything is zero", () => {
  const report = renderReport({
    ...input,
    components: [],
    risks: [],
    findings: [],
    analyzedPaths: [],
    coverage: { searchedFunctions: 0, totalFunctions: 0, truncated: false, gaps: [] },
  });
  assert.equal(report.counts.findings, 0);
  assert.match(report.markdown, /未发现达到候选或确认条件的安全问题/);
  assert.match(report.markdown, /暂无已分析的组件路径记录/);
});

test("markdown cells escape pipes and newlines", () => {
  const report = renderReport({
    ...input,
    findings: [],
    analyzedPaths: [{ component: "A|B\nC", path: "p1|p2", verdict: "guarded", conclusion: "line1\nline2" }],
  });
  assert.match(report.markdown, /A\\\|B C/);
  assert.match(report.markdown, /p1\\\|p2/);
  assert.match(report.markdown, /line1 line2/);
});
