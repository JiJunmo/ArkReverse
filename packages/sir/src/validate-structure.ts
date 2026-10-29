import type { SirAnalysisV1 } from "./analysis-model.js";
import { canonicalHash, canonicalJson } from "./canonical.js";
import type { SirProgramV1 } from "./model.js";
import type { SirScheduleV1 } from "./schedule-model.js";
import type { FunctionStructure, RecoveredRegion, SirStructureV1, StructureItem } from "./structure-model.js";

export function validateSirStructure(structure: SirStructureV1, program?: SirProgramV1,
                                     analysis?: SirAnalysisV1, schedule?: SirScheduleV1): readonly string[] {
  const errors: string[] = [];
  if (structure.schemaVersion !== 1 || structure.kind !== "sir-structure" ||
      structure.canonicalization !== "canonical-json-v1") errors.push("SIR structure envelope is invalid");
  const { structureId: _id, ...unsigned } = structure;
  if (structure.structureId !== canonicalHash(unsigned)) errors.push("structureId does not match canonical content");
  if (program !== undefined && (structure.sirId !== program.sirId || structure.sirStatus !== program.status ||
      structure.sirSemantics !== program.semantics)) errors.push("structure source identity or status differs from SIR");
  if (analysis !== undefined && (structure.analysisId !== analysis.analysisId || structure.sirId !== analysis.sirId)) {
    errors.push("structure source identity differs from analysis");
  }
  if (schedule !== undefined && (structure.scheduleId !== schedule.scheduleId || structure.sirId !== schedule.sirId ||
      structure.analysisId !== schedule.analysisId)) errors.push("structure source identity differs from schedule");
  if (program !== undefined && structure.functions.length !== program.functions.length) {
    errors.push("structure function inventory differs from SIR");
  }

  for (const fn of structure.functions) validateFunction(fn, program, analysis, schedule, errors);
  const regions = structure.functions.flatMap((item) => item.regions);
  const transfers = structure.functions.flatMap((item) => item.transfers);
  const degraded = regions.filter((item) => item.status === "degraded");
  const blockCount = structure.functions.reduce((count, item) => count + collectLeaves(item.body, item.regions, [], errors).length, 0);
  const expectedCoverage = { functions: structure.functions.length, blocks: blockCount, edges: transfers.length,
    sequences: regions.filter((item) => item.kind === "sequence").length,
    ifs: regions.filter((item) => item.kind === "if").length,
    switches: regions.filter((item) => item.kind === "switch").length,
    loops: regions.filter((item) => item.kind === "loop").length,
    degradedRegions: degraded.length, degradedBlocks: new Set(degraded.flatMap((item) => item.blockIds)).size,
    unclassifiedTransfers: transfers.filter((item) => item.kind === "unclassified").length };
  if (canonicalJson(expectedCoverage) !== canonicalJson(structure.coverage)) {
    errors.push("SIR structure coverage differs from contents");
  }
  return [...new Set(errors)];
}

