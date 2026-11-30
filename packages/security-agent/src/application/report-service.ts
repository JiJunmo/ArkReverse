import type { RunUsage, TraceStep, TraceVerdict } from "../domain/analysis-result.js";

export type ReportFindingStatus =
  | "candidate"
  | "supported-static"
  | "confirmed-dynamic"
  | "rejected"
  | "needs-evidence";

export interface ReportComponent {
  readonly taskId: string;
  readonly componentId: string;
  readonly state: string;
  readonly roundsCompleted: number;
  readonly emptyStreak: number;
  readonly perRoundNew: readonly number[];
  readonly stopReason: string;
  readonly coverageGaps: readonly string[];
  readonly summary?: string | null;
}

export interface ReportRisk {
  readonly riskId: string;
  readonly operationKind: string;
  readonly dataRole: string;
  readonly artifactId: string;
  readonly functionEntityKey: string;
  readonly pc: number;
  readonly status: string;
  readonly componentIds: readonly string[];
}

export interface ReportFinding {
  readonly findingId: string;
  readonly title: string;
  readonly status: ReportFindingStatus;
  readonly attackerVector?: string;
  readonly taintedSource?: string;
  readonly sinkOperation?: string;
  readonly securityEffect?: string;
  readonly exploitScenario?: string;
  readonly rootCauseLocation?: string;
  readonly missingControl?: string;
  readonly impactBoundary?: string;
  readonly rootCause: string;
  readonly impact: string;
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
  readonly steps?: readonly TraceStep[];
  readonly counterEvidence: readonly string[];
}

export interface ReportAnalyzedPath {
  readonly component: string;
  readonly path: string;
  readonly verdict: string;
  readonly conclusion: string;
}

export interface ReportCoverage {
  readonly searchedFunctions: number;
  readonly totalFunctions: number | null;
  readonly truncated: boolean;
  readonly gaps: readonly string[];
}

export interface ReportInput {
  readonly runId: string;
  readonly projectId: string;
  readonly snapshotId: string;
  readonly runConfigHash: string;
  readonly stopReason: string;
  readonly toolVersion: string;
  readonly modelVersion: string;
  readonly ruleVersion: string;
  readonly components: readonly ReportComponent[];
  readonly risks: readonly ReportRisk[];
  readonly findings: readonly ReportFinding[];
  readonly coverage: ReportCoverage;
  readonly usage?: RunUsage | undefined;
  readonly traceVerdicts?: Readonly<Record<TraceVerdict, number>> | undefined;
  readonly contractCount?: number | undefined;
  readonly contractSummaries?: readonly { readonly symbolName: string; readonly contractKind: string; readonly trustVerdict: string; readonly taintSummary: string }[] | undefined;
  readonly verdictSummaries?: readonly { readonly component?: string; readonly targetKey: string; readonly verdict: string; readonly conclusion: string }[] | undefined;
  readonly analyzedPaths?: readonly ReportAnalyzedPath[] | undefined;
}

export interface ReportCounts {
  readonly components: number;
  readonly rounds: number;
  readonly risks: number;
  readonly findings: number;
  readonly findingsByStatus: Readonly<Record<ReportFindingStatus, number>>;
}

export interface RenderedReport {
  readonly counts: ReportCounts;
  readonly json: string;
  readonly markdown: string;
}

const STATUS_PRIORITY: Readonly<Record<ReportFindingStatus, number>> = {
  "confirmed-dynamic": 0,
  "supported-static": 1,
  candidate: 2,
  "needs-evidence": 3,
  rejected: 4,
};

const STATUS_LABELS: Readonly<Record<ReportFindingStatus, string>> = {
  "confirmed-dynamic": "已动态确认",
  "supported-static": "已静态确认",
  candidate: "候选",
  "needs-evidence": "待补充证据",
  rejected: "已排除",
};

