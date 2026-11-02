import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSourceCoverage, assertSourceDiagnostic, type SourceResultV1, type SourceCoverageV1,
  type SourceDiagnosticV1 } from "@arkreverse/protocol";
import type { SourceUnit } from "@arkreverse/source";
import { canonicalHash } from "@arkreverse/sir";
import type { ProjectService } from "./project-service.js";
import { queryIdentity, readQueryCursor, writeQueryCursor } from "./query-cursor.js";

interface QualityRecord {
  readonly schemaVersion: 1; readonly scope: string; readonly sourceId: string;
  readonly sourceUnitKey: string; readonly sourceMode: string; readonly coverage: SourceCoverageV1;
  readonly diagnostics: readonly SourceDiagnosticV1[];
}
export interface QualityUnit { readonly unit: SourceUnit; readonly scope: string }
export interface DiagnosticQuery {
  readonly functionKey?: string; readonly stage?: string; readonly severity?: string;
  readonly code?: string; readonly text?: string; readonly cursor?: string; readonly limit?: number;
}
const memories = new WeakMap<ProjectService, Map<string, QualityRecord>>();
const activities = new WeakMap<ProjectService, Map<string, number>>();

/** Compact lazy quality ledger: a catalog is not evidence that code was generated. */
export class DiagnosticService {
  private readonly records: Map<string, QualityRecord>;
  private readonly active: Map<string, number>;
  constructor(private readonly project: ProjectService) {
    let records = memories.get(project); if (records === undefined) { records = new Map(); memories.set(project, records); }
    this.records = records;
    let active = activities.get(project); if (active === undefined) { active = new Map(); activities.set(project, active); }
    this.active = active;
  }
  begin(unit: SourceUnit, scope: string): () => void {
    const key = this.key(unit.sourceUnitKey, scope); this.active.set(key, (this.active.get(key) ?? 0) + 1);
    return () => { const remaining = (this.active.get(key) ?? 1) - 1;
      if (remaining === 0) this.active.delete(key); else this.active.set(key, remaining); };
  }
  async recordFailure(unit: SourceUnit, scope: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    const functions = unitFunctions(unit);
    const failed = functions.filter(fn => fn.hasBody);
    const record: QualityRecord = { schemaVersion: 1, scope, sourceId: canonicalHash({ scope, message }),
      sourceUnitKey: unit.sourceUnitKey, sourceMode: "readable-js",
      coverage: { totalFunctions: unit.functionCount, counts: { "not-generated": 0, generating: 0, generated: 0,
        unsupported: 0, failed: failed.length, "no-body": functions.length - failed.length } },
      diagnostics: failed.map(fn => ({ code: "SOURCE_EXECUTION_FAILED", category: "execution", stage: "source",
        severity: "error", message, functionEntityKey: fn.entityKey, location: null })) };
    await this.commit(record);
  }
  async record(view: SourceResultV1, scope: string): Promise<void> {
    if (view.identity.sourceMode !== "readable-js") return;
    const record: QualityRecord = { schemaVersion: 1, scope, sourceId: view.sourceId,
      sourceUnitKey: view.identity.sourceUnitKey, sourceMode: view.identity.sourceMode,
      coverage: view.coverage, diagnostics: view.diagnostics };
    await this.commit(record);
  }
  private async commit(record: QualityRecord): Promise<void> {
    this.records.set(this.key(record.sourceUnitKey, record.scope), record);
    if (this.project.readOnly) return;
    const directory = join(this.project.root, ".arkreverse", "source-quality");
    await mkdir(directory, { recursive: true });
    const path = join(directory, this.key(record.sourceUnitKey, record.scope));
    const temp = `${path}.${randomUUID()}.partial`;
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 }); await rename(temp, path);
  }
  async coverage(units: readonly QualityUnit[]): Promise<SourceCoverageV1> {
    const counts = { "not-generated": 0, generating: 0, generated: 0, unsupported: 0, failed: 0, "no-body": 0 };
    let totalFunctions = 0;
    for (const { unit, scope } of units) {
      const record = await this.load(unit, scope); totalFunctions += unit.functionCount;
      if (this.active.has(this.key(unit.sourceUnitKey, scope)))
        for (const fn of unitFunctions(unit)) counts[fn.hasBody ? "generating" : "no-body"]++;
      else if (record !== null) for (const state of Object.keys(counts) as (keyof typeof counts)[]) counts[state] += record.coverage.counts[state];
      else for (const fn of unitFunctions(unit)) counts[fn.hasBody ? "not-generated" : "no-body"]++;
    }
    const result = { totalFunctions, counts }; assertSourceCoverage(result); return result;
  }
  async query(units: readonly QualityUnit[], input: DiagnosticQuery = {}) {
    const all: Array<SourceDiagnosticV1 & { readonly sourceUnitKey: string; readonly sourcePath: string }> = [];
    const identities: string[] = [];
    for (const { unit, scope } of units) {
      const record = await this.load(unit, scope); identities.push(record?.sourceId ?? `${unit.sourceUnitKey}:pending`);
      for (const diagnostic of record?.diagnostics ?? []) {
        if (input.functionKey !== undefined && diagnostic.functionEntityKey !== input.functionKey ||
            input.stage !== undefined && diagnostic.stage !== input.stage ||
            input.severity !== undefined && diagnostic.severity !== input.severity ||
            input.code !== undefined && diagnostic.code !== input.code ||
            input.text !== undefined && !diagnostic.message.toLowerCase().includes(input.text.toLowerCase())) continue;
        all.push({ ...diagnostic, sourceUnitKey: unit.sourceUnitKey, sourcePath: unit.logicalPath });
      }
    }
    const queryId = queryIdentity({ kind: "diagnostics", project: this.project.manifest.projectId,
      function: input.functionKey ?? null, stage: input.stage ?? null, severity: input.severity ?? null,
      code: input.code ?? null, text: input.text ?? null });
    const snapshotRevision = canonicalHash(identities);
    const { offset } = readQueryCursor(input.cursor, queryId, snapshotRevision);
    const limit = input.limit ?? 200;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid diagnostic limit");
    const items = all.slice(offset, offset + limit); const hasMore = offset + items.length < all.length;
    return { schemaVersion: 1 as const, kind: "query-page" as const, queryId, snapshotRevision, items,
      returned: items.length, total: all.length, hasMore,
      nextCursor: hasMore ? writeQueryCursor(queryId, snapshotRevision, 0, offset + items.length) : null,
      truncated: false, truncationReason: null, scopeComplete: identities.every(value => !value.endsWith(":pending")) };
  }
  private key(unit: string, scope: string): string { return `${canonicalHash({ unit, scope }).slice(7)}.json`; }
  private async load(unit: SourceUnit, scope: string): Promise<QualityRecord | null> {
    const key = this.key(unit.sourceUnitKey, scope); const cached = this.records.get(key); if (cached !== undefined) return cached;
    try {
      const value = JSON.parse(await readFile(join(this.project.root, ".arkreverse", "source-quality", key), "utf8")) as QualityRecord;
      if (value.schemaVersion !== 1 || value.scope !== scope || value.sourceUnitKey !== unit.sourceUnitKey ||
          value.sourceMode !== "readable-js" || typeof value.sourceId !== "string" ||
          value.coverage.totalFunctions !== unit.functionCount || !Array.isArray(value.diagnostics)) throw new Error("Invalid quality ledger");
      assertSourceCoverage(value.coverage); value.diagnostics.forEach(assertSourceDiagnostic);
      this.records.set(key, value); return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }
}
function unitFunctions(unit: SourceUnit) {
  return [...unit.classes.flatMap(value => [value.constructor, ...value.methods]), ...unit.functions, ...unit.internalFunctions];
}
