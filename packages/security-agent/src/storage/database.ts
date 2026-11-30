import { DatabaseSync } from "node:sqlite";
import type { EvidenceRef } from "@arkreverse/plugin-sdk";
import { digestOf } from "../domain/identity.js";
import type {
  AnalysisFinding,
  AnalysisTrace,
  ContractKind,
  ContractTrustVerdict,
  FunctionContract,
  RunUsage,
  TraceStep,
  TraceVerdict,
  VerificationResult,
} from "../domain/analysis-result.js";
import type { ModelRequestMeasurement } from "../runtime/request-metrics.js";

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  state TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  error TEXT,
  report_json TEXT,
  global_index_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS components (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  name TEXT NOT NULL,
  task_kind TEXT NOT NULL DEFAULT 'component_triage',
  parent_task_id TEXT,
  followup_key TEXT,
  followup_payload_json TEXT,
  state TEXT NOT NULL,
  turns_used INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  error TEXT,
  phase_json TEXT,
  dossier_json TEXT,
  progress_json TEXT,
  checkpoint_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_components_run ON components(run_id);

CREATE TABLE IF NOT EXISTS evidence (
  evidence_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  content TEXT NOT NULL,
  coverage_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_evidence_run ON evidence(run_id, task_id);

CREATE TABLE IF NOT EXISTS contracts (
  contract_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  function_entity_key TEXT NOT NULL,
  symbol_name TEXT NOT NULL,
  logical_path TEXT NOT NULL,
  contract_kind TEXT NOT NULL,
  taint_summary TEXT NOT NULL,
  enforced_checks_json TEXT NOT NULL,
  trust_verdict TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_by_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, function_entity_key, contract_kind)
);
CREATE INDEX IF NOT EXISTS idx_contracts_run ON contracts(run_id);

CREATE TABLE IF NOT EXISTS verdicts (
  verdict_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  verdict TEXT NOT NULL,
  conclusion TEXT NOT NULL,
  reused_contract_ids_json TEXT NOT NULL,
  steps_json TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  counter_evidence_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_verdicts_run ON verdicts(run_id, task_id);

CREATE TABLE IF NOT EXISTS findings (
  finding_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  verification_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_findings_run ON findings(run_id, task_id);

CREATE TABLE IF NOT EXISTS activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  component_task_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_run_seq ON activity(run_id, seq);

CREATE TABLE IF NOT EXISTS model_requests (
  request_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  component_task_id TEXT NOT NULL,
  role TEXT NOT NULL,
  call_kind TEXT NOT NULL,
  state TEXT NOT NULL,
  estimated_tokens INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  elapsed_ms INTEGER,
  request_text TEXT NOT NULL,
  response_text TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_run ON model_requests(run_id, task_id, created_at);

CREATE TABLE IF NOT EXISTS compactions (
  compaction_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  tier INTEGER NOT NULL,
  before_tokens INTEGER NOT NULL,
  after_tokens INTEGER NOT NULL,
  summary_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_compactions_run ON compactions(run_id, task_id);
`;

export type AuditTaskKind = "component_triage" | "shared_handler" | "chain_correlation";

export interface ContinuationTarget {
  readonly symbol: string;
  readonly filePath?: string;
  readonly functionEntityKey?: string;
  readonly reason: string;
}

export interface FollowupTaskPayload {
  readonly kind: "shared_handler" | "chain_correlation";
  readonly targetName: string;
  readonly sharedKey: string;
  readonly entryReachability: string;
  readonly continuationTargets: readonly ContinuationTarget[];
  readonly candidateSinks: readonly string[];
  readonly evidence: readonly EvidenceRef[];
  readonly parentTaskId: string;
  readonly parentComponentName: string;
  readonly depth: number;
}

export interface RunRow {
  readonly runId: string;
  readonly projectId: string;
  readonly snapshotId: string;
  readonly state: string;
  readonly metadata: Record<string, unknown>;
  readonly error: string | null;
  readonly report: { readonly markdown: string; readonly json: string } | null;
  readonly globalIndex: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TaskResumeCheckpoint {
  readonly turnsUsed: number;
  readonly visitedTargets: readonly string[];
  readonly handoffSummary: string | null;
  readonly updatedAt: string;
}

export interface ComponentRow {
  readonly taskId: string;
  readonly runId: string;
  readonly componentId: string;
  readonly name: string;
  readonly taskKind: AuditTaskKind;
  readonly parentTaskId: string | null;
  readonly followupKey: string | null;
  readonly followupPayload: FollowupTaskPayload | null;
  readonly state: string;
  readonly turnsUsed: number;
  readonly summary: string | null;
  readonly error: string | null;
  readonly phase: Record<string, unknown> | null;
  readonly dossier: unknown;
  readonly progress: { readonly toolCalls: number; readonly lastTool: string; readonly status: string } | null;
  readonly checkpoint: TaskResumeCheckpoint | null;
}

export interface EvidenceRecord {
  readonly evidenceId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly tool: string;
  readonly args: unknown;
  readonly hash: string;
  readonly content: string;
  readonly coverage: unknown;
  readonly createdAt: string;
}

export interface VerdictRecord {
  readonly verdictId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly targetKey: string;
  readonly verdict: TraceVerdict;
  readonly conclusion: string;
  readonly reusedContractIds: readonly string[];
  readonly steps: readonly TraceStep[];
  readonly evidence: readonly EvidenceRef[];
  readonly counterEvidence: readonly string[];
  readonly createdAt: string;
}

export interface StoredFindingRecord {
  readonly findingId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly finding: AnalysisFinding;
  readonly verification: VerificationResult | null;
  readonly createdAt: string;
}

export interface ActivityEventRow {
  readonly seq: number;
  readonly taskId: string;
  readonly componentTaskId: string;
  readonly messageId: string;
  readonly kind: string;
  readonly text: string;
  readonly details: Record<string, unknown>;
  readonly createdAt: string;
}

export interface ModelRequestRow {
  readonly requestId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly componentTaskId: string;
  readonly role: "component" | "verifier";
  readonly callKind: "analysis" | "summary";
  readonly state: string;
  readonly estimatedTokens: number;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly elapsedMs: number | null;
  readonly requestText: string;
  readonly responseText: string | null;
  readonly error: string | null;
  readonly createdAt: string;
}

export interface CompactionRow {
  readonly compactionId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly tier: 2 | 3;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly summaryText: string;
  readonly createdAt: string;
}

export class AuditDatabase {
  readonly #db: DatabaseSync;
  #closed = false;

  private constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    this.#db.exec(SCHEMA);
    this.#ensureColumn("runs", "global_index_json", "TEXT");
    this.#ensureColumn("components", "task_kind", "TEXT NOT NULL DEFAULT 'component_triage'");
    this.#ensureColumn("components", "parent_task_id", "TEXT");
    this.#ensureColumn("components", "followup_key", "TEXT");
    this.#ensureColumn("components", "followup_payload_json", "TEXT");
    this.#ensureColumn("components", "checkpoint_json", "TEXT");
  }

  #ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    if (!cols.some(col => col.name === column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  static open(path: string): AuditDatabase {
    return new AuditDatabase(path);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }

  createRun(input: {
    readonly runId: string;
    readonly projectId: string;
    readonly snapshotId: string;
    readonly metadata: Record<string, unknown>;
    readonly components: readonly { readonly taskId: string; readonly componentId: string; readonly name: string }[];
  }): void {
    const now = new Date().toISOString();
    this.#tx(() => {
      this.#db.prepare(`
        INSERT INTO runs (run_id, project_id, snapshot_id, state, metadata_json, error, report_json, created_at, updated_at)
        VALUES (?, ?, ?, 'preparing', ?, NULL, NULL, ?, ?)
      `).run(input.runId, input.projectId, input.snapshotId, JSON.stringify(input.metadata), now, now);
      const insertComp = this.#db.prepare(`
        INSERT INTO components (task_id, run_id, component_id, name, state, turns_used)
        VALUES (?, ?, ?, ?, 'queued', 0)
      `);
      for (const comp of input.components) {
        insertComp.run(comp.taskId, input.runId, comp.componentId, comp.name);
      }
    });
  }

  listRuns(): RunRow[] {
    const rows = this.#db.prepare("SELECT * FROM runs ORDER BY created_at DESC").all() as Record<string, unknown>[];
    return rows.map(mapRunRow);
  }

  getRun(runId: string): RunRow | undefined {
    const row = this.#db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as Record<string, unknown> | undefined;
    return row ? mapRunRow(row) : undefined;
  }

  updateRunState(runId: string, state: string, error?: string | null): void {
    const now = new Date().toISOString();
    if (error === undefined) {
      this.#db.prepare("UPDATE runs SET state = ?, updated_at = ? WHERE run_id = ?").run(state, now, runId);
    } else {
      this.#db.prepare("UPDATE runs SET state = ?, error = ?, updated_at = ? WHERE run_id = ?").run(state, error, now, runId);
    }
  }

  saveReport(runId: string, report: { readonly markdown: string; readonly json: string }): void {
    this.#db.prepare("UPDATE runs SET report_json = ?, updated_at = ? WHERE run_id = ?")
      .run(JSON.stringify(report), new Date().toISOString(), runId);
  }

  saveGlobalIndex(runId: string, index: unknown): void {
    this.#db.prepare("UPDATE runs SET global_index_json = ?, updated_at = ? WHERE run_id = ?")
      .run(JSON.stringify(index), new Date().toISOString(), runId);
  }

  enqueueFollowup(input: {
    readonly runId: string;
    readonly payload: FollowupTaskPayload;
    readonly maxFollowups?: number;
  }): { readonly enqueued: boolean; readonly duplicate: boolean; readonly capReached: boolean; readonly taskId: string | null } {
    const maxFollowups = input.maxFollowups ?? 24;
    const normalizedSharedKey = input.payload.sharedKey.trim().toLowerCase().replace(/\s+/g, " ");
    const legacyKeys = [
      normalizedSharedKey,
      `shared_handler:${normalizedSharedKey}`,
      `chain_correlation:${normalizedSharedKey}`,
    ];
    return this.#tx(() => {
      const existing = this.#db.prepare(
        "SELECT task_id, state, followup_payload_json FROM components WHERE run_id = ? AND followup_key IN (?, ?, ?) LIMIT 1",
      ).get(input.runId, legacyKeys[0]!, legacyKeys[1]!, legacyKeys[2]!) as {
        task_id?: string;
        state?: string;
        followup_payload_json?: string | null;
      } | undefined;
      if (existing?.task_id) {
        // Merge newly discovered entry reachability & continuation targets into still-queued follow-up tasks
        // so deduplicating across shared_handler / chain_correlation never drops an alternate caller path.
        if (existing.state === "queued" && existing.followup_payload_json) {
          try {
            const current = JSON.parse(existing.followup_payload_json) as FollowupTaskPayload;
            const mergedReachability = current.entryReachability.includes(input.payload.entryReachability)
              ? current.entryReachability
              : `${current.entryReachability}\n- [Also via ${input.payload.parentComponentName}] ${input.payload.entryReachability}`;
            const targetKey = (t: FollowupTaskPayload["continuationTargets"][number]) =>
              `${t.functionEntityKey ?? ""}|${t.filePath ?? ""}|${t.symbol}`;
            const seenTargets = new Set(current.continuationTargets.map(targetKey));
            const mergedTargets = [
              ...current.continuationTargets,
              ...input.payload.continuationTargets.filter(t => !seenTargets.has(targetKey(t))),
            ].slice(0, 12);
            const mergedSinks = [...new Set([...current.candidateSinks, ...input.payload.candidateSinks])].slice(0, 12);
            const seenEv = new Set(current.evidence.map(e => e.evidenceId));
            const mergedEvidence = [
              ...current.evidence,
              ...input.payload.evidence.filter(e => !seenEv.has(e.evidenceId)),
            ];
            const updated: FollowupTaskPayload = {
              ...current,
              entryReachability: mergedReachability,
              continuationTargets: mergedTargets,
              candidateSinks: mergedSinks,
              evidence: mergedEvidence,
            };
            this.#db.prepare("UPDATE components SET followup_payload_json = ? WHERE task_id = ?")
              .run(JSON.stringify(updated), existing.task_id);
          } catch {
            // Keep existing payload if malformed.
          }
        }
        return { enqueued: false, duplicate: true, capReached: false, taskId: existing.task_id };
      }
      const countRow = this.#db.prepare(
        "SELECT COUNT(*) AS cnt FROM components WHERE run_id = ? AND task_kind != 'component_triage'",
      ).get(input.runId) as { cnt?: number } | undefined;
      if ((countRow?.cnt ?? 0) >= maxFollowups) {
        return { enqueued: false, duplicate: false, capReached: true, taskId: null };
      }
      const hash = digestOf({ runId: input.runId, key: normalizedSharedKey }).slice(0, 12);
      const prefix = input.payload.kind === "shared_handler" ? "shared" : "chain";
      const taskId = `${input.runId}:${prefix}:${hash}`;
      const componentId = `followup:${digestOf({ key: normalizedSharedKey })}`;
      this.#db.prepare(`
        INSERT INTO components (
          task_id, run_id, component_id, name, task_kind, parent_task_id, followup_key, followup_payload_json, state, turns_used
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0)
      `).run(
        taskId,
        input.runId,
        componentId,
        input.payload.targetName,
        input.payload.kind,
        input.payload.parentTaskId,
        normalizedSharedKey,
        JSON.stringify(input.payload),
      );
      return { enqueued: true, duplicate: false, capReached: false, taskId };
    });
  }

  deleteRun(runId: string): boolean {
    return this.#tx(() => {
      const existing = this.#db.prepare("SELECT 1 FROM runs WHERE run_id = ?").get(runId);
      if (!existing) return false;
      for (const table of ["compactions", "model_requests", "activity", "findings", "verdicts", "contracts", "evidence", "components", "runs"]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
      }
      return true;
    });
  }

  listComponents(runId: string): ComponentRow[] {
    const rows = this.#db.prepare("SELECT * FROM components WHERE run_id = ? ORDER BY rowid ASC").all(runId) as Record<string, unknown>[];
    return rows.map(mapComponentRow);
  }

  getComponent(taskId: string): ComponentRow | undefined {
    const row = this.#db.prepare("SELECT * FROM components WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
    return row ? mapComponentRow(row) : undefined;
  }

  updateComponent(taskId: string, patch: {
    readonly state?: string;
    readonly turnsUsed?: number;
    readonly summary?: string | null;
    readonly error?: string | null;
    readonly phase?: Record<string, unknown> | null;
    readonly dossier?: unknown;
    readonly progress?: { readonly toolCalls: number; readonly lastTool: string; readonly status: string } | null;
    readonly checkpoint?: TaskResumeCheckpoint | null;
  }): void {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    if (patch.state !== undefined) { sets.push("state = ?"); values.push(patch.state); }
    if (patch.turnsUsed !== undefined) { sets.push("turns_used = ?"); values.push(patch.turnsUsed); }
    if (patch.summary !== undefined) { sets.push("summary = ?"); values.push(patch.summary); }
    if (patch.error !== undefined) { sets.push("error = ?"); values.push(patch.error); }
    if (patch.phase !== undefined) { sets.push("phase_json = ?"); values.push(patch.phase === null ? null : JSON.stringify(patch.phase)); }
    if (patch.dossier !== undefined) { sets.push("dossier_json = ?"); values.push(JSON.stringify(patch.dossier)); }
    if (patch.progress !== undefined) { sets.push("progress_json = ?"); values.push(patch.progress === null ? null : JSON.stringify(patch.progress)); }
    if (patch.checkpoint !== undefined) { sets.push("checkpoint_json = ?"); values.push(patch.checkpoint === null ? null : JSON.stringify(patch.checkpoint)); }
    if (sets.length === 0) return;
    values.push(taskId);
    this.#db.prepare(`UPDATE components SET ${sets.join(", ")} WHERE task_id = ?`).run(...values);
  }

  recordEvidence(input: {
    readonly evidenceId: string;
    readonly runId: string;
    readonly taskId: string;
    readonly tool: string;
    readonly args: unknown;
    readonly hash: string;
    readonly content: string;
    readonly coverage: unknown;
  }): void {
    this.#db.prepare(`
      INSERT OR IGNORE INTO evidence (evidence_id, run_id, task_id, tool, args_json, hash, content, coverage_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.evidenceId,
      input.runId,
      input.taskId,
      input.tool,
      JSON.stringify(input.args ?? {}),
      input.hash,
      input.content,
      JSON.stringify(input.coverage ?? {}),
      new Date().toISOString(),
    );
  }

  getEvidence(runId: string, evidenceId: string): EvidenceRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM evidence WHERE run_id = ? AND evidence_id = ?").get(runId, evidenceId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      evidenceId: String(row.evidence_id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      tool: String(row.tool),
      args: JSON.parse(String(row.args_json)),
      hash: String(row.hash),
      content: String(row.content),
      coverage: JSON.parse(String(row.coverage_json)),
      createdAt: String(row.created_at),
    };
  }

  listEvidenceSummary(runId: string): Array<{
    readonly evidenceId: string;
    readonly taskId: string;
    readonly tool: string;
    readonly args: unknown;
    readonly hash: string;
    readonly coverage: unknown;
  }> {
    const rows = this.#db.prepare("SELECT evidence_id, task_id, tool, args_json, hash, coverage_json FROM evidence WHERE run_id = ? ORDER BY rowid ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map(row => ({
      evidenceId: String(row.evidence_id),
      taskId: String(row.task_id),
      tool: String(row.tool),
      args: JSON.parse(String(row.args_json)),
      hash: String(row.hash),
      coverage: JSON.parse(String(row.coverage_json)),
    }));
  }

  listEvidenceCacheForTask(runId: string, taskId: string): Array<{
    readonly evidenceId: string;
    readonly tool: string;
    readonly args: unknown;
    readonly hash: string;
    readonly chars: number;
  }> {
    const rows = this.#db.prepare(
      "SELECT evidence_id, tool, args_json, hash, length(content) AS chars FROM evidence WHERE run_id = ? AND task_id = ? ORDER BY rowid ASC",
    ).all(runId, taskId) as Record<string, unknown>[];
    return rows.map(row => ({
      evidenceId: String(row.evidence_id),
      tool: String(row.tool),
      args: JSON.parse(String(row.args_json)),
      hash: String(row.hash),
      chars: Number(row.chars ?? 0),
    }));
  }

  latestCompactionSummary(runId: string, taskId: string): string | null {
    const row = this.#db.prepare(
      "SELECT summary_text FROM compactions WHERE run_id = ? AND task_id = ? ORDER BY rowid DESC LIMIT 1",
    ).get(runId, taskId) as { summary_text?: string } | undefined;
    return typeof row?.summary_text === "string" && row.summary_text.trim() ? row.summary_text.trim() : null;
  }

  upsertContract(input: Omit<FunctionContract, "contractId" | "createdAt">): FunctionContract {
    const contractId = `contract:${digestOf({ runId: input.runId, functionEntityKey: input.functionEntityKey, contractKind: input.contractKind })}`;
    const createdAt = new Date().toISOString();
    this.#db.prepare(`
      INSERT INTO contracts (
        contract_id, run_id, snapshot_id, function_entity_key, symbol_name, logical_path,
        contract_kind, taint_summary, enforced_checks_json, trust_verdict, evidence_json,
        created_by_task_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, function_entity_key, contract_kind) DO UPDATE SET
        symbol_name = excluded.symbol_name,
        logical_path = excluded.logical_path,
        taint_summary = excluded.taint_summary,
        enforced_checks_json = excluded.enforced_checks_json,
        trust_verdict = excluded.trust_verdict,
        evidence_json = excluded.evidence_json
    `).run(
      contractId,
      input.runId,
      input.snapshotId,
      input.functionEntityKey,
      input.symbolName,
      input.logicalPath,
      input.contractKind,
      input.taintSummary,
      JSON.stringify([...input.enforcedChecks]),
      input.trustVerdict,
      JSON.stringify([...input.evidence]),
      input.createdByTaskId,
      createdAt,
    );
    return this.listContracts(input.runId).find(
      item => item.functionEntityKey === input.functionEntityKey && item.contractKind === input.contractKind,
    )!;
  }

  listContracts(runId: string): FunctionContract[] {
    const rows = this.#db.prepare("SELECT * FROM contracts WHERE run_id = ? ORDER BY created_at DESC").all(runId) as Record<string, unknown>[];
    return rows.map(row => ({
      contractId: String(row.contract_id),
      runId: String(row.run_id),
      snapshotId: String(row.snapshot_id),
      functionEntityKey: String(row.function_entity_key),
      symbolName: String(row.symbol_name),
      logicalPath: String(row.logical_path),
      contractKind: String(row.contract_kind) as ContractKind,
      taintSummary: String(row.taint_summary),
      enforcedChecks: JSON.parse(String(row.enforced_checks_json)) as string[],
      trustVerdict: String(row.trust_verdict) as ContractTrustVerdict,
      evidence: JSON.parse(String(row.evidence_json)) as EvidenceRef[],
      createdByTaskId: String(row.created_by_task_id),
      createdAt: String(row.created_at),
    }));
  }

  upsertVerdict(input: Omit<VerdictRecord, "verdictId" | "createdAt"> & { readonly verdictId?: string }): VerdictRecord {
    const verdictId = input.verdictId ?? `verdict:${digestOf({ taskId: input.taskId, targetKey: input.targetKey, verdict: input.verdict })}`;
    const createdAt = new Date().toISOString();
    this.#db.prepare(`
      INSERT INTO verdicts (
        verdict_id, run_id, task_id, target_key, verdict, conclusion,
        reused_contract_ids_json, steps_json, evidence_json, counter_evidence_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(verdict_id) DO UPDATE SET
        verdict = excluded.verdict,
        conclusion = excluded.conclusion,
        reused_contract_ids_json = excluded.reused_contract_ids_json,
        steps_json = excluded.steps_json,
        evidence_json = excluded.evidence_json,
        counter_evidence_json = excluded.counter_evidence_json
    `).run(
      verdictId,
      input.runId,
      input.taskId,
      input.targetKey,
      input.verdict,
      input.conclusion,
      JSON.stringify([...input.reusedContractIds]),
      JSON.stringify([...input.steps]),
      JSON.stringify([...input.evidence]),
      JSON.stringify([...input.counterEvidence]),
      createdAt,
    );
    return { ...input, verdictId, createdAt };
  }

  listVerdicts(runId: string, taskId?: string): VerdictRecord[] {
    const rows = (taskId === undefined
      ? this.#db.prepare("SELECT * FROM verdicts WHERE run_id = ? ORDER BY rowid ASC").all(runId)
      : this.#db.prepare("SELECT * FROM verdicts WHERE run_id = ? AND task_id = ? ORDER BY rowid ASC").all(runId, taskId)
    ) as Record<string, unknown>[];
    return rows.map(row => ({
      verdictId: String(row.verdict_id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      targetKey: String(row.target_key),
      verdict: String(row.verdict) as TraceVerdict,
      conclusion: String(row.conclusion),
      reusedContractIds: JSON.parse(String(row.reused_contract_ids_json)) as string[],
      steps: JSON.parse(String(row.steps_json)) as TraceStep[],
      evidence: JSON.parse(String(row.evidence_json)) as EvidenceRef[],
      counterEvidence: JSON.parse(String(row.counter_evidence_json)) as string[],
      createdAt: String(row.created_at),
    }));
  }

  listTracesForTask(runId: string, taskId: string): AnalysisTrace[] {
    return this.listVerdicts(runId, taskId).map(v => ({
      traceId: v.verdictId,
      riskIds: [v.targetKey],
      verdict: v.verdict,
      reusedContractIds: v.reusedContractIds,
      steps: v.steps,
      conclusion: v.conclusion,
      evidence: v.evidence,
      counterEvidence: v.counterEvidence,
    }));
  }

  upsertFinding(runId: string, taskId: string, finding: AnalysisFinding): StoredFindingRecord {
    const createdAt = new Date().toISOString();
    this.#db.prepare(`
      INSERT INTO findings (finding_id, run_id, task_id, payload_json, verification_json, created_at)
      VALUES (?, ?, ?, ?, NULL, ?)
      ON CONFLICT(finding_id) DO UPDATE SET
        payload_json = excluded.payload_json
    `).run(finding.findingId, runId, taskId, JSON.stringify(finding), createdAt);
    return { findingId: finding.findingId, runId, taskId, finding, verification: null, createdAt };
  }

  setFindingVerification(findingId: string, verification: VerificationResult): void {
    this.#db.prepare("UPDATE findings SET verification_json = ? WHERE finding_id = ?")
      .run(JSON.stringify(verification), findingId);
  }

  listFindings(runId: string, taskId?: string): StoredFindingRecord[] {
    const rows = (taskId === undefined
      ? this.#db.prepare("SELECT * FROM findings WHERE run_id = ? ORDER BY rowid ASC").all(runId)
      : this.#db.prepare("SELECT * FROM findings WHERE run_id = ? AND task_id = ? ORDER BY rowid ASC").all(runId, taskId)
    ) as Record<string, unknown>[];
    return rows.map(row => ({
      findingId: String(row.finding_id),
      runId: String(row.run_id),
      taskId: String(row.task_id),
      finding: JSON.parse(String(row.payload_json)) as AnalysisFinding,
      verification: row.verification_json ? JSON.parse(String(row.verification_json)) as VerificationResult : null,
      createdAt: String(row.created_at),
    }));
  }

  appendActivity(input: {
    readonly eventId: string;
    readonly runId: string;
    readonly taskId: string;
    readonly componentTaskId: string;
    readonly messageId: string;
    readonly kind: string;
    readonly text: string;
    readonly details?: Record<string, unknown>;
  }): void {
    this.#db.prepare(`
      INSERT OR IGNORE INTO activity (event_id, run_id, task_id, component_task_id, message_id, kind, text, details_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.eventId,
      input.runId,
      input.taskId,
      input.componentTaskId,
      input.messageId,
      input.kind,
      input.text,
      JSON.stringify(input.details ?? {}),
      new Date().toISOString(),
    );
  }

  activityPage(runId: string, afterSeq: number, limit: number): {
    readonly events: ActivityEventRow[];
    readonly nextCursor: number;
    readonly hasMore: boolean;
  } {
    const size = Math.max(1, Math.min(limit, 200));
    const rows = this.#db.prepare(`
      SELECT seq, task_id, component_task_id, message_id, kind, text, details_json, created_at
      FROM activity WHERE run_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?
    `).all(runId, afterSeq, size + 1) as Record<string, unknown>[];
    const hasMore = rows.length > size;
    const sliced = rows.slice(0, size).map(row => ({
      seq: Number(row.seq),
      taskId: String(row.task_id),
      componentTaskId: String(row.component_task_id),
      messageId: String(row.message_id),
      kind: String(row.kind),
      text: String(row.text),
      details: JSON.parse(String(row.details_json)) as Record<string, unknown>,
      createdAt: String(row.created_at),
    }));
    const nextCursor = sliced.length > 0 ? sliced[sliced.length - 1]!.seq : afterSeq;
    return { events: sliced, nextCursor, hasMore };
  }

  recordRequestStart(input: {
    readonly requestId: string;
    readonly runId: string;
    readonly taskId: string;
    readonly componentTaskId: string;
    readonly role: "component" | "verifier";
    readonly callKind: "analysis" | "summary";
    readonly estimatedTokens: number;
    readonly requestText: string;
  }): void {
    this.#db.prepare(`
      INSERT OR REPLACE INTO model_requests (
        request_id, run_id, task_id, component_task_id, role, call_kind, state,
        estimated_tokens, request_text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `).run(
      input.requestId,
      input.runId,
      input.taskId,
      input.componentTaskId,
      input.role,
      input.callKind,
      input.estimatedTokens,
      input.requestText,
      new Date().toISOString(),
    );
  }

  recordRequestFinish(input: {
    readonly requestId: string;
    readonly state: "complete" | "failed" | "cancelled";
    readonly inputTokens?: number | null;
    readonly outputTokens?: number | null;
    readonly reasoningTokens?: number | null;
    readonly elapsedMs: number;
    readonly responseText?: string | null;
    readonly error?: string | null;
  }): void {
    this.#db.prepare(`
      UPDATE model_requests
      SET state = ?, input_tokens = ?, output_tokens = ?, reasoning_tokens = ?,
          elapsed_ms = ?, response_text = ?, error = ?
      WHERE request_id = ?
    `).run(
      input.state,
      input.inputTokens ?? null,
      input.outputTokens ?? null,
      input.reasoningTokens ?? null,
      input.elapsedMs,
      input.responseText ?? null,
      input.error ?? null,
      input.requestId,
    );
  }

  getRequest(runId: string, requestId: string): ModelRequestRow | undefined {
    const row = this.#db.prepare("SELECT * FROM model_requests WHERE run_id = ? AND request_id = ?").get(runId, requestId) as Record<string, unknown> | undefined;
    return row ? mapRequestRow(row) : undefined;
  }

  latestRequestForTask(runId: string, taskId: string, onlyComplete = false): ModelRequestRow | undefined {
    const sql = onlyComplete
      ? "SELECT * FROM model_requests WHERE run_id = ? AND task_id = ? AND state = 'complete' ORDER BY rowid DESC LIMIT 1"
      : "SELECT * FROM model_requests WHERE run_id = ? AND task_id = ? ORDER BY rowid DESC LIMIT 1";
    const row = this.#db.prepare(sql).get(runId, taskId) as Record<string, unknown> | undefined;
    return row ? mapRequestRow(row) : undefined;
  }

  requestCountForTask(runId: string, taskId: string): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS count FROM model_requests WHERE run_id = ? AND task_id = ?").get(runId, taskId) as { count: number };
    return Number(row.count);
  }

  modelRequestMeasurements(runId: string): ModelRequestMeasurement[] {
    const rows = this.#db.prepare(`
      SELECT call_kind, state, estimated_tokens, input_tokens, elapsed_ms, LENGTH(CAST(request_text AS BLOB)) AS audit_bytes
      FROM model_requests WHERE run_id = ? ORDER BY rowid ASC
    `).all(runId) as Record<string, unknown>[];
    return rows.map(row => ({
      kind: String(row.call_kind) === "summary" ? "summary" : "analysis",
      state: String(row.state),
      estimatedTokens: Number(row.estimated_tokens ?? 0),
      providerTokens: row.input_tokens == null ? null : Number(row.input_tokens),
      requestBytes: row.audit_bytes == null ? null : Number(row.audit_bytes),
      elapsedMs: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    }));
  }

  recordCompaction(input: Omit<CompactionRow, "createdAt">): void {
    this.#db.prepare(`
      INSERT OR REPLACE INTO compactions (compaction_id, run_id, task_id, tier, before_tokens, after_tokens, summary_text, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(input.compactionId, input.runId, input.taskId, input.tier, input.beforeTokens, input.afterTokens, input.summaryText, new Date().toISOString());
  }

  compactionCount(runId: string, taskId?: string): number {
    const row = (taskId === undefined
      ? this.#db.prepare("SELECT COUNT(*) AS count FROM compactions WHERE run_id = ?").get(runId)
      : this.#db.prepare("SELECT COUNT(*) AS count FROM compactions WHERE run_id = ? AND task_id = ?").get(runId, taskId)
    ) as { count: number };
    return Number(row.count);
  }

  latestCompaction(runId: string, taskId: string): CompactionRow | undefined {
    const row = this.#db.prepare("SELECT * FROM compactions WHERE run_id = ? AND task_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(runId, taskId) as Record<string, unknown> | undefined;
    return row ? mapCompactionRow(row) : undefined;
  }

  getCompaction(runId: string, compactionId: string): CompactionRow | undefined {
    const row = this.#db.prepare("SELECT * FROM compactions WHERE run_id = ? AND compaction_id = ?")
      .get(runId, compactionId) as Record<string, unknown> | undefined;
    return row ? mapCompactionRow(row) : undefined;
  }

  usageForRun(runId: string): RunUsage {
    const rows = this.#db.prepare(`
      SELECT task_id, component_task_id, role, state, estimated_tokens, input_tokens, output_tokens
      FROM model_requests WHERE run_id = ?
    `).all(runId) as Record<string, unknown>[];
    const byAgent = new Map<string, {
      agentId: string;
      role: "component" | "verifier";
      componentTaskId: string;
      inputTokens: number;
      outputTokens: number;
      unknownTokens: number;
      modelCalls: number;
    }>();
    for (const row of rows) {
      const taskId = String(row.task_id);
      const role = String(row.role) === "verifier" ? "verifier" : "component";
      const componentTaskId = String(row.component_task_id);
      let entry = byAgent.get(taskId);
      if (!entry) {
        entry = { agentId: taskId, role, componentTaskId, inputTokens: 0, outputTokens: 0, unknownTokens: 0, modelCalls: 0 };
        byAgent.set(taskId, entry);
      }
      entry.modelCalls += 1;
      if (row.input_tokens != null || row.output_tokens != null) {
        entry.inputTokens += Number(row.input_tokens ?? 0);
        entry.outputTokens += Number(row.output_tokens ?? 0);
      } else {
        entry.unknownTokens += Number(row.estimated_tokens ?? 0);
      }
    }
    const agents = [...byAgent.values()].map(a => {
      const settled = a.inputTokens + a.outputTokens;
      return {
        agentId: a.agentId,
        role: a.role,
        componentTaskId: a.componentTaskId,
        usage: {
          reservedTokens: 0,
          unknownTokens: a.unknownTokens,
          settledTokens: settled,
          usedTokens: settled + a.unknownTokens,
          remainingTokens: null,
          settledCost: 0,
          remainingCost: null,
          inputTokens: a.inputTokens,
          outputTokens: a.outputTokens,
          modelCalls: a.modelCalls,
        },
      };
    });
    const totalInput = agents.reduce((s, a) => s + a.usage.inputTokens, 0);
    const totalOutput = agents.reduce((s, a) => s + a.usage.outputTokens, 0);
    const totalUnknown = agents.reduce((s, a) => s + a.usage.unknownTokens, 0);
    const totalCalls = agents.reduce((s, a) => s + a.usage.modelCalls, 0);
    const totalSettled = totalInput + totalOutput;
    return {
      agents,
      total: {
        reservedTokens: 0,
        unknownTokens: totalUnknown,
        settledTokens: totalSettled,
        usedTokens: totalSettled + totalUnknown,
        remainingTokens: null,
        settledCost: 0,
        remainingCost: null,
        inputTokens: totalInput,
        outputTokens: totalOutput,
        modelCalls: totalCalls,
      },
    };
  }

  #tx<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}

function mapRunRow(row: Record<string, unknown>): RunRow {
  return {
    runId: String(row.run_id),
    projectId: String(row.project_id),
    snapshotId: String(row.snapshot_id),
    state: String(row.state),
    metadata: JSON.parse(String(row.metadata_json)) as Record<string, unknown>,
    error: row.error == null ? null : String(row.error),
    report: row.report_json ? JSON.parse(String(row.report_json)) as { markdown: string; json: string } : null,
    globalIndex: row.global_index_json ? JSON.parse(String(row.global_index_json)) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapComponentRow(row: Record<string, unknown>): ComponentRow {
  const rawKind = String(row.task_kind ?? "component_triage");
  const taskKind: AuditTaskKind = rawKind === "shared_handler" || rawKind === "chain_correlation" ? rawKind : "component_triage";
  return {
    taskId: String(row.task_id),
    runId: String(row.run_id),
    componentId: String(row.component_id),
    name: String(row.name),
    taskKind,
    parentTaskId: row.parent_task_id == null ? null : String(row.parent_task_id),
    followupKey: row.followup_key == null ? null : String(row.followup_key),
    followupPayload: row.followup_payload_json ? JSON.parse(String(row.followup_payload_json)) as FollowupTaskPayload : null,
    state: String(row.state),
    turnsUsed: Number(row.turns_used ?? 0),
    summary: row.summary == null ? null : String(row.summary),
    error: row.error == null ? null : String(row.error),
    phase: row.phase_json ? JSON.parse(String(row.phase_json)) as Record<string, unknown> : null,
    dossier: row.dossier_json ? JSON.parse(String(row.dossier_json)) : null,
    progress: row.progress_json ? JSON.parse(String(row.progress_json)) as ComponentRow["progress"] : null,
    checkpoint: row.checkpoint_json ? JSON.parse(String(row.checkpoint_json)) as TaskResumeCheckpoint : null,
  };
}

function mapRequestRow(row: Record<string, unknown>): ModelRequestRow {
  return {
    requestId: String(row.request_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    componentTaskId: String(row.component_task_id),
    role: String(row.role) === "verifier" ? "verifier" : "component",
    callKind: String(row.call_kind) === "summary" ? "summary" : "analysis",
    state: String(row.state),
    estimatedTokens: Number(row.estimated_tokens ?? 0),
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    reasoningTokens: row.reasoning_tokens == null ? null : Number(row.reasoning_tokens),
    elapsedMs: row.elapsed_ms == null ? null : Number(row.elapsed_ms),
    requestText: String(row.request_text),
    responseText: row.response_text == null ? null : String(row.response_text),
    error: row.error == null ? null : String(row.error),
    createdAt: String(row.created_at),
  };
}

function mapCompactionRow(row: Record<string, unknown>): CompactionRow {
  return {
    compactionId: String(row.compaction_id),
    runId: String(row.run_id),
    taskId: String(row.task_id),
    tier: Number(row.tier) === 3 ? 3 : 2,
    beforeTokens: Number(row.before_tokens),
    afterTokens: Number(row.after_tokens),
    summaryText: String(row.summary_text),
    createdAt: String(row.created_at),
  };
}
