import { analyzeSir, buildSirAst, scheduleSir, structureSir, type SirProgramV1 } from "@arkreverse/sir";
import { printLowLevelSource } from "@arkreverse/printer";
export { extractFunctionSource, extractFunctionSourceLocation } from "@arkreverse/source";
import type { FunctionView, GraphEdge, GraphNode, GraphRegion } from "./model.js";

interface RawInstruction {
  readonly pc?: string;
  readonly opcode?: { readonly name?: string; readonly value?: number };
  readonly operands?: readonly RawOperand[];
  readonly canThrow?: boolean;
  readonly terminator?: boolean;
}

interface RawOperand {
  readonly kind?: string;
  readonly value?: string;
  readonly signedValue?: string;
  readonly reference?: { readonly entityId?: string | null; readonly kind?: string };
}

interface RawFunction {
  readonly entityId?: string;
  readonly name?: string;
  readonly code?: { readonly byteLength?: string; readonly decode?: { readonly instructions?: readonly RawInstruction[] } };
  readonly exceptions?: readonly unknown[];
  readonly debug?: unknown;
}

interface CfgBlock {
  readonly blockKey: string;
  readonly startPc?: string;
  readonly endPcExclusive?: string;
  readonly instructionKeys?: readonly string[];
  readonly reachable?: boolean;
}

interface CfgEdge {
  readonly edgeKey?: string;
  readonly edgeId?: string;
  readonly fromBlockKey?: string;
  readonly toBlockKey?: string;
  readonly sourceBlockKey?: string;
  readonly targetBlockKey?: string;
  readonly kind?: string;
  readonly evidence?: string;
}

interface CfgFunction {
  readonly functionEntityId?: string;
  readonly entryBlockKey?: string | null;
  readonly blocks?: readonly CfgBlock[];
  readonly edges?: readonly CfgEdge[];
  readonly coverage?: unknown;
  readonly diagnostics?: readonly unknown[];
}

export function formatRawFunction(raw: RawFunction): string {
  return formatRawFunctionWithLocations(raw).content;
}

export function formatRawFunctionWithLocations(raw: RawFunction): {
  readonly content: string;
  readonly instructions: readonly { readonly pc: string; readonly start: number; readonly end: number }[];
} {
  const instructions = raw.code?.decode?.instructions ?? [];
  let content = `${[
    `function ${raw.name ?? "<unnamed>"}  entity=${raw.entityId ?? "unknown"}`,
    `code bytes=${raw.code?.byteLength ?? "unknown"}  instructions=${instructions.length}`,
    "",
  ].join("\n")}\n`;
  const locations: { pc: string; start: number; end: number }[] = [];
  for (const instruction of instructions) {
    const pc = (instruction.pc ?? "?").padStart(6, "0");
    const opcode = instruction.opcode?.name ?? `opcode_${instruction.opcode?.value ?? "?"}`;
    const operands = (instruction.operands ?? []).map(formatRawOperand).join(", ");
    const flags = [instruction.canThrow === true ? "throws" : "", instruction.terminator === true ? "terminator" : ""]
      .filter(Boolean).join(", ");
    const line = `${pc}  ${opcode.padEnd(30)}${operands}${flags.length === 0 ? "" : `  ; ${flags}`}`.trimEnd();
    const start = content.length; content += `${line}\n`;
    if (instruction.pc !== undefined) locations.push({ pc: instruction.pc, start, end: start + line.length });
  }
  return { content, instructions: locations };
}

function formatRawOperand(operand: RawOperand): string {
  const value = operand.signedValue ?? operand.value ?? "?";
  const reference = operand.reference === undefined ? "" :
    ` -> ${operand.reference.kind ?? "entity"}:${operand.reference.entityId ?? "?"}`;
  return `${operand.kind ?? "operand"}(${value})${reference}`;
}

