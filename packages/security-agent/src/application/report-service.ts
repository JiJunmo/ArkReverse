import type { RunUsage, TraceVerdict } from "../domain/analysis-result.js";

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
  readonly rootCause: string;
  readonly impact: string;
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
  readonly counterEvidence: readonly string[];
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
  readonly verdictSummaries?: readonly { readonly targetKey: string; readonly verdict: string; readonly conclusion: string }[] | undefined;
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

const STATUS_ORDER: readonly ReportFindingStatus[] = [
  "confirmed-dynamic",
  "supported-static",
  "candidate",
  "needs-evidence",
  "rejected",
];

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

  const lines: string[] = [];
  lines.push(`# 安全分析报告 ${escapeInline(input.runId)}`, "");
  lines.push("## 输入与快照", "");
  lines.push(`- 项目：${escapeInline(input.projectId)}`);
  lines.push(`- 快照：${escapeInline(input.snapshotId)}`);
  lines.push(`- 运行配置：${escapeInline(input.runConfigHash)}`);
  lines.push(`- 停止原因：${escapeInline(input.stopReason)}`);
  lines.push(`- 工具 / 模型 / 规则：${escapeInline(input.toolVersion)} / ${escapeInline(input.modelVersion)} / ${escapeInline(input.ruleVersion)}`);
  lines.push("");
  lines.push("## 统计", "");
  lines.push(`- 组件：${counts.components}`);
  lines.push(`- 已完成轮次：${counts.rounds}`);
  if (input.usage) {
    lines.push(`- 模型用量：输入 ${input.usage.total.inputTokens ?? 0} Token，输出 ${input.usage.total.outputTokens ?? 0} Token，${input.usage.total.modelCalls ?? 0} 次请求；用量仅统计`);
    for (const agent of input.usage.agents) lines.push(`- Agent ${escapeInline(agent.agentId)}（${agent.role}）：输入 ${agent.usage.inputTokens ?? 0}，输出 ${agent.usage.outputTokens ?? 0}，未结算或未知估算 ${agent.usage.reservedTokens + agent.usage.unknownTokens}`);
  }
  lines.push(`- 风险点：${counts.risks}`);
  if (input.traceVerdicts) {
    const v = input.traceVerdicts;
    lines.push(`- 风险处置分布：可利用 ${v.exploitable} / 强守卫阻断 ${v.guarded} / 预期行为 ${v["expected-behavior"]} / 外部缺口 ${v["external-gap"]}`);
  }
  if (input.contractCount !== undefined && input.contractCount > 0) {
    lines.push(`- 复用安全合约：${input.contractCount} 条`);
  }
  lines.push(`- 漏洞：${counts.findings}`);
  for (const status of STATUS_ORDER) lines.push(`  - ${status}：${findingsByStatus[status]}`);
  lines.push("");

  lines.push("## 组件轮次", "");
  lines.push("| 组件 | 状态 | 轮次 | 新增序列 | 空轮 | 停止 |");
  lines.push("|---|---|---|---|---|---|");
  for (const component of input.components) {
    lines.push(
      `| ${escapeCell(component.componentId)} | ${escapeCell(component.state)} | ${component.roundsCompleted} `
      + `| ${escapeCell(component.perRoundNew.join(","))} | ${component.emptyStreak} | ${escapeCell(component.stopReason)} |`,
    );
  }
  lines.push("");

  lines.push("## 风险点", "");
  if (input.risks.length === 0) lines.push("未登记风险点。");
  else {
    lines.push("| 风险 | 类别 | 读写 | 位置 | 状态 | 组件 |");
    lines.push("|---|---|---|---|---|---|");
    for (const risk of input.risks) {
      lines.push(
        `| ${escapeCell(risk.riskId)} | ${escapeCell(risk.operationKind)} | ${escapeCell(risk.dataRole)} `
        + `| ${escapeCell(`${risk.artifactId}:${risk.functionEntityKey}@${risk.pc}`)} `
        + `| ${escapeCell(risk.status)} | ${escapeCell(risk.componentIds.join(", "))} |`,
      );
    }
  }
  lines.push("");

  lines.push("## 候选与漏洞", "");
  if (input.findings.length === 0) lines.push("没有达到候选或确认条件的漏洞。风险点仍需按上表保留。");
  else {
    for (const finding of input.findings) {
      lines.push(`### ${escapeInline(finding.title)} (${finding.status})`, "");
      lines.push(`- 标识：${escapeInline(finding.findingId)}`);
      if (finding.attackerVector) lines.push(`- 攻击载体：${escapeInline(finding.attackerVector)}`);
      if (finding.taintedSource) lines.push(`- 可控输入：${escapeInline(finding.taintedSource)}`);
      if (finding.sinkOperation) lines.push(`- 危险落点：${escapeInline(finding.sinkOperation)}`);
      if (finding.securityEffect) lines.push(`- 恶意后果：${escapeInline(finding.securityEffect)}`);
      lines.push(`- 根因：${escapeInline(finding.rootCause)}`);
      lines.push(`- 影响：${escapeInline(finding.impact)}`);
      if (finding.exploitScenario) lines.push(`- 利用场景：${escapeInline(finding.exploitScenario)}`);
      lines.push(`- 前提：${finding.preconditions.length === 0 ? "无" : finding.preconditions.map(escapeInline).join("；")}`);
      lines.push(`- 链路：${finding.traceIds.length === 0 ? "无" : finding.traceIds.map(escapeInline).join(", ")}`);
      lines.push(`- 反证：${finding.counterEvidence.length === 0 ? "无" : finding.counterEvidence.map(escapeInline).join("；")}`);
      lines.push("");
    }
  }
  if (input.contractSummaries?.length) {
    lines.push("", "## 复用安全合约", "");
    for (const c of input.contractSummaries) {
      lines.push(`- **${escapeInline(c.symbolName)}**（${escapeInline(c.contractKind)} / ${escapeInline(c.trustVerdict)}）：${escapeInline(c.taintSummary)}`);
    }
    lines.push("");
  }
  if (input.verdictSummaries?.length) {
    lines.push("## 路径处置结论", "");
    for (const v of input.verdictSummaries) {
      lines.push(`- **[${escapeInline(v.verdict)}] ${escapeInline(v.targetKey)}**：${escapeInline(v.conclusion)}`);
    }
    lines.push("");
  }

  lines.push("## 覆盖与限制", "");
  lines.push(`- 已查函数：${input.coverage.searchedFunctions}`);
  lines.push(`- 总函数：${input.coverage.totalFunctions === null ? "未知" : input.coverage.totalFunctions}`);
  lines.push(`- 截断：${input.coverage.truncated ? "是" : "否"}`);
  const gaps = [...input.coverage.gaps, ...input.components.flatMap(component => component.coverageGaps)];
  lines.push(`- 覆盖缺口：${gaps.length === 0 ? "无" : gaps.map(escapeInline).join("；")}`);
  lines.push("");

  const json = JSON.stringify({ counts, input }, null, 2);
  return { counts, json, markdown: `${lines.join("\n")}\n` };
}

function escapeInline(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function escapeCell(value: string): string {
  return escapeInline(value).replace(/\|/g, "\\|");
}
