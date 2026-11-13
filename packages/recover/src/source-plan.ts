import type { AstFunctionPlan, SirFunction } from "@arkreverse/sir";
import { analyzeAsyncProtocol, planFunctionControlFlow, type AsyncProtocolAnalysis } from "./control-flow-plan.js";
import { planFunctionExpressions } from "./expression-plan.js";

/** One revision-bound decision transaction. Printers consume it without selecting a second strategy. */
export function planFunctionEmission(fn: SirFunction, ast: AstFunctionPlan,
  options: Parameters<typeof planFunctionExpressions>[2] & { readonly asyncProtocol?: AsyncProtocolAnalysis; readonly regionRecovery?: boolean }) {
  if (fn.functionId !== ast.functionId || fn.graphRevision !== ast.graphRevision)
    throw new Error("Emission input belongs to another function revision");
  const flow = planFunctionControlFlow(fn, ast, options.asyncProtocol ?? analyzeAsyncProtocol(fn), undefined, !!options.regionRecovery);
  const expressions = planFunctionExpressions(fn, ast, options);
  return { functionId: fn.functionId, graphRevision: fn.graphRevision, flow, expressions };
}
