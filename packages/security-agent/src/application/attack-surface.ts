import { randomUUID } from "node:crypto";
import type { AnalysisToolPort, AnalysisToolScope } from "@arkreverse/plugin-sdk/node";
import type { EntrySkill, NormalizedEntry } from "../domain/entry-normalization.js";

export interface AttackEntryFunction {
  readonly functionEntityKey: string;
  readonly name: string;
  readonly fileId?: string;
}

export interface BoundaryAnchor {
  readonly category: "web" | "navigation" | "ipc" | "network" | "file" | "state";
  readonly symbol: string;
  readonly entityKey?: string;
  readonly fileId?: string;
  readonly reachableFromEntry: boolean;
}

export interface ComponentAttackDossier {
  readonly componentId: string;
  readonly componentName: string;
  readonly srcEntry: string | null;
  readonly attackVectors: readonly string[];
  readonly skills: readonly EntrySkill[];
  readonly entryFiles: readonly { readonly fileId: string; readonly path?: string }[];
  readonly entryFunctions: readonly AttackEntryFunction[];
  readonly reachableAnchors: readonly BoundaryAnchor[];
  readonly unlinkedHighRiskAnchors: readonly BoundaryAnchor[];
  readonly requiredEntryChecklist: readonly string[];
}

export interface BuildDossierInput {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly entry: NormalizedEntry;
  readonly signal?: AbortSignal;
}

const ENTRY_HOOKS = [
  "onCreate",
  "onNewWant",
  "onWindowStageCreate",
  "onConnect",
  "onRemoteMessageRequest",
  "onRequest",
  "onReceive",
] as const;

const BOUNDARY_QUERIES: readonly { readonly category: BoundaryAnchor["category"]; readonly query: string }[] = [
  { category: "web", query: "loadUrl" },
  { category: "web", query: "javaScriptProxy" },
  { category: "ipc", query: "startAbility" },
  { category: "network", query: "http.request" },
  { category: "network", query: "rcp" },
  { category: "file", query: "fs.open" },
  { category: "file", query: "fileIo.open" },
  { category: "navigation", query: "router.pushUrl" },
  { category: "navigation", query: "NavPathStack" },
  { category: "state", query: "AppStorage" },
];

export async function buildComponentAttackDossier(input: BuildDossierInput): Promise<ComponentAttackDossier> {
  const { port, scope, entry, signal } = input;
  const stem = srcStem(entry.srcEntry, entry.name);
  const entryFiles = await findEntryFiles(port, scope, stem, entry.name, signal);
  const entryFunctions = await findEntryFunctions(port, scope, stem, entry.name, entryFiles, signal);

  const reachableKeys = new Set<string>();
  const reachableNames = new Set<string>();
  for (const fn of entryFunctions.slice(0, 4)) {
    signal?.throwIfAborted();
    const graph = await safeInvoke(port, "arkreverse_get_graph", {
      entityKey: fn.functionEntityKey,
      direction: "outgoing",
      depth: 8,
      maxNodes: 100,
    }, scope, signal);
    collectGraphNodes(graph, reachableKeys, reachableNames);
  }

  const anchors = await findBoundaryAnchors(port, scope, reachableKeys, reachableNames, entryFiles, signal);
  const reachableAnchors = anchors.filter(item => item.reachableFromEntry);
  const unlinkedHighRiskAnchors = anchors
    .filter(item => !item.reachableFromEntry && item.category !== "navigation" && item.category !== "state")
    .slice(0, 12);

  const requiredEntryChecklist = [
    ...entryFunctions.map(fn => `entry:${fn.name} (${fn.functionEntityKey})`),
    ...reachableAnchors.slice(0, 8).map(anchor => `reachable-${anchor.category}:${anchor.symbol}${anchor.entityKey ? ` (${anchor.entityKey})` : ""}`),
  ];

  return {
    componentId: entry.componentId,
    componentName: entry.name,
    srcEntry: entry.srcEntry,
    attackVectors: entry.attackVectors,
    skills: entry.skills,
    entryFiles,
    entryFunctions,
    reachableAnchors,
    unlinkedHighRiskAnchors,
    requiredEntryChecklist,
  };
}