function validateFunction(fn: FunctionStructure, program: SirProgramV1 | undefined, analysis: SirAnalysisV1 | undefined,
                          schedule: SirScheduleV1 | undefined, errors: string[]): void {
  const source = program?.functions.find((item) => item.functionId === fn.functionId);
  const facts = analysis?.functions.find((item) => item.functionId === fn.functionId);
  const scheduled = schedule?.functions.find((item) => item.functionId === fn.functionId);
  if (program !== undefined && (source === undefined || source.graphRevision !== fn.graphRevision ||
      source.entryBlockId !== fn.entryBlockId)) errors.push(`structure function ${fn.functionId} differs from SIR`);
  if (analysis !== undefined && (facts === undefined || facts.graphRevision !== fn.graphRevision)) {
    errors.push(`structure function ${fn.functionId} differs from analysis`);
  }
  if (schedule !== undefined && (scheduled === undefined || scheduled.graphRevision !== fn.graphRevision)) {
    errors.push(`structure function ${fn.functionId} differs from schedule`);
  }
  const sourceBlockIds = new Set(source?.blocks.map((item) => item.blockId) ?? []);
  const sourceEdges = new Map(source?.edges.map((item) => [item.edgeId, item]) ?? []);
  const regionIds = new Set(fn.regions.map((item) => item.regionId));
  if (regionIds.size !== fn.regions.length) errors.push(`structure function ${fn.functionId} has duplicate region IDs`);
  const leaves = collectLeaves(fn.body, fn.regions, [], errors);
  if (new Set(leaves).size !== leaves.length) errors.push(`structure function ${fn.functionId} owns a block more than once`);
  if (source !== undefined && (leaves.length !== source.blocks.length || leaves.some((id) => !sourceBlockIds.has(id)))) {
    errors.push(`structure function ${fn.functionId} block inventory differs from SIR`);
  }
  for (const region of fn.regions) {
    const regionLeaves = collectLeaves(region.items, fn.regions, [region.regionId], errors);
    if (canonicalJson(regionLeaves) !== canonicalJson(region.blockIds)) {
      errors.push(`structure region ${region.regionId} aggregate blocks differ from its items`);
    }
    if (region.blockIds.some((id) => !sourceBlockIds.has(id))) errors.push(`structure region ${region.regionId} has a dangling block`);
    if (region.headerBlockId !== null && !region.blockIds.includes(region.headerBlockId)) {
      errors.push(`structure region ${region.regionId} has a header outside the region`);
    }
    if (region.joinBlockId !== null && !sourceBlockIds.has(region.joinBlockId)) {
      errors.push(`structure region ${region.regionId} has a dangling join`);
    }
    if ((region.kind === "fallback") !== (region.status === "degraded")) {
      errors.push(`structure region ${region.regionId} has inconsistent recovery status`);
    }
    validateRegionEvidence(region, source, facts, sourceEdges, errors);
  }
  const transferIds = new Set(fn.transfers.map((item) => item.edgeId));
  if (transferIds.size !== fn.transfers.length) errors.push(`structure function ${fn.functionId} has duplicate transfers`);
  if (source !== undefined && (fn.transfers.length !== source.edges.length ||
      fn.transfers.some((item) => !sourceEdges.has(item.edgeId)))) {
    errors.push(`structure function ${fn.functionId} transfer inventory differs from SIR`);
  }
  for (const transfer of fn.transfers) {
    const edge = sourceEdges.get(transfer.edgeId);
    const fact = facts?.edges.find((item) => item.edgeId === transfer.edgeId);
    const region = fn.regions.find((item) => item.regionId === transfer.regionId);
    if (edge !== undefined && (transfer.fromBlockId !== edge.fromBlockId || transfer.toBlockId !== edge.toBlockId)) {
      errors.push(`structure transfer ${transfer.edgeId} changes its endpoints`);
    }
    if (transfer.regionId !== null && !regionIds.has(transfer.regionId)) {
      errors.push(`structure transfer ${transfer.edgeId} has a dangling region`);
    }
    if (transfer.kind === "unclassified" && transfer.evidence !== "insufficient-evidence") {
      errors.push(`structure transfer ${transfer.edgeId} overstates its evidence`);
    }
    if (transfer.kind === "next" && fact?.kind !== "unconditional" && fact?.kind !== "fallthrough") {
      errors.push(`structure transfer ${transfer.edgeId} is not a proven next edge`);
    }
    if ((transfer.kind === "if-true" || transfer.kind === "if-false") &&
        (region?.kind !== "if" || !region.arms.some((item) => item.edgeIds.includes(transfer.edgeId) &&
          item.kind === (transfer.kind === "if-true" ? "true" : "false")))) {
      errors.push(`structure transfer ${transfer.edgeId} is not backed by its if arm`);
    }
    if (transfer.kind === "switch-case" && (region?.kind !== "switch" ||
        !region.arms.some((item) => item.edgeIds.includes(transfer.edgeId)))) {
      errors.push(`structure transfer ${transfer.edgeId} is not backed by its switch arm`);
    }
    if (transfer.kind === "continue" && (region?.kind !== "loop" ||
        !region.continueEdgeIds.includes(transfer.edgeId))) errors.push(`structure transfer ${transfer.edgeId} is not a loop continue`);
    if (transfer.kind === "break" && (region?.kind !== "loop" ||
        !region.breakEdgeIds.includes(transfer.edgeId))) errors.push(`structure transfer ${transfer.edgeId} is not a loop break`);
    if (transfer.kind === "loop-body" && (region?.kind !== "loop" || edge?.fromBlockId !== region.headerBlockId ||
        !region.blockIds.includes(edge?.toBlockId ?? ""))) errors.push(`structure transfer ${transfer.edgeId} is not a loop body edge`);
    if (transfer.kind === "loop-exit" && (region?.kind !== "loop" || edge?.fromBlockId !== region.headerBlockId ||
        region.blockIds.includes(edge?.toBlockId ?? ""))) errors.push(`structure transfer ${transfer.edgeId} is not a loop exit`);
    if (transfer.kind === "exception" && fact?.kind !== "exception") errors.push(`structure transfer ${transfer.edgeId} lacks exception evidence`);
    if (transfer.kind === "resume" && fact?.kind !== "resume") errors.push(`structure transfer ${transfer.edgeId} lacks resume evidence`);
  }
}