const VECTOR_LABELS: Readonly<Record<string, string>> = {
  "malicious-webpage": "恶意网页",
  "untrusted-h5-js": "不可信 H5 / WebView 页面脚本",
  "malicious-app": "恶意第三方应用",
  "ipc-caller": "外部 IPC 调用方",
  other: "外部输入入口",
};

const VERDICT_LABELS: Readonly<Record<string, string>> = {
  exploitable: "存在漏洞风险",
  guarded: "已有防护拦截",
  "expected-behavior": "预期正常行为",
  "external-gap": "受限于外部缺口",
};

export function renderReport(input: ReportInput): RenderedReport {
  const findingsByStatus: Record<ReportFindingStatus, number> = {
    "confirmed-dynamic": 0,
    "supported-static": 0,
    candidate: 0,
    "needs-evidence": 0,
    rejected: 0,
  };
  for (const finding of input.findings) findingsByStatus[finding.status] += 1;
  const counts: ReportCounts = {
    components: input.components.length,
    rounds: input.components.reduce((sum, component) => sum + component.roundsCompleted, 0),
    risks: input.risks.length,
    findings: input.findings.length,
    findingsByStatus,
  };

  const activeFindings = [...input.findings]
    .filter(finding => finding.status !== "rejected")
    .sort((left, right) =>
      (STATUS_PRIORITY[left.status] ?? 9) - (STATUS_PRIORITY[right.status] ?? 9)
      || left.title.localeCompare(right.title),
    );

  const lines: string[] = [];
  lines.push("# 安全分析报告", "");

  // 第一部分：发现问题的正式分析报告
  lines.push("## 一、安全问题分析报告", "");
  if (activeFindings.length === 0) {
    lines.push("本次静态分析未发现达到候选或确认条件的安全问题。", "");
  } else {
    activeFindings.forEach((finding, index) => {
      const statusLabel = STATUS_LABELS[finding.status] ?? finding.status;
      lines.push(`### ${index + 1}. ${escapeInline(finding.title)}（${statusLabel}）`, "");

      lines.push("#### 漏洞原理", "");
      lines.push(escapeInline(finding.rootCause), "");
      if (finding.rootCauseLocation) lines.push(`- **根因位置**：${escapeInline(finding.rootCauseLocation)}`);
      if (finding.missingControl) lines.push(`- **缺失防护**：${escapeInline(finding.missingControl)}`);
      if (finding.rootCauseLocation || finding.missingControl) lines.push("");

      lines.push("#### 静态分析代码链路", "");
      if (finding.steps && finding.steps.length > 0) {
        finding.steps.forEach((step, stepIndex) => {
          const loc = formatStepLocation(step);
          const desc = escapeInline(step.description);
          lines.push(`${stepIndex + 1}. ${desc}${loc ? `（\`${loc}\`）` : ""}`);
        });
      } else if (finding.rootCauseLocation) {
        lines.push(`1. ${escapeInline(finding.rootCauseLocation)}`);
      } else if (finding.traceIds.length > 0) {
        finding.traceIds.forEach((traceId, traceIndex) => {
          lines.push(`${traceIndex + 1}. \`${escapeInline(traceId)}\``);
        });
      } else {
        lines.push("暂无细粒度调用步骤记录。");
      }
      lines.push("");

      lines.push("#### 可能造成的危害", "");
      lines.push(escapeInline(finding.impact), "");
      if (finding.impactBoundary) {
        lines.push(`- **影响边界**：${escapeInline(finding.impactBoundary)}`, "");
      }

      lines.push("#### 如何触发", "");
      if (finding.exploitScenario) {
        lines.push(escapeInline(finding.exploitScenario), "");
      }
      const triggerDetails: string[] = [];
      if (finding.attackerVector) {
        triggerDetails.push(`- **攻击入口**：${escapeInline(VECTOR_LABELS[finding.attackerVector] ?? finding.attackerVector)}`);
      }
      if (finding.taintedSource) {
        triggerDetails.push(`- **可控输入**：${escapeInline(finding.taintedSource)}`);
      }
      if (finding.sinkOperation) {
        triggerDetails.push(`- **危险落点**：${escapeInline(finding.sinkOperation)}`);
      }
      triggerDetails.push(`- **前提条件**：${finding.preconditions.length === 0 ? "无特殊前提" : finding.preconditions.map(escapeInline).join("；")}`);
      lines.push(...triggerDetails, "");

      if (finding.status === "needs-evidence" && finding.counterEvidence.length > 0) {
        lines.push(`- **待补充项**：${summarizeText(finding.counterEvidence.join("；"), 260)}`, "");
      }
    });
  }

  // 第二部分：组件与分析路径总表
  lines.push("## 二、已分析组件与路径", "");
  const rows = buildAnalyzedPathRows(input);
  if (rows.length === 0) {
    lines.push("暂无已分析的组件路径记录。", "");
  } else {
    lines.push("| 组件 | 分析路径 | 判定结论 | 说明 |");
    lines.push("|---|---|---|---|");
    for (const row of rows) {
      lines.push(
        `| ${escapeCell(row.component)} | ${escapeCell(summarizeText(row.path, 120))} | ${escapeCell(row.verdict)} | ${escapeCell(summarizeText(row.conclusion, 140))} |`,
      );
    }
    lines.push("");
  }

  const json = JSON.stringify({ counts, input }, null, 2);
  return { counts, json, markdown: `${lines.join("\n")}\n` };
}