export function formatCfgFunction(cfg: CfgFunction): FunctionView {
  const blocks = cfg.blocks ?? [];
  const edges = cfg.edges ?? [];
  const nodes: GraphNode[] = blocks.map((block) => ({
    id: block.blockKey,
    label: block.blockKey === cfg.entryBlockKey ? "入口块" : shortEntity(block.blockKey),
    detail: `PC ${block.startPc ?? "?"}–${block.endPcExclusive ?? "?"} · ${block.instructionKeys?.length ?? 0} 条指令`,
    reachable: block.reachable !== false,
  }));
  const graphEdges: GraphEdge[] = edges.flatMap((edge, index) => {
    const from = edge.fromBlockKey ?? edge.sourceBlockKey;
    const to = edge.toBlockKey ?? edge.targetBlockKey;
    if (from === undefined || to === undefined) return [];
    return [{ id: edge.edgeKey ?? edge.edgeId ?? `edge-${index}`, from, to,
      kind: edge.kind ?? "normal", label: edge.evidence ?? edge.kind ?? "" }];
  });
  const content = [
    `function entity=${cfg.functionEntityId ?? "unknown"}`,
    `blocks=${blocks.length}  edges=${graphEdges.length}`,
    "",
    ...blocks.flatMap((block) => [
      `${block.blockKey === cfg.entryBlockKey ? "entry " : ""}block ${shortEntity(block.blockKey)} ` +
        `[pc ${block.startPc ?? "?"}..${block.endPcExclusive ?? "?"}) reachable=${block.reachable !== false}`,
      `  instructions: ${(block.instructionKeys ?? []).map(shortEntity).join(", ") || "none"}`,
    ]),
    "",
    ...graphEdges.map((edge) => `${shortEntity(edge.from)} -> ${shortEntity(edge.to)}  ${edge.kind} ${edge.label}`.trimEnd()),
  ].join("\n");
  return { view: "cfg", language: "cfg", content: `${content}\n`,
    filename: `${cfg.functionEntityId ?? "function"}.cfg.txt`,
    graph: { entryNodeId: cfg.entryBlockKey ?? null, nodes, edges: graphEdges,
      regions: deriveCfgRegions(nodes, graphEdges, cfg.entryBlockKey ?? null) } };
}

export function formatSirProgram(program: SirProgramV1, entityId: string): string {
  const analysis = analyzeSir(program);
  const schedule = scheduleSir(program, analysis);
  const structure = structureSir(program, analysis, schedule);
  const ast = buildSirAst(program, analysis, schedule, structure);
  const output = printLowLevelSource(program, ast);
  if (output.text.length > 0) return output.text;
  return `function ${entityId}\n\n${JSON.stringify(program, null, 2)}\n`;
}