async function safeInvoke(
  port: AnalysisToolPort,
  tool: string,
  args: unknown,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  signal?.throwIfAborted();
  try {
    const res = await port.invoke(tool, args, {
      ...scope,
      requestId: randomUUID(),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    return asRecord(res.data);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

async function findEntryFiles(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  stem: string,
  componentName: string,
  signal?: AbortSignal,
): Promise<readonly { readonly fileId: string; readonly path?: string }[]> {
  const queries = [...new Set([stem, componentName].filter(Boolean))];
  const byId = new Map<string, { readonly fileId: string; readonly path?: string }>();
  for (const query of queries) {
    const data = await safeInvoke(port, "arkreverse_list_source_files", { query, limit: 10 }, scope, signal);
    const files = Array.isArray(data?.files) ? data.files : Array.isArray(data?.items) ? data.items : [];
    for (const raw of files) {
      const rec = asRecord(raw);
      const fileId = str(rec?.fileId) ?? str(rec?.id);
      const path = str(rec?.path) ?? str(rec?.name);
      if (fileId && !byId.has(fileId)) byId.set(fileId, path ? { fileId, path } : { fileId });
    }
    if (byId.size >= 6) break;
  }
  return [...byId.values()].slice(0, 6);
}

async function findEntryFunctions(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  stem: string,
  componentName: string,
  entryFiles: readonly { readonly fileId: string; readonly path?: string }[],
  signal?: AbortSignal,
): Promise<readonly AttackEntryFunction[]> {
  const fileIds = new Set(entryFiles.map(file => file.fileId));
  const byKey = new Map<string, AttackEntryFunction>();
  const needles = [stem.toLowerCase(), componentName.toLowerCase()].filter(Boolean);

  for (const hook of ENTRY_HOOKS) {
    const data = await safeInvoke(port, "arkreverse_search", {
      query: hook,
      kind: "function",
      mode: "substring",
      limit: 20,
    }, scope, signal);
    const items = extractItems(data);
    for (const item of items) {
      const key = str(item.entityKey) ?? str(item.functionEntityKey);
      const name = str(item.name) ?? str(item.symbol) ?? hook;
      const fileId = str(item.fileId);
      if (!key) continue;
      const matchesComponent = (fileId !== undefined && fileIds.has(fileId))
        || needles.some(n => key.toLowerCase().includes(n) || name.toLowerCase().includes(n));
      if (matchesComponent && !byKey.has(key)) {
        byKey.set(key, { functionEntityKey: key, name, ...(fileId ? { fileId } : {}) });
      }
    }
    if (byKey.size >= 8) break;
  }
  return [...byKey.values()].slice(0, 8);
}

async function findBoundaryAnchors(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  reachableKeys: ReadonlySet<string>,
  reachableNames: ReadonlySet<string>,
  entryFiles: readonly { readonly fileId: string; readonly path?: string }[],
  signal?: AbortSignal,
): Promise<readonly BoundaryAnchor[]> {
  const entryFileIds = new Set(entryFiles.map(file => file.fileId));
  const seen = new Set<string>();
  const anchors: BoundaryAnchor[] = [];
  for (const spec of BOUNDARY_QUERIES) {
    const data = await safeInvoke(port, "arkreverse_search", {
      query: spec.query,
      mode: "substring",
      limit: 12,
    }, scope, signal);
    for (const item of extractItems(data)) {
      const entityKey = str(item.entityKey) ?? str(item.functionEntityKey);
      const fileId = str(item.fileId);
      const symbol = str(item.name) ?? str(item.symbol) ?? spec.query;
      const dedupeKey = `${spec.category}:${entityKey ?? symbol}:${fileId ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const reachableFromEntry = (entityKey !== undefined && reachableKeys.has(entityKey))
        || reachableNames.has(symbol)
        || (fileId !== undefined && entryFileIds.has(fileId));
      anchors.push({
        category: spec.category,
        symbol,
        ...(entityKey ? { entityKey } : {}),
        ...(fileId ? { fileId } : {}),
        reachableFromEntry,
      });
    }
  }
  return anchors;
}

function collectGraphNodes(data: Record<string, unknown> | null, keys: Set<string>, names: Set<string>): void {
  if (!data) return;
  const lists = [data.nodes, data.callees, data.edges, data.items];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const rec = asRecord(raw);
      if (!rec) continue;
      for (const k of [str(rec.entityKey), str(rec.functionEntityKey), str(rec.to), str(rec.target)]) {
        if (k) keys.add(k);
      }
      for (const n of [str(rec.name), str(rec.symbol)]) {
        if (n) names.add(n);
      }
    }
  }
}

function extractItems(data: Record<string, unknown> | null): readonly Record<string, unknown>[] {
  if (!data) return [];
  const rawList = Array.isArray(data.items) ? data.items
    : Array.isArray(data.results) ? data.results
      : Array.isArray(data.matches) ? data.matches
        : [];
  return rawList.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
}

function srcStem(srcEntry: string | null, fallback: string): string {
  if (!srcEntry) return fallback;
  const base = srcEntry.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(ets|ts|js)$/iu, "") || fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}
