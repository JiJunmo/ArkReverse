import { buildBytecodeCfg, type BytecodeSemanticsCatalog, type RawSnapshotFunction } from "@arkreverse/abckit";
import { buildRawCfgGraphData, type RawCfgFunctionContext } from "./import-raw-cfg.js";
import { lowerSirFunctions } from "./lower.js";
import type { SirProgramV1 } from "./model.js";
import { buildSirFunctions } from "./sir.js";
import { validateImportedGraphStructure, validateSirStructure } from "./validate.js";

/** In-process SSA for reference extraction. Origin IDs are local to this graph. */
export type SirReferenceGraph = Pick<SirProgramV1, "functions" | "originSets">;

export interface RawCfgReferenceGraphOptions {
  readonly validate?: boolean;
}

export function buildRawCfgReferenceGraph(method: RawSnapshotFunction, catalog: BytecodeSemanticsCatalog,
                                          context: RawCfgFunctionContext,
                                          options: RawCfgReferenceGraphOptions = {}): SirReferenceGraph {
  const shouldValidate = options.validate !== false;
  const imported = buildRawCfgGraphData(method, buildBytecodeCfg(method), catalog, context,
    (_origin, ordinal) => `origin:${ordinal}`);
  if (shouldValidate) {
    const importedErrors = validateImportedGraphStructure(imported, context.artifactId);
    if (importedErrors.length > 0) throw new Error(`Raw CFG import invariant failure: ${importedErrors.join("; ")}`);
  }

  const functions = lowerSirFunctions(buildSirFunctions(imported.functions), catalog, "raw-bytecode-cfg");
  const graph = { functions, originSets: imported.originSets };
  if (shouldValidate) {
    const errors = validateSirStructure(graph, context.artifactId);
    if (errors.length > 0) throw new Error(`SIR invariant failure: ${errors.join("; ")}`);
  }
  return graph;
}