export function formatDetails(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function shortEntity(value: string): string {
  const block = value.lastIndexOf("@block:");
  if (block >= 0) return `block:${value.slice(block + 7)}`;
  const pc = value.lastIndexOf("@pc:");
  if (pc >= 0) return `pc:${value.slice(pc + 4)}`;
  return value.length <= 28 ? value : `${value.slice(0, 12)}…${value.slice(-8)}`;
}

function deriveCfgRegions(nodes: readonly GraphNode[], edges: readonly GraphEdge[],
                          entryNodeId: string | null): readonly GraphRegion[] {
  const order = new Map(nodes.map((node, index) => [node.id, index]));
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const normal = edges.filter((edge) => !edge.kind.toLocaleLowerCase().includes("exception"));
  const assigned = new Set<string>(); const regions: GraphRegion[] = []; let serial = 0;
  const add = (kind: GraphRegion["kind"], nodeIds: readonly string[], evidence: GraphRegion["evidence"],
               label: string, detail: string): void => {
    const stable = [...nodeIds].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    if (stable.length < 2 || stable.some((id) => assigned.has(id))) return;
    stable.forEach((id) => assigned.add(id));
    regions.push({ id: `cfg-region-${kind}-${serial++}`, kind, label, detail, nodeIds: stable, evidence,
      collapsedByDefault: nodes.length >= 20 || stable.length >= 3 });
  };

  for (const component of stronglyConnectedComponents(nodes.map((node) => node.id), normal)) {
    const members = new Set(component);
    const cyclic = component.length > 1 || normal.some((edge) => edge.from === edge.to && members.has(edge.from));
    if (!cyclic || component.length < 2) continue;
    const entries = new Set(normal.filter((edge) => members.has(edge.to) && !members.has(edge.from)).map((edge) => edge.to));
    if (entryNodeId !== null && members.has(entryNodeId)) entries.add(entryNodeId);
    const irreducible = entries.size > 1;
    add(irreducible ? "irreducible" : "cyclic", component, "strongly-connected-component",
      irreducible ? "多入口循环区域" : "循环区域",
      `${component.length} 个基本块 · ${entries.size} 个入口`);
  }

  const unreachable = new Set(nodes.filter((node) => !node.reachable && !assigned.has(node.id)).map((node) => node.id));
  const weak = new Map<string, string[]>();
  for (const id of unreachable) weak.set(id, []);
  for (const edge of edges) if (unreachable.has(edge.from) && unreachable.has(edge.to)) {
    weak.get(edge.from)!.push(edge.to); weak.get(edge.to)!.push(edge.from);
  }
  const seenUnreachable = new Set<string>();
  for (const id of [...unreachable].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))) {
    if (seenUnreachable.has(id)) continue;
    const component: string[] = []; const queue = [id]; seenUnreachable.add(id);
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!; component.push(current);
      for (const next of weak.get(current) ?? []) if (!seenUnreachable.has(next)) {
        seenUnreachable.add(next); queue.push(next);
      }
    }
    add("unreachable", component, "reachability", "不可达区域", `${component.length} 个不可达基本块`);
  }

  const incoming = adjacency(nodes, normal, "incoming"); const outgoing = adjacency(nodes, normal, "outgoing");
  const exceptionNodes = new Set(edges.filter((edge) => edge.kind.toLocaleLowerCase().includes("exception"))
    .flatMap((edge) => [edge.from, edge.to]));
  const eligible = (id: string): boolean => !assigned.has(id) && !exceptionNodes.has(id) &&
    nodeById.get(id)?.reachable !== false &&
    (incoming.get(id)?.length ?? 0) <= 1 && (outgoing.get(id)?.length ?? 0) <= 1;
  const visitedSequence = new Set<string>();
  for (const node of nodes) {
    if (!eligible(node.id) || visitedSequence.has(node.id)) continue;
    const predecessor = incoming.get(node.id)?.[0];
    if (predecessor !== undefined && eligible(predecessor) && (outgoing.get(predecessor)?.length ?? 0) === 1) continue;
    const chain: string[] = []; let current: string | undefined = node.id;
    while (current !== undefined && eligible(current) && !visitedSequence.has(current)) {
      chain.push(current); visitedSequence.add(current);
      const next: string | undefined = outgoing.get(current)?.[0];
      current = next !== undefined && (incoming.get(next)?.length ?? 0) === 1 ? next : undefined;
    }
    if (chain.length >= 3) add("sequence", chain, "single-entry-chain", "顺序区域",
      `${chain.length} 个单入单出基本块`);
  }

  if (nodes.length > 80) {
    const remaining = nodes.filter((node) => !assigned.has(node.id));
    for (let start = 0; start < remaining.length; start += 24) {
      const chunk = remaining.slice(start, start + 24).map((node) => node.id);
      add("chunk", chunk, "display-limit", "显示分组", `${chunk.length} 个基本块 · 仅用于限制界面规模`);
    }
  }
  return regions.sort((a, b) => (order.get(a.nodeIds[0]!) ?? 0) - (order.get(b.nodeIds[0]!) ?? 0));
}

function adjacency(nodes: readonly GraphNode[], edges: readonly GraphEdge[], direction: "incoming" | "outgoing"):
ReadonlyMap<string, readonly string[]> {
  const result = new Map(nodes.map((node) => [node.id, [] as string[]]));
  for (const edge of edges) {
    const key = direction === "incoming" ? edge.to : edge.from;
    const value = direction === "incoming" ? edge.from : edge.to;
    result.get(key)?.push(value);
  }
  return result;
}

function stronglyConnectedComponents(nodeIds: readonly string[], edges: readonly GraphEdge[]): readonly string[][] {
  const outgoing = new Map(nodeIds.map((id) => [id, [] as string[]]));
  const incoming = new Map(nodeIds.map((id) => [id, [] as string[]]));
  for (const edge of edges) {
    outgoing.get(edge.from)?.push(edge.to);
    incoming.get(edge.to)?.push(edge.from);
  }
  const visited = new Set<string>(); const finishOrder: string[] = [];
  for (const start of nodeIds) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: Array<{ id: string; next: number }> = [{ id: start, next: 0 }];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!; const targets = outgoing.get(frame.id) ?? [];
      const target = targets[frame.next];
      if (target !== undefined) {
        frame.next += 1;
        if (!visited.has(target)) { visited.add(target); stack.push({ id: target, next: 0 }); }
      } else {
        finishOrder.push(frame.id); stack.pop();
      }
    }
  }
  const assigned = new Set<string>(); const components: string[][] = [];
  for (let index = finishOrder.length - 1; index >= 0; index -= 1) {
    const start = finishOrder[index]!;
    if (assigned.has(start)) continue;
    const component: string[] = []; const stack = [start]; assigned.add(start);
    while (stack.length > 0) {
      const current = stack.pop()!; component.push(current);
      for (const previous of incoming.get(current) ?? []) if (!assigned.has(previous)) {
        assigned.add(previous); stack.push(previous);
      }
    }
    components.push(component);
  }
  return components;
}
