import { BudgetLedger, type BudgetSnapshot } from "./budget-ledger.js";
import type { StateDatabase } from "../storage/state-database.js";

export interface AgentUsage {
  readonly agentId: string;
  readonly role: "component" | "verifier";
  readonly componentTaskId: string;
  readonly usage: BudgetSnapshot;
}
export interface RunUsage {
  readonly total: BudgetSnapshot;
  readonly agents: readonly AgentUsage[];
}

/** Independent, unlimited accounting per Agent. The run total is only a sum for display. */
export class UsageAccounting {
  readonly #records: Map<string, AgentUsage>;
  readonly #ledgers = new Map<string, BudgetLedger>();
  constructor(readonly database: StateDatabase, readonly runId: string) {
    this.#records = new Map((database.getDocument<RunUsage>(`${runId}:usage`)?.agents ?? []).map(record => [record.agentId, record]));
  }
  forAgent(agentId: string, role: AgentUsage["role"], componentTaskId: string): BudgetLedger {
    const existing = this.#ledgers.get(agentId);
    if (existing) return existing;
    const saved = this.#records.get(agentId);
    const persist = (usage: BudgetSnapshot) => {
      this.#records.set(agentId, { agentId, role, componentTaskId, usage });
      this.database.setDocument(`${this.runId}:usage`, this.snapshot());
    };
    const ledger = new BudgetLedger({}, { ...(saved ? { initial: saved.usage } : {}), onChange: persist });
    this.#ledgers.set(agentId, ledger);
    persist(ledger.snapshot());
    return ledger;
  }
  snapshot(): RunUsage {
    const agents = [...this.#records.values()];
    const sum = (key: keyof BudgetSnapshot) => agents.reduce((sum, agent) => sum + (agent.usage[key] ?? 0), 0);
    return { agents, total: { reservedTokens: sum("reservedTokens"), unknownTokens: sum("unknownTokens"),
      settledTokens: sum("settledTokens"), usedTokens: sum("usedTokens"), settledCost: sum("settledCost"),
      inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), modelCalls: sum("modelCalls"),
      remainingTokens: null, remainingCost: null } };
  }
}
