import { DatabaseSync } from "node:sqlite";
import { PluginError } from "@arkreverse/plugin-sdk";
import { decideRound, stateForStopReason } from "../domain/round.js";
import type { AnalysisTrace, AnalysisFinding } from "../domain/analysis-result.js";
import { digestOf } from "../domain/identity.js";
import type {
  AgentExecutionRecord,
  CommitRoundInput,
  CommitRoundResult,
  ComponentRecord,
  DomainActionInput,
  DomainActionRecord,
  DomainEventRecord,
  PhaseIntentInput,
  PhaseIntentRecord,
  PhaseReceiptInput,
  PhaseReceiptRecord,
  RoundRecord,
  RunRecord,
  StageRiskInput,
} from "./types.js";

interface RunRow {
  readonly run_id: string;
  readonly project_id: string;
  readonly snapshot_id: string;
  readonly run_config_hash: string;
  readonly state: string;
  readonly revision: number;
  readonly created_at: string;
}

interface ComponentRow {
  readonly task_id: string;
  readonly run_id: string;
  readonly component_id: string;
  readonly state: string;
  readonly rounds_completed: number;
  readonly empty_streak: number;
}

interface RoundRow {
  readonly task_id: string;
  readonly round_no: number;
  readonly new_risk_count: number;
  readonly empty_streak: number;
  readonly rounds_completed: number;
  readonly valid_search: number;
  readonly stop_reason: string;
  readonly component_state: string;
  readonly committed_at: string;
}

interface IntentRow {
  readonly step_key: string;
  readonly run_id: string;
  readonly task_id: string;
  readonly round_no: number;
  readonly phase: string;
  readonly snapshot_id: string;
  readonly run_config_hash: string;
  readonly start_checkpoint_ref: string | null;
  readonly created_at: string;
}

interface ReceiptRow {
  readonly step_key: string;
  readonly outcome: string;
  readonly output_ref: string | null;
  readonly end_checkpoint_ref: string | null;
  readonly coverage_json: string;
  readonly revision: number;
  readonly accepted_action_refs_json: string;
  readonly created_at: string;
}

interface ActionRow {
  readonly action_id: string;
  readonly step_key: string;
  readonly command_fingerprint: string;
  readonly payload_hash: string;
  readonly result_json: string;
  readonly created_at: string;
}