function buildAnalyzedPathRows(input: ReportInput): ReportAnalyzedPath[] {
  if (input.analyzedPaths && input.analyzedPaths.length > 0) {
    return input.analyzedPaths.map(item => ({
      component: item.component,
      path: item.path,
      verdict: VERDICT_LABELS[item.verdict] ?? item.verdict,
      conclusion: item.conclusion,
    }));
  }
  const rows: ReportAnalyzedPath[] = [];
  if (input.verdictSummaries && input.verdictSummaries.length > 0) {
    for (const item of input.verdictSummaries) {
      rows.push({
        component: item.component ?? "—",
        path: item.targetKey,
        verdict: VERDICT_LABELS[item.verdict] ?? item.verdict,
        conclusion: item.conclusion,
      });
    }
    return rows;
  }
  for (const component of input.components) {
    rows.push({
      component: component.componentId,
      path: "组件入口排查",
      verdict: component.state === "converged" ? "已完成排查" : component.state,
      conclusion: component.summary?.trim() || (component.coverageGaps.length > 0 ? component.coverageGaps.join("；") : "已完成静态路径分析"),
    });
  }
  return rows;
}

function formatStepLocation(step: TraceStep): string {
  const fn = step.functionEntityKey.startsWith("sha256:")
    ? `${step.functionEntityKey.slice(0, 15)}…`
    : step.functionEntityKey;
  return step.pc === null || step.pc === undefined ? fn : `${fn}@${step.pc}`;
}

function summarizeText(value: string, maxLength: number): string {
  const cleaned = escapeInline(value)
    .replace(/（?ev:sha256:[0-9a-f]+(?:[,，/\s]+ev:sha256:[0-9a-f]+)*）?/gi, "")
    .replace(/\(\s*ev:sha256:[0-9a-f]+(?:[,，/\s]+ev:sha256:[0-9a-f]+)*\s*\)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  const slice = cleaned.slice(0, maxLength);
  const stop = Math.max(slice.lastIndexOf("。"), slice.lastIndexOf("；"), slice.lastIndexOf(". "));
  if (stop >= Math.floor(maxLength * 0.55)) return slice.slice(0, stop + 1).trim();
  return `${slice.trim()}…`;
}

function escapeInline(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function escapeCell(value: string): string {
  return escapeInline(value).replace(/\|/g, "\\|");
}