function validateRegionEvidence(region: RecoveredRegion, source: SirProgramV1["functions"][number] | undefined,
                                facts: SirAnalysisV1["functions"][number] | undefined,
                                edges: ReadonlyMap<string, SirProgramV1["functions"][number]["edges"][number]>,
                                errors: string[]): void {
  if (region.kind === "if") {
    if (region.arms.length !== 2 || !region.arms.some((item) => item.kind === "true") ||
        !region.arms.some((item) => item.kind === "false") || region.joinBlockId === null) {
      errors.push(`if region ${region.regionId} lacks two evidenced arms or a join`);
    }
    for (const item of region.arms) for (const id of item.edgeIds) {
      const fact = facts?.edges.find((edge) => edge.edgeId === id);
      const edge = edges.get(id);
      if (edge?.fromBlockId !== region.headerBlockId || fact?.kind !== item.kind) {
        errors.push(`if region ${region.regionId} arm ${id} lacks matching branch evidence`);
      }
    }
  }
  if (region.kind === "switch") for (const item of region.arms) for (const id of item.edgeIds) {
    if (facts?.edges.find((edge) => edge.edgeId === id)?.kind !== "switch-case") {
      errors.push(`switch region ${region.regionId} arm ${id} lacks switch evidence`);
    }
  }
  if (region.kind === "loop") {
    const loop = facts?.naturalLoops.find((item) => item.headerBlockId === region.headerBlockId &&
      canonicalJson(item.blockIds) === canonicalJson(region.blockIds));
    if (loop === undefined) errors.push(`loop region ${region.regionId} is not backed by a natural loop`);
    for (const id of region.continueEdgeIds) {
      const edge = edges.get(id);
      if (edge === undefined || edge.toBlockId !== region.headerBlockId || !region.blockIds.includes(edge.fromBlockId)) {
        errors.push(`loop region ${region.regionId} has an invalid continue edge`);
      }
    }
    for (const id of region.breakEdgeIds) {
      const edge = edges.get(id);
      if (edge === undefined || !region.blockIds.includes(edge.fromBlockId) || region.blockIds.includes(edge.toBlockId)) {
        errors.push(`loop region ${region.regionId} has an invalid break edge`);
      }
    }
  }
  for (const arm of region.arms) {
    if (source !== undefined && !source.blocks.some((item) => item.blockId === arm.entryBlockId)) {
      errors.push(`structure region ${region.regionId} has a dangling arm entry`);
    }
    if (arm.blockIds.some((id) => !region.blockIds.includes(id))) {
      errors.push(`structure region ${region.regionId} arm escapes the region`);
    }
    if (arm.edgeIds.some((id) => !edges.has(id))) errors.push(`structure region ${region.regionId} has a dangling arm edge`);
  }
}

function collectLeaves(items: readonly StructureItem[], regions: readonly RecoveredRegion[], stack: readonly string[],
                       errors: string[]): string[] {
  const byId = new Map(regions.map((item) => [item.regionId, item]));
  const result: string[] = [];
  for (const item of items) {
    if (item.kind === "block") { result.push(item.id); continue; }
    const region = byId.get(item.id);
    if (region === undefined) { errors.push(`structure item refers to unknown region ${item.id}`); continue; }
    if (stack.includes(item.id)) { errors.push(`structure region nesting contains a cycle at ${item.id}`); continue; }
    result.push(...collectLeaves(region.items, regions, [...stack, item.id], errors));
  }
  return result;
}