interface EventRow {
  readonly seq: number;
  readonly event_id: string;
  readonly run_id: string;
  readonly aggregate_id: string;
  readonly revision: number;
  readonly type: string;
  readonly payload_json: string;
  readonly occurred_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_documents (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_activity (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL, task_id TEXT NOT NULL, component_task_id TEXT NOT NULL,
  message_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
  details_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_activity_run_seq ON agent_activity(run_id, seq);
CREATE TABLE IF NOT EXISTS tool_evidence (
  evidence_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, task_id TEXT NOT NULL, phase TEXT NOT NULL,
  tool TEXT NOT NULL, args_json TEXT NOT NULL, hash TEXT NOT NULL, content TEXT NOT NULL, coverage_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_executions (
  step_key TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  result_json TEXT,
  start_checkpoint_ref TEXT,
  checkpoint_ref TEXT
);
CREATE TABLE IF NOT EXISTS agent_outputs (
  ref TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  metadata_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phase_analysis (
  step_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  traces_json TEXT NOT NULL,
  findings_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS traced_risks (
  task_id TEXT NOT NULL,
  risk_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  PRIMARY KEY (task_id, risk_id)
);
CREATE TABLE IF NOT EXISTS migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  run_config_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS components (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  state TEXT NOT NULL,
  rounds_completed INTEGER NOT NULL DEFAULT 0,
  empty_streak INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rounds (
  task_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  new_risk_count INTEGER NOT NULL,
  empty_streak INTEGER NOT NULL,
  rounds_completed INTEGER NOT NULL,
  valid_search INTEGER NOT NULL,
  stop_reason TEXT NOT NULL,
  component_state TEXT NOT NULL,
  committed_at TEXT NOT NULL,
  PRIMARY KEY (task_id, round_no)
);
CREATE TABLE IF NOT EXISTS risk_sites (
  run_id TEXT NOT NULL,
  risk_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  function_entity_key TEXT NOT NULL,
  pc INTEGER NOT NULL,
  operation_kind TEXT NOT NULL,
  data_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (run_id, risk_id),
  UNIQUE (run_id, fingerprint)
);
CREATE TABLE IF NOT EXISTS round_staged_risks (
  task_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  risk_id TEXT NOT NULL,
  PRIMARY KEY (task_id, round_no, risk_id)
);
CREATE TABLE IF NOT EXISTS component_risks (
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  risk_id TEXT NOT NULL,
  first_round_no INTEGER NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY (task_id, risk_id)
);
CREATE TABLE IF NOT EXISTS round_attempts (
  task_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  attempt_no INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, round_no, attempt_no)
);
CREATE TABLE IF NOT EXISTS phase_intents (
  step_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  round_no INTEGER NOT NULL,
  phase TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  run_config_hash TEXT NOT NULL,
  start_checkpoint_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phase_receipts (
  step_key TEXT PRIMARY KEY,
  outcome TEXT NOT NULL,
  output_ref TEXT,
  end_checkpoint_ref TEXT,
  coverage_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  accepted_action_refs_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS domain_actions (
  action_id TEXT PRIMARY KEY,
  step_key TEXT NOT NULL,
  command_fingerprint TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (step_key, command_fingerprint)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);
`;

export class StateDatabase {
  readonly #db: DatabaseSync;
  #inTransaction = false;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  static open(path: string): StateDatabase {
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    db.exec("PRAGMA foreign_keys = ON");
    const database = new StateDatabase(db);
    database.#migrate();
    return database;
  }

  close(): void {
    this.#db.close();
  }

  setDocument(key: string, value: unknown): void {
    this.#db.prepare("INSERT INTO runtime_documents (key, value_json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json")
      .run(key, JSON.stringify(value));
  }

  getDocument<T>(key: string): T | undefined {
    const row = this.#db.prepare("SELECT value_json FROM runtime_documents WHERE key = ?").get(key) as { value_json: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value_json) as T;
  }

  listRuns(): RunRecord[] {
    const rows = this.#db.prepare("SELECT run_id FROM runs ORDER BY created_at DESC").all() as { run_id: string }[];
    return rows.map(row => this.getRun(row.run_id)!);
  }

  appendActivity(input: { eventId: string; runId: string; taskId: string; componentTaskId: string;
    messageId: string; kind: string; text: string; details?: Record<string, unknown> }): void {
    this.#db.prepare(`INSERT OR IGNORE INTO agent_activity
      (event_id,run_id,task_id,component_task_id,message_id,kind,text,details_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(input.eventId, input.runId, input.taskId, input.componentTaskId, input.messageId, input.kind, input.text,
        JSON.stringify(input.details ?? {}), new Date().toISOString());
  }

  activityPage(runId: string, after: number, limit = 200) {
    const rows = this.#db.prepare(`SELECT seq,task_id,component_task_id,message_id,kind,text,details_json,created_at
      FROM agent_activity WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?`).all(runId, after, limit + 1) as
      { seq: number; task_id: string; component_task_id: string; message_id: string; kind: string; text: string; details_json: string; created_at: string }[];
    const events = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const event = { seq: row.seq, taskId: row.task_id, componentTaskId: row.component_task_id, messageId: row.message_id,
        kind: row.kind, text: row.text, details: JSON.parse(row.details_json) as Record<string, unknown>, createdAt: row.created_at };
      const size = Buffer.byteLength(JSON.stringify(event));
      if (events.length > 0 && bytes + size > 192 * 1024) break;
      events.push(event); bytes += size;
    }
    return { events, nextCursor: events.at(-1)?.seq ?? after, hasMore: rows.length > events.length };
  }

  responseAudits(runId: string): Array<{ ref: string; content: string; taskId: string; stepKey: string }> {
    const prefix = `${runId}:`;
    return (this.#db.prepare(`SELECT ref,content,metadata_json FROM agent_outputs WHERE ref LIKE 'response:request:%'
      AND (json_extract(metadata_json,'$.taskId') IN (SELECT task_id FROM components WHERE run_id = ?)
        OR substr(json_extract(metadata_json,'$.taskId'),1,?) = ?) ORDER BY rowid`)
      .all(runId, prefix.length, prefix) as { ref: string; content: string; metadata_json: string }[]).map(row => {
      const metadata = JSON.parse(row.metadata_json) as { taskId: string; stepKey?: string };
      return { ref: row.ref, content: row.content, taskId: metadata.taskId, stepKey: metadata.stepKey ?? "" };
    });
  }

  #runScope(runId: string) {
    const tasks = new Set((this.#db.prepare(`SELECT task_id FROM components WHERE run_id = ?
      UNION SELECT task_id FROM phase_intents WHERE run_id = ? UNION SELECT task_id FROM tool_evidence WHERE run_id = ?`)
      .all(runId, runId, runId) as { task_id: string }[]).map(row => row.task_id));
    const ownsId = (value: unknown): boolean => typeof value === "string" &&
      (value === runId || value.startsWith(`${runId}:`) || [...tasks].some(task => value === task || value.startsWith(`${task}:`)));
    const steps = new Set((this.#db.prepare("SELECT step_key FROM phase_intents WHERE run_id = ?").all(runId) as { step_key: string }[]).map(row => row.step_key));
    const threads = new Set<string>();
    for (const row of this.#db.prepare("SELECT step_key, thread_id FROM agent_executions").all() as { step_key: string; thread_id: string }[]) {
      if (steps.has(row.step_key) || ownsId(row.step_key) || row.thread_id.startsWith(`thread:${runId}:`)) {
        steps.add(row.step_key); threads.add(row.thread_id);
      }
    }
    return { tasks, steps, threads, ownsId };
  }

  runThreadIds(runId: string): string[] { return [...this.#runScope(runId).threads]; }

  /** Deletes only this run. The service first stops its writers and removes SDK threads. */
  deleteRun(runId: string): boolean {
    return this.#transaction(() => {
      if (!this.getRun(runId)) return false;
      const { tasks, steps, ownsId } = this.#runScope(runId);
      const ownsMetadata = (value: unknown): boolean => {
        if (!value || typeof value !== "object") return false;
        const record = value as Record<string, unknown>;
        if (typeof record.runId === "string") return record.runId === runId;
        return ownsId(record.taskId) || ownsId(record.componentTaskId) || ownsId(record.stepKey);
      };
      const outputs = new Set<string>(), documents = new Set<string>(), histories = new Set<string>();
      const receipt = this.#db.prepare("SELECT output_ref FROM phase_receipts WHERE step_key = ?");
      for (const step of steps) {
        const row = receipt.get(step) as { output_ref: string | null } | undefined;
        if (row?.output_ref) outputs.add(row.output_ref);
      }
      for (const row of this.#db.prepare("SELECT ref, metadata_json FROM agent_outputs").all() as { ref: string; metadata_json: string }[]) {
        const metadata = JSON.parse(row.metadata_json) as Record<string, unknown>;
        if (ownsMetadata(metadata)) outputs.add(row.ref);
        else if (metadata.kind === "phase-correction" || Object.keys(metadata).length === 0) {
          // Older correction/verifier payloads omitted ownership in metadata.
          try {
            const payload = JSON.parse(this.getOutput(row.ref)!) as Record<string, unknown>;
            if (ownsMetadata(payload) || ownsId((payload.finding as { findingId?: unknown } | undefined)?.findingId)) outputs.add(row.ref);
          } catch { /* Unattributed material must not be guessed from its text. */ }
        }
      }
      for (const { key } of this.#db.prepare("SELECT key FROM runtime_documents").all() as { key: string }[]) {
        if (ownsId(key) || ((key.startsWith("context:") || key.startsWith("summary:") || key.startsWith("history:owner:"))
          && ownsMetadata(this.getDocument(key)))) {
          documents.add(key);
          const value = this.getDocument<{ historyPath?: unknown }>(key);
          if (typeof value?.historyPath === "string") histories.add(value.historyPath);
        }
      }
      for (const path of histories) {
        const owner = this.getDocument<{ runId?: string }>(`history:owner:${path}`);
        if (owner?.runId && owner.runId !== runId) { histories.delete(path); continue; }
        documents.add(`history:${path}`); documents.add(`history:owner:${path}`);
      }
      if (histories.size) {
        const index = this.getDocument<string[]>("history:__index__") ?? [];
        this.setDocument("history:__index__", index.filter(path => !histories.has(path)));
      }
      for (const step of steps) {
        for (const table of ["domain_actions", "phase_receipts", "phase_analysis", "agent_executions", "phase_intents"]) {
          this.#db.prepare(`DELETE FROM ${table} WHERE step_key = ?`).run(step);
        }
      }
      for (const task of tasks) for (const table of ["traced_risks", "round_staged_risks", "round_attempts", "rounds", "phase_analysis", "component_risks"]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE task_id = ?`).run(task);
      }
      for (const table of ["tool_evidence", "component_risks", "risk_sites", "components", "events", "agent_activity"]) {
        this.#db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(runId);
      }
      const referenced = this.#db.prepare("SELECT 1 FROM phase_receipts WHERE output_ref = ? LIMIT 1");
      const removeOutput = this.#db.prepare("DELETE FROM agent_outputs WHERE ref = ?");
      for (const ref of outputs) if (!referenced.get(ref)) removeOutput.run(ref);
      const removeDocument = this.#db.prepare("DELETE FROM runtime_documents WHERE key = ?");
      for (const key of documents) removeDocument.run(key);
      this.#db.prepare("DELETE FROM runs WHERE run_id = ?").run(runId);
      return true;
    });
  }

  listRisks(runId: string): Array<{ riskId: string; artifactId: string; functionEntityKey: string; pc: number;
    operationKind: string; dataRole: string; taskIds: string[] }> {
    const rows = this.#db.prepare(`SELECT risk_id, artifact_id, function_entity_key, pc, operation_kind, data_role FROM risk_sites
      WHERE run_id = ? ORDER BY risk_id`).all(runId) as Array<Record<string, string | number>>;
    return rows.map(row => ({ riskId: String(row.risk_id), artifactId: String(row.artifact_id), functionEntityKey: String(row.function_entity_key),
      pc: Number(row.pc), operationKind: String(row.operation_kind), dataRole: String(row.data_role),
      taskIds: (this.#db.prepare(
        `SELECT task_id FROM component_risks WHERE run_id = ? AND risk_id = ?
         UNION
         SELECT rsr.task_id FROM round_staged_risks rsr
           JOIN components c ON c.task_id = rsr.task_id
           WHERE c.run_id = ? AND rsr.risk_id = ?`
      ).all(runId, row.risk_id!, runId, row.risk_id!) as { task_id: string }[]).map(link => link.task_id) }));
  }

  recordEvidence(input: { evidenceId: string; runId: string; taskId: string; phase: string; tool: string;
    args: unknown; hash: string; content: string; coverage: unknown }): void {
    this.#db.prepare(`INSERT OR IGNORE INTO tool_evidence (evidence_id, run_id, task_id, phase, tool, args_json, hash, content, coverage_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.evidenceId, input.runId, input.taskId, input.phase, input.tool, JSON.stringify(input.args), input.hash, input.content, JSON.stringify(input.coverage));
  }

  evidence(runId: string, evidenceId: string): { evidenceId: string; tool: string; args: unknown; hash: string; content: string; coverage: unknown } | undefined {
    const row = this.#db.prepare("SELECT * FROM tool_evidence WHERE run_id = ? AND evidence_id = ?").get(runId, evidenceId) as
      { evidence_id: string; tool: string; args_json: string; hash: string; content: string; coverage_json: string } | undefined;
    return row === undefined ? undefined : { evidenceId: row.evidence_id, tool: row.tool, args: JSON.parse(row.args_json),
      hash: row.hash, content: row.content, coverage: JSON.parse(row.coverage_json) };
  }

  evidenceSummary(runId: string): Array<{ taskId: string; phase: string; tool: string; args: unknown; coverage: unknown }> {
    return (this.#db.prepare("SELECT task_id, phase, tool, args_json, coverage_json FROM tool_evidence WHERE run_id = ?").all(runId) as
      { task_id: string; phase: string; tool: string; args_json: string; coverage_json: string }[]).map(row => ({
      taskId: row.task_id, phase: row.phase, tool: row.tool, args: JSON.parse(row.args_json), coverage: JSON.parse(row.coverage_json),
    }));
  }

  #migrate(): void {
    this.#db.exec(SCHEMA);
    this.#db
      .prepare("INSERT OR IGNORE INTO migrations (version, applied_at) VALUES (?, ?)")
      .run(1, new Date().toISOString());
    this.#db.prepare("INSERT OR IGNORE INTO migrations (version, applied_at) VALUES (?, ?)")
      .run(2, new Date().toISOString());
  }

  #transaction<T>(work: () => T): T {
    if (this.#inTransaction) return work();
    this.#db.exec("BEGIN IMMEDIATE");
    this.#inTransaction = true;
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    } finally {
      this.#inTransaction = false;
    }
  }

  getExecution(stepKey: string): AgentExecutionRecord | undefined {
    const row = this.#db.prepare("SELECT * FROM agent_executions WHERE step_key = ?").get(stepKey) as
      { step_key: string; request_hash: string; thread_id: string; result_json: string | null;
        start_checkpoint_ref: string | null; checkpoint_ref: string | null } | undefined;
    return row === undefined ? undefined : { stepKey: row.step_key, requestHash: row.request_hash,
      threadId: row.thread_id, resultJson: row.result_json, startCheckpointRef: row.start_checkpoint_ref, checkpointRef: row.checkpoint_ref };
  }

  latestExecution(threadId: string): AgentExecutionRecord | undefined {
    const row = this.#db.prepare("SELECT step_key FROM agent_executions WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(threadId) as { step_key: string } | undefined;
    return row === undefined ? undefined : this.getExecution(row.step_key);
  }

  putOutput(ref: string, content: string, metadata: Readonly<Record<string, unknown>>): void {
    const existing = this.getOutput(ref);
    if (existing !== undefined && existing !== content) throw new PluginError("REVISION_CONFLICT", `Output ${ref} changed its content`);
    this.#db.prepare("INSERT OR IGNORE INTO agent_outputs (ref, content, metadata_json) VALUES (?, ?, ?)")
      .run(ref, content, JSON.stringify(metadata));
  }

  getOutput(ref: string): string | undefined {
    return (this.#db.prepare("SELECT content FROM agent_outputs WHERE ref = ?").get(ref) as { content: string } | undefined)?.content;
  }

  latestResponseRequestRef(taskId: string): string | undefined {
    const row = this.#db.prepare(`SELECT ref FROM agent_outputs
      WHERE ref LIKE 'response:request:%' AND json_extract(metadata_json, '$.taskId') = ? ORDER BY rowid DESC LIMIT 1`)
      .get(taskId) as { ref: string } | undefined;
    return row?.ref.slice("response:".length);
  }

  beginExecution(input: Omit<AgentExecutionRecord, "resultJson" | "checkpointRef">): void {
    const existing = this.getExecution(input.stepKey);
    if (existing !== undefined) {
      if (existing.requestHash !== input.requestHash || existing.threadId !== input.threadId) {
        throw new PluginError("REVISION_CONFLICT", `Execution ${input.stepKey} changed its request or thread`);
      }
      return;
    }
    this.#db.prepare(`INSERT INTO agent_executions
      (step_key, request_hash, thread_id, start_checkpoint_ref) VALUES (?, ?, ?, ?)`)
      .run(input.stepKey, input.requestHash, input.threadId, input.startCheckpointRef);
  }

  completeExecution(stepKey: string, resultJson: string, checkpointRef: string | null): void {
    const previous = this.getExecution(stepKey);
    if (previous === undefined) throw new PluginError("INVALID_ARGUMENT", "Execution intent is missing");
    if (previous.resultJson !== null && previous.resultJson !== resultJson) {
      throw new PluginError("REVISION_CONFLICT", `Execution ${stepKey} changed its output`);
    }
    this.#db.prepare("UPDATE agent_executions SET result_json = ?, checkpoint_ref = ? WHERE step_key = ?")
      .run(resultJson, checkpointRef, stepKey);
  }

  getPendingWork(taskId: string, phase: string): string[] {
    const row = this.#db.prepare(`SELECT r.coverage_json FROM phase_receipts r JOIN phase_intents i ON i.step_key = r.step_key
      WHERE i.task_id = ? AND i.phase = ? ORDER BY i.round_no DESC,
        CASE WHEN i.step_key LIKE '%:trace:complete' THEN 0 ELSE 1 END, r.created_at DESC, i.step_key DESC LIMIT 1`).get(taskId, phase) as
      { coverage_json: string } | undefined;
    if (row === undefined) return [];
    const coverage = JSON.parse(row.coverage_json) as { pendingWork?: unknown };
    return Array.isArray(coverage?.pendingWork) ? coverage.pendingWork.filter((item): item is string => typeof item === "string") : [];
  }

  getPendingTraceRiskIds(taskId: string, roundNo: number): string[] {
    const rows = this.#db.prepare(`SELECT risk_id FROM (
      SELECT risk_id FROM component_risks WHERE task_id = ?
      UNION SELECT risk_id FROM round_staged_risks WHERE task_id = ? AND round_no = ?
    ) WHERE risk_id NOT IN (SELECT risk_id FROM traced_risks WHERE task_id = ?) ORDER BY risk_id`)
      .all(taskId, taskId, roundNo, taskId) as { risk_id: string }[];
    return rows.map(row => row.risk_id);
  }

  recordLiveTrace(input: { readonly stepKey: string; readonly taskId: string; readonly trace: AnalysisTrace;
    readonly completedRiskIds?: readonly string[] }): { readonly traceCount: number } {
    let traceCount = 0;
    this.#transaction(() => {
      const existing = this.getStepAnalysis(input.stepKey);
      const traces = [...existing.traces.filter(item => item.traceId !== input.trace.traceId), input.trace];
      traceCount = traces.length;
      this.#db.prepare(`INSERT INTO phase_analysis (step_key, task_id, traces_json, findings_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (step_key) DO UPDATE SET traces_json = excluded.traces_json`)
        .run(input.stepKey, input.taskId, JSON.stringify(traces), JSON.stringify(existing.findings));
      for (const riskId of input.completedRiskIds ?? []) {
        this.#db.prepare("INSERT OR IGNORE INTO traced_risks (task_id, risk_id, step_key) VALUES (?, ?, ?)")
          .run(input.taskId, riskId, input.stepKey);
      }
    });
    return { traceCount };
  }

  recordLiveFinding(input: { readonly stepKey: string; readonly taskId: string; readonly finding: AnalysisFinding }): { readonly findingCount: number } {
    let findingCount = 0;
    this.#transaction(() => {
      const existing = this.getStepAnalysis(input.stepKey);
      const findings = [...existing.findings.filter(item => item.findingId !== input.finding.findingId), input.finding];
      findingCount = findings.length;
      this.#db.prepare(`INSERT INTO phase_analysis (step_key, task_id, traces_json, findings_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (step_key) DO UPDATE SET findings_json = excluded.findings_json`)
        .run(input.stepKey, input.taskId, JSON.stringify(existing.traces), JSON.stringify(findings));
    });
    return { findingCount };
  }

  getStepAnalysis(stepKey: string): { traces: AnalysisTrace[]; findings: AnalysisFinding[]; tracedRiskIds: string[] } {
    const row = this.#db.prepare("SELECT traces_json, findings_json FROM phase_analysis WHERE step_key = ?")
      .get(stepKey) as { traces_json: string; findings_json: string } | undefined;
    const traced = this.#db.prepare("SELECT risk_id FROM traced_risks WHERE step_key = ? ORDER BY risk_id")
      .all(stepKey) as { risk_id: string }[];
    return {
      traces: row ? JSON.parse(row.traces_json) as AnalysisTrace[] : [],
      findings: row ? JSON.parse(row.findings_json) as AnalysisFinding[] : [],
      tracedRiskIds: traced.map(item => item.risk_id),
    };
  }

  commitPhase(input: { readonly taskId: string; readonly candidates: readonly StageRiskInput[];
    readonly receipt: Omit<PhaseReceiptInput, "acceptedActionRefs">; readonly completedRiskIds?: readonly string[];
    readonly startCheckpointRef?: string;
    readonly traces?: readonly AnalysisTrace[]; readonly findings?: readonly AnalysisFinding[] }): void {
    this.#transaction(() => {
      const existing = this.getStepAnalysis(input.receipt.stepKey);
      const mergedTraces = new Map<string, AnalysisTrace>();
      for (const trace of existing.traces) mergedTraces.set(trace.traceId, trace);
      for (const trace of input.traces ?? []) mergedTraces.set(trace.traceId, trace);
      const mergedFindings = new Map<string, AnalysisFinding>();
      for (const finding of existing.findings) mergedFindings.set(finding.findingId, finding);
      for (const finding of input.findings ?? []) mergedFindings.set(finding.findingId, finding);
      const finalTraces = [...mergedTraces.values()];
      const finalFindings = [...mergedFindings.values()];
      const action = this.recordAction({ actionId: `action:${digestOf(input.receipt.stepKey)}`, stepKey: input.receipt.stepKey,
        commandFingerprint: "accept-phase:v1", payloadHash: digestOf(input),
        result: { riskIds: input.candidates.map(candidate => candidate.riskId),
          traceIds: finalTraces.map(trace => trace.traceId), findingIds: finalFindings.map(finding => finding.findingId) } });
      for (const candidate of input.candidates) this.stageRisk(candidate);
      this.#db.prepare(`INSERT INTO phase_analysis (step_key, task_id, traces_json, findings_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (step_key) DO UPDATE SET traces_json = excluded.traces_json, findings_json = excluded.findings_json`)
        .run(input.receipt.stepKey, input.taskId, JSON.stringify(finalTraces), JSON.stringify(finalFindings));
      for (const riskId of input.completedRiskIds ?? []) {
        this.#db.prepare("INSERT OR IGNORE INTO traced_risks (task_id, risk_id, step_key) VALUES (?, ?, ?)")
          .run(input.taskId, riskId, input.receipt.stepKey);
      }
      if (input.startCheckpointRef !== undefined) this.#db.prepare("UPDATE phase_intents SET start_checkpoint_ref = ? WHERE step_key = ?")
        .run(input.startCheckpointRef, input.receipt.stepKey);
      this.completeReceipt({ ...input.receipt, acceptedActionRefs: [action.actionId] });
    });
  }

  listAnalysis(taskId: string): { traces: AnalysisTrace[]; findings: AnalysisFinding[] } {
    const rows = this.#db.prepare(`SELECT traces_json, findings_json FROM phase_analysis
      WHERE task_id = ? ORDER BY step_key`).all(taskId) as { traces_json: string; findings_json: string }[];
    const traces = new Map<string, AnalysisTrace>();
    const findings = new Map<string, AnalysisFinding>();
    for (const row of rows) {
      for (const trace of JSON.parse(row.traces_json) as AnalysisTrace[]) traces.set(trace.traceId, trace);
      for (const finding of JSON.parse(row.findings_json) as AnalysisFinding[]) findings.set(finding.findingId, finding);
    }
    return { traces: [...traces.values()], findings: [...findings.values()] };
  }

  createRun(record: RunRecord): void {
    this.#db
      .prepare(
        `INSERT INTO runs (run_id, project_id, snapshot_id, run_config_hash, state, revision, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(record.runId, record.projectId, record.snapshotId, record.runConfigHash, record.state, record.revision, record.createdAt);
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM runs WHERE run_id = ?")
      .get(runId) as RunRow | undefined;
    if (row === undefined) return undefined;
    return {
      runId: row.run_id,
      projectId: row.project_id,
      snapshotId: row.snapshot_id,
      runConfigHash: row.run_config_hash,
      state: row.state,
      revision: row.revision,
      createdAt: row.created_at,
    };
  }

  updateRunState(runId: string, state: string, revision: number): void {
    const result = this.#db.prepare("UPDATE runs SET state = ?, revision = ? WHERE run_id = ?").run(state, revision, runId);
    if (result.changes === 0) throw new PluginError("INVALID_ARGUMENT", `Run ${runId} does not exist`);
  }

  listComponents(runId: string): ComponentRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM components WHERE run_id = ? ORDER BY component_id")
      .all(runId) as unknown as ComponentRow[];
    return rows.map(row => ({
      taskId: row.task_id,
      runId: row.run_id,
      componentId: row.component_id,
      state: row.state,
      roundsCompleted: row.rounds_completed,
      emptyStreak: row.empty_streak,
    }));
  }

  createComponent(record: ComponentRecord): void {
    this.#db
      .prepare(
        `INSERT INTO components (task_id, run_id, component_id, state, rounds_completed, empty_streak)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(record.taskId, record.runId, record.componentId, record.state, record.roundsCompleted, record.emptyStreak);
  }

  getComponent(taskId: string): ComponentRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM components WHERE task_id = ?")
      .get(taskId) as ComponentRow | undefined;
    if (row === undefined) return undefined;
    return {
      taskId: row.task_id,
      runId: row.run_id,
      componentId: row.component_id,
      state: row.state,
      roundsCompleted: row.rounds_completed,
      emptyStreak: row.empty_streak,
    };
  }

  setComponentState(taskId: string, state: string): void {
    this.#db.prepare("UPDATE components SET state = ? WHERE task_id = ?").run(state, taskId);
  }

  getComponentRiskIds(taskId: string): string[] {
    const rows = this.#db
      .prepare("SELECT risk_id FROM component_risks WHERE task_id = ? ORDER BY risk_id")
      .all(taskId) as Array<{ readonly risk_id: string }>;
    return rows.map(row => row.risk_id);
  }

  getStagedRiskIds(taskId: string, roundNo: number): string[] {
    const rows = this.#db
      .prepare("SELECT risk_id FROM round_staged_risks WHERE task_id = ? AND round_no = ? ORDER BY risk_id")
      .all(taskId, roundNo) as Array<{ readonly risk_id: string }>;
    return rows.map(row => row.risk_id);
  }

  requeueComponentForLeads(taskId: string): void {
    this.#db
      .prepare("UPDATE components SET empty_streak = 0, state = 'analyzing' WHERE task_id = ?")
      .run(taskId);
  }

  getRound(taskId: string, roundNo: number): RoundRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM rounds WHERE task_id = ? AND round_no = ?")
      .get(taskId, roundNo) as RoundRow | undefined;
    if (row === undefined) return undefined;
    return {
      taskId: row.task_id,
      roundNo: row.round_no,
      newRiskCount: row.new_risk_count,
      emptyStreak: row.empty_streak,
      roundsCompleted: row.rounds_completed,
      validSearch: row.valid_search === 1,
      stopReason: row.stop_reason,
      committedAt: row.committed_at,
    };
  }

  stageRisk(input: StageRiskInput): void {
    const now = new Date().toISOString();
    this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO risk_sites (run_id, risk_id, fingerprint, artifact_id, function_entity_key, pc,
             operation_kind, data_role, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_id, fingerprint) DO NOTHING`,
        )
        .run(
          input.runId,
          input.riskId,
          input.fingerprint,
          input.artifactId,
          input.functionEntityKey,
          input.pc,
          input.operationKind,
          input.dataRole,
          now,
        );
      const row = this.#db
        .prepare("SELECT risk_id FROM risk_sites WHERE run_id = ? AND fingerprint = ?")
        .get(input.runId, input.fingerprint) as { readonly risk_id: string } | undefined;
      if (row === undefined) throw new PluginError("STORAGE_UNAVAILABLE", "risk site was not persisted");
      this.#db
        .prepare("INSERT OR IGNORE INTO round_staged_risks (task_id, round_no, risk_id) VALUES (?, ?, ?)")
        .run(input.taskId, input.roundNo, row.risk_id);
    });
  }

  commitRound(input: CommitRoundInput): CommitRoundResult {
    const existing = this.getRound(input.taskId, input.roundNo);
    if (existing !== undefined) {
      const component = this.getComponent(input.taskId);
      return {
        taskId: existing.taskId,
        roundNo: existing.roundNo,
        newRiskCount: existing.newRiskCount,
        emptyStreak: existing.emptyStreak,
        roundsCompleted: existing.roundsCompleted,
        stopReason: existing.stopReason,
        componentState: component?.state ?? fallbackComponentState(existing.stopReason),
        replayed: true,
      };
    }

    return this.#transaction(() => {
      const component = this.getComponent(input.taskId);
      if (component === undefined) {
        throw new PluginError("INVALID_ARGUMENT", `component ${input.taskId} does not exist`);
      }
      const staged = this.#db
        .prepare("SELECT risk_id FROM round_staged_risks WHERE task_id = ? AND round_no = ? ORDER BY risk_id")
        .all(input.taskId, input.roundNo) as Array<{ readonly risk_id: string }>;
      const insertLink = this.#db.prepare(
        `INSERT OR IGNORE INTO component_risks (run_id, task_id, risk_id, first_round_no, status)
         VALUES (?, ?, ?, ?, 'pending')`,
      );
      for (const row of staged) insertLink.run(input.runId, input.taskId, row.risk_id, input.roundNo);

      const countRow = this.#db
        .prepare("SELECT COUNT(*) AS count FROM component_risks WHERE task_id = ? AND first_round_no = ?")
        .get(input.taskId, input.roundNo) as { readonly count: number };
      const newRiskCount = countRow.count;

      const decision = decideRound({
        state: { roundsCompleted: component.roundsCompleted, emptyStreak: component.emptyStreak },
        limits: {
          maxRounds: input.maxRounds,
          emptyRoundsToStop: input.emptyRoundsToStop,
          maxAttemptsPerRound: input.maxAttemptsPerRound,
        },
        newRiskCount,
        validSearch: input.validSearch,
        hasPendingWork: input.hasPendingWork,
        hasOutstandingWork: input.hasOutstandingWork,
      });
      const componentState = stateForStopReason(decision.stopReason);
      this.#db
        .prepare("UPDATE components SET rounds_completed = ?, empty_streak = ?, state = ? WHERE task_id = ?")
        .run(decision.roundsCompleted, decision.emptyStreak, componentState, input.taskId);

      const committedAt = new Date().toISOString();
      this.#db
        .prepare(
          `INSERT INTO rounds (task_id, round_no, new_risk_count, empty_streak, rounds_completed,
             valid_search, stop_reason, component_state, committed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.taskId,
          input.roundNo,
          newRiskCount,
          decision.emptyStreak,
          decision.roundsCompleted,
          input.validSearch ? 1 : 0,
          decision.stopReason,
          componentState,
          committedAt,
        );

      this.#appendEventInTransaction({
        eventId: `${input.taskId}:round:${input.roundNo}:committed`,
        runId: input.runId,
        aggregateId: input.taskId,
        revision: decision.roundsCompleted,
        type: "round.committed",
        payload: {
          taskId: input.taskId,
          roundNo: input.roundNo,
          newRiskCount,
          emptyStreak: decision.emptyStreak,
          stopReason: decision.stopReason,
          validSearch: input.validSearch,
        },
        occurredAt: committedAt,
      });

      return {
        taskId: input.taskId,
        roundNo: input.roundNo,
        newRiskCount,
        emptyStreak: decision.emptyStreak,
        roundsCompleted: decision.roundsCompleted,
        stopReason: decision.stopReason,
        componentState,
        replayed: false,
      };
    });
  }

  recordAttemptFailure(taskId: string, roundNo: number, outcome: string, error: string | null): number {
    const countRow = this.#db
      .prepare("SELECT COUNT(*) AS count FROM round_attempts WHERE task_id = ? AND round_no = ?")
      .get(taskId, roundNo) as { readonly count: number };
    const attemptNo = countRow.count + 1;
    this.#db
      .prepare(
        "INSERT INTO round_attempts (task_id, round_no, attempt_no, outcome, error, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(taskId, roundNo, attemptNo, outcome, error, new Date().toISOString());
    return attemptNo;
  }

  countAttempts(taskId: string, roundNo: number): number {
    const row = this.#db
      .prepare("SELECT COUNT(*) AS count FROM round_attempts WHERE task_id = ? AND round_no = ?")
      .get(taskId, roundNo) as { readonly count: number };
    return row.count;
  }

  latestAttemptError(taskId: string): string | null {
    const row = this.#db.prepare("SELECT error FROM round_attempts WHERE task_id = ? ORDER BY round_no DESC, attempt_no DESC LIMIT 1")
      .get(taskId) as { error: string | null } | undefined;
    return row?.error ?? null;
  }

  recordIntent(input: PhaseIntentInput): PhaseIntentRecord {
    const existing = this.getIntent(input.stepKey);
    if (existing !== undefined) {
      if (existing.snapshotId !== input.snapshotId || existing.runConfigHash !== input.runConfigHash) {
        throw new PluginError("SNAPSHOT_CHANGED", `phase intent ${input.stepKey} belongs to another snapshot`, {
          details: { stepKey: input.stepKey },
        });
      }
      return existing;
    }
    this.#db
      .prepare(
        `INSERT INTO phase_intents (step_key, run_id, task_id, round_no, phase, snapshot_id, run_config_hash,
           start_checkpoint_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.stepKey,
        input.runId,
        input.taskId,
        input.roundNo,
        input.phase,
        input.snapshotId,
        input.runConfigHash,
        input.startCheckpointRef,
        new Date().toISOString(),
      );
    return this.getIntent(input.stepKey) as PhaseIntentRecord;
  }

  getIntent(stepKey: string): PhaseIntentRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM phase_intents WHERE step_key = ?")
      .get(stepKey) as IntentRow | undefined;
    if (row === undefined) return undefined;
    return {
      stepKey: row.step_key,
      runId: row.run_id,
      taskId: row.task_id,
      roundNo: row.round_no,
      phase: row.phase,
      snapshotId: row.snapshot_id,
      runConfigHash: row.run_config_hash,
      startCheckpointRef: row.start_checkpoint_ref,
      createdAt: row.created_at,
    };
  }

  completeReceipt(input: PhaseReceiptInput): PhaseReceiptRecord {
    const existing = this.getReceipt(input.stepKey);
    if (existing !== undefined) return existing;
    if (this.getIntent(input.stepKey) === undefined) {
      throw new PluginError("INVALID_ARGUMENT", `phase intent ${input.stepKey} must be recorded before its receipt`);
    }
    this.#db
      .prepare(
        `INSERT INTO phase_receipts (step_key, outcome, output_ref, end_checkpoint_ref, coverage_json,
           revision, accepted_action_refs_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.stepKey,
        input.outcome,
        input.outputRef,
        input.endCheckpointRef,
        JSON.stringify(input.coverage ?? null),
        input.revision,
        JSON.stringify([...input.acceptedActionRefs]),
        new Date().toISOString(),
      );
    return this.getReceipt(input.stepKey) as PhaseReceiptRecord;
  }

  getReceipt(stepKey: string): PhaseReceiptRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM phase_receipts WHERE step_key = ?")
      .get(stepKey) as ReceiptRow | undefined;
    if (row === undefined) return undefined;
    return {
      stepKey: row.step_key,
      outcome: row.outcome,
      outputRef: row.output_ref,
      endCheckpointRef: row.end_checkpoint_ref,
      coverage: JSON.parse(row.coverage_json) as unknown,
      revision: row.revision,
      acceptedActionRefs: JSON.parse(row.accepted_action_refs_json) as string[],
      createdAt: row.created_at,
    };
  }

  recordAction(input: DomainActionInput): DomainActionRecord {
    const byId = this.getAction(input.actionId);
    if (byId !== undefined) {
      if (byId.payloadHash !== input.payloadHash || byId.commandFingerprint !== input.commandFingerprint) {
        throw new PluginError("REVISION_CONFLICT", `action ${input.actionId} was replayed with a different payload`, {
          details: { actionId: input.actionId },
        });
      }
      return byId;
    }
    const byCommand = this.#db
      .prepare("SELECT * FROM domain_actions WHERE step_key = ? AND command_fingerprint = ?")
      .get(input.stepKey, input.commandFingerprint) as ActionRow | undefined;
    if (byCommand !== undefined) {
      if (byCommand.payload_hash !== input.payloadHash) {
        throw new PluginError("REVISION_CONFLICT", "command was replayed with a different payload", {
          details: { stepKey: input.stepKey, commandFingerprint: input.commandFingerprint },
        });
      }
      return this.#actionFromRow(byCommand);
    }
    this.#db
      .prepare(
        `INSERT INTO domain_actions (action_id, step_key, command_fingerprint, payload_hash, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.actionId,
        input.stepKey,
        input.commandFingerprint,
        input.payloadHash,
        JSON.stringify(input.result ?? null),
        new Date().toISOString(),
      );
    return this.getAction(input.actionId) as DomainActionRecord;
  }

  getAction(actionId: string): DomainActionRecord | undefined {
    const row = this.#db
      .prepare("SELECT * FROM domain_actions WHERE action_id = ?")
      .get(actionId) as ActionRow | undefined;
    return row === undefined ? undefined : this.#actionFromRow(row);
  }

  appendEvent(input: {
    readonly eventId: string;
    readonly runId: string;
    readonly aggregateId: string;
    readonly revision: number;
    readonly type: string;
    readonly payload: unknown;
    readonly occurredAt: string;
  }): boolean {
    return this.#transaction(() => this.#appendEventInTransaction(input));
  }

  listEvents(runId: string, after = -1): DomainEventRecord[] {
    const rows = this.#db
      .prepare("SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq")
      .all(runId, after) as unknown as EventRow[];
    return rows.map(row => ({
      seq: row.seq,
      eventId: row.event_id,
      runId: row.run_id,
      aggregateId: row.aggregate_id,
      revision: row.revision,
      type: row.type,
      payload: JSON.parse(row.payload_json) as unknown,
      occurredAt: row.occurred_at,
    }));
  }

  #appendEventInTransaction(input: {
    readonly eventId: string;
    readonly runId: string;
    readonly aggregateId: string;
    readonly revision: number;
    readonly type: string;
    readonly payload: unknown;
    readonly occurredAt: string;
  }): boolean {
    const result = this.#db
      .prepare(
        `INSERT OR IGNORE INTO events (event_id, run_id, aggregate_id, revision, type, payload_json, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.eventId,
        input.runId,
        input.aggregateId,
        input.revision,
        input.type,
        JSON.stringify(input.payload ?? null),
        input.occurredAt,
      );
    return result.changes > 0;
  }

  #actionFromRow(row: ActionRow): DomainActionRecord {
    return {
      actionId: row.action_id,
      stepKey: row.step_key,
      commandFingerprint: row.command_fingerprint,
      payloadHash: row.payload_hash,
      result: JSON.parse(row.result_json) as unknown,
      createdAt: row.created_at,
    };
  }
}

function fallbackComponentState(stopReason: string): string {
  if (stopReason === "converged") return "converged";
  if (stopReason === "max-rounds") return "max-rounds";
  return "queued";
}
