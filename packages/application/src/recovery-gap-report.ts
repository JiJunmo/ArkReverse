import type { SourceResultV1 } from "@arkreverse/protocol";

const WORK_PACKAGES = {
  context: { name: "补齐类表、模块与捕获环境证据", estimatedDays: 3 },
  instruction: { name: "补齐已定位指令的通用语义与打印", estimatedDays: 3 },
  structure: { name: "补齐分支、Phi 与异常处理结构", estimatedDays: 5 },
  execution: { name: "修复读取、构图或执行失败", estimatedDays: 2 },
  syntax: { name: "修复可读整理与语法校验失败", estimatedDays: 2 },
  mapping: { name: "补齐已生成代码的位置关联", estimatedDays: 2 },
} as const;

function workPackage(category: keyof typeof WORK_PACKAGES, message: string) {
  if (/reviewed semantics|OpaqueOp/.test(message))
    return { id: "unreviewed-semantics", category: "instruction", name: "定位并补齐未审查指令语义", estimatedDays: 3 };
  if (/Dyn\.Bit(?:Or|And|Xor)|Dyn\.(?:Shl|Shr|Ashr)/.test(message))
    return { id: "bitwise", category: "instruction", name: "补齐位运算通用表达式", estimatedDays: 1 };
  if (/Control\.If|comparison-versus-zero/.test(message))
    return { id: "conditional-branches", category: "structure", name: "补齐未覆盖的条件分支形态", estimatedDays: 3 };
  if (/exception handler|finally/.test(message))
    return { id: "exception-regions", category: "structure", name: "补齐多异常处理区结构", estimatedDays: 5 };
  if (/Referenced function body/.test(message))
    return { id: "dependent-function-bodies", category: "structure", name: "追踪被引用函数失败并补齐依赖", estimatedDays: 2 };
  if (/Literal buffer.*unavailable|Literal tag.*source mapping/.test(message))
    return { id: "literal-buffer-context", category: "context", name: "补齐字面量缓冲区与方法引用上下文", estimatedDays: 3 };
  return { id: category, category, ...WORK_PACKAGES[category] };
}

/** Counts unique functions, not opcode occurrences or repeated diagnostics. No speculative success percentage. */
export function recoveryGapReport(results: readonly SourceResultV1[], totalUnits: number) {
  const seen = new Set<string>();
  const failures: { entityKey: string; name: string; path: string; state: string; diagnostics: SourceResultV1["diagnostics"] }[] = [];
  const counts = { generated: 0, unsupported: 0, failed: 0, "no-body": 0 };
  const packages = new Map<string, { functions: Set<string>; exclusive: Set<string>; reasons: Map<string, Set<string>> }>();
  const plans = new Map<string, ReturnType<typeof workPackage>>();
  const examples = new Map<string, { entityKey: string; name: string; path: string }>();
  const revisions = new Map<string, string>();
  for (const result of results) {
    if (result.identity.sourceMode !== "readable-js") throw new Error("Gap reports require readable-js views");
    const previous = revisions.get(result.identity.sourceUnitKey);
    if (previous !== undefined && previous !== result.sourceId) throw new Error("Gap reports cannot mix source revisions");
    revisions.set(result.identity.sourceUnitKey, result.sourceId);
    for (const fn of result.functions) examples.set(fn.entityKey,
      { entityKey: fn.entityKey, name: fn.displayName, path: result.logicalPath });
  }
  for (const result of results) for (const fn of result.functions) {
    if (seen.has(fn.entityKey)) continue; seen.add(fn.entityKey); counts[fn.state]++;
    if (fn.state !== "unsupported" && fn.state !== "failed") continue;
    if (failures.length < 200) failures.push({ entityKey: fn.entityKey, name: fn.displayName,
      path: result.logicalPath, state: fn.state, diagnostics: fn.diagnostics });
    const groups = new Set(fn.diagnostics.map(diagnostic => workPackage(diagnostic.category, diagnostic.message).id));
    for (const id of groups) {
      let item = packages.get(id);
      if (item === undefined) { item = { functions: new Set(), exclusive: new Set(), reasons: new Map() }; packages.set(id, item); }
      item.functions.add(fn.entityKey); if (groups.size === 1) item.exclusive.add(fn.entityKey);
      for (const diagnostic of fn.diagnostics.filter(value => workPackage(value.category, value.message).id === id)) {
        plans.set(id, workPackage(diagnostic.category, diagnostic.message));
        const reason = diagnostic.message.replace(/sha256:[0-9a-f]{64}(?:@[^ ]+)?/g, "<entity>");
        const functions = item.reasons.get(reason) ?? new Set<string>(); functions.add(fn.entityKey); item.reasons.set(reason, functions);
      }
    }
  }
  const ranked = [...packages].map(([id, item]) => {
    const plan = plans.get(id)!;
    return { ...plan, affectedFunctions: item.functions.size, singlePackageFunctions: item.exclusive.size,
      dependsOnCalleeRecovery: id === "dependent-function-bodies",
      priorityScore: id === "dependent-function-bodies" ? 0 : Number((item.exclusive.size / plan.estimatedDays).toFixed(3)),
      examples: [...item.functions].slice(0, 10).map(key => examples.get(key)!),
      reasons: [...item.reasons].map(([reason, functions]) => ({ reason, functions: functions.size })).sort((a,b) => b.functions-a.functions) };
  }).sort((a,b) => b.priorityScore-a.priorityScore || b.affectedFunctions-a.affectedFunctions || a.id.localeCompare(b.id));
  const blockers = failures.map(item => {
    const dependencies = [...new Set(item.diagnostics.flatMap(diagnostic => {
      const match = /Referenced function body (\S+) cannot be emitted/.exec(diagnostic.message);
      return match === null ? [] : [match[1]!];
    }))];
    const independent = item.diagnostics.some(diagnostic => !/Referenced function body/.test(diagnostic.message));
    return { entityKey: item.entityKey,
      classification: dependencies.length === 0 ? "root" : independent ? "mixed" : "dependency",
      dependencies: dependencies.map(entityKey => ({ entityKey, inspected: examples.has(entityKey) })) };
  });
  return { schemaVersion: 1, kind: "recovery-gap-report", coverage: {
    totalSourceUnits: totalUnits, inspectedSourceUnits: new Set(results.map(view => view.identity.sourceUnitKey)).size,
    complete: new Set(results.map(view => view.identity.sourceUnitKey)).size === totalUnits,
    uniqueFunctions: seen.size, ...counts }, ranked,
    failureList: { items: failures, returned: failures.length, total: counts.unsupported + counts.failed,
      truncated: counts.unsupported + counts.failed > failures.length, limit: 200 },
    blockers: { items: blockers, returned: blockers.length, total: counts.unsupported + counts.failed,
      truncated: counts.unsupported + counts.failed > blockers.length,
      note: "Root means no referenced-body diagnostic, not a proven sole semantic cause; out-of-panel dependencies remain unknown." },
    topThree: ranked.filter(item => !item.dependsOnCalleeRecovery).slice(0, 3),
    notes: ["单一工作包受影响函数仍不等于修复后必然成功；每个规则需独立验证。",
      "分类根据真实失败阶段与原因文本，排序仅适用于当前抽样范围，不是全应用支持率。",
      "工时为规划估算，按唯一受影响函数/人日排序，不按指令出现次数排序。", "多个原因的函数可出现在多个工作包中，不能相加为不支持函数总数。"] };
}
