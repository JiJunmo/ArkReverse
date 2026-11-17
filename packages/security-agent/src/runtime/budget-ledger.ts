import { PluginError } from "@arkreverse/plugin-sdk";

export interface BudgetLimits {
  readonly maxTokens?: number;
  readonly maxCost?: number;
}

export interface BudgetReservationInput {
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly estimatedCost?: number;
}

export interface BudgetUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cost?: number;
  readonly unknown?: boolean;
}

export interface BudgetSettlement {
  readonly overrun: boolean;
  readonly actualTokens: number | null;
  readonly actualCost: number | null;
}

export interface BudgetSnapshot {
  readonly reservedTokens: number;
  readonly unknownTokens: number;
  readonly settledTokens: number;
  readonly usedTokens: number;
  readonly remainingTokens: number | null;
  readonly settledCost: number;
  readonly remainingCost: number | null;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly modelCalls?: number;
}

interface Reservation {
  readonly id: string;
  readonly tokens: number;
  readonly cost: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  state: "reserved" | "unknown" | "settled" | "released";
}

export class BudgetLedger {
  readonly #limits: BudgetLimits;
  readonly #reservations = new Map<string, Reservation>();
  #settledTokens = 0;
  #settledCost = 0;
  #nextId = 1;
  #carriedUnknown = 0;
  #inputTokens = 0;
  #outputTokens = 0;
  #modelCalls = 0;
  readonly #onChange: ((snapshot: BudgetSnapshot) => void) | undefined;

  constructor(limits: BudgetLimits, options: { initial?: BudgetSnapshot; onChange?: (snapshot: BudgetSnapshot) => void } = {}) {
    this.#limits = limits;
    this.#settledTokens = options.initial?.settledTokens ?? 0;
    this.#settledCost = options.initial?.settledCost ?? 0;
    this.#carriedUnknown = (options.initial?.unknownTokens ?? 0) + (options.initial?.reservedTokens ?? 0);
    this.#inputTokens = options.initial?.inputTokens ?? 0;
    this.#outputTokens = options.initial?.outputTokens ?? 0;
    this.#modelCalls = options.initial?.modelCalls ?? 0;
    this.#onChange = options.onChange;
  }

  reserve(input: BudgetReservationInput): string {
    const tokens = input.estimatedInputTokens + input.reservedOutputTokens;
    if (!Number.isFinite(tokens) || tokens < 0) {
      throw new PluginError("INVALID_ARGUMENT", "Budget reservation must be a non-negative number");
    }
    if (this.#limits.maxTokens !== undefined && this.usedTokens + tokens > this.#limits.maxTokens) {
      throw new PluginError("BUDGET_EXHAUSTED", "Token budget cannot cover this request", {
        details: { requested: tokens, used: this.usedTokens, limit: this.#limits.maxTokens },
      });
    }
    const cost = input.estimatedCost ?? 0;
    if (this.#limits.maxCost !== undefined && this.usedCost + cost > this.#limits.maxCost) {
      throw new PluginError("BUDGET_EXHAUSTED", "Cost budget cannot cover this request", {
        details: { requested: cost, used: this.usedCost, limit: this.#limits.maxCost },
      });
    }
    const id = `budget-${this.#nextId}`;
    this.#nextId += 1;
    this.#modelCalls++;
    this.#reservations.set(id, {
      id,
      tokens,
      cost,
      inputTokens: input.estimatedInputTokens,
      outputTokens: input.reservedOutputTokens,
      state: "reserved",
    });
    this.#onChange?.(this.snapshot());
    return id;
  }

  settle(id: string, usage: BudgetUsage): BudgetSettlement {
    const reservation = this.#require(id);
    if (reservation.state === "settled" || reservation.state === "released") {
      throw new PluginError("INVALID_ARGUMENT", `Reservation ${id} is already ${reservation.state}`);
    }
    if (usage.unknown === true) {
      reservation.state = "unknown";
      this.#onChange?.(this.snapshot());
      return { overrun: false, actualTokens: null, actualCost: null };
    }
    const inputTokens = usage.inputTokens ?? reservation.inputTokens;
    const outputTokens = usage.outputTokens ?? reservation.outputTokens;
    const actualTokens = inputTokens + outputTokens;
    const actualCost = usage.cost ?? 0;
    reservation.state = "settled";
    this.#settledTokens += actualTokens;
    this.#inputTokens += inputTokens;
    this.#outputTokens += outputTokens;
    this.#settledCost += actualCost;
    this.#onChange?.(this.snapshot());
    const overrun = (this.#limits.maxTokens !== undefined && this.usedTokens > this.#limits.maxTokens)
      || (this.#limits.maxCost !== undefined && this.usedCost > this.#limits.maxCost);
    return { overrun, actualTokens, actualCost };
  }

  release(id: string): void {
    const reservation = this.#require(id);
    if (reservation.state === "settled" || reservation.state === "released") {
      throw new PluginError("INVALID_ARGUMENT", `Reservation ${id} is already ${reservation.state}`);
    }
    reservation.state = "released";
    this.#onChange?.(this.snapshot());
  }

  get usedTokens(): number {
    let total = this.#settledTokens + this.#carriedUnknown;
    for (const reservation of this.#reservations.values()) {
      if (reservation.state === "reserved" || reservation.state === "unknown") total += reservation.tokens;
    }
    return total;
  }

  get usedCost(): number {
    let total = this.#settledCost;
    for (const reservation of this.#reservations.values()) {
      if (reservation.state === "reserved" || reservation.state === "unknown") total += reservation.cost;
    }
    return total;
  }

  snapshot(): BudgetSnapshot {
    let reservedTokens = 0;
    let unknownTokens = this.#carriedUnknown;
    let reservedCost = 0;
    for (const reservation of this.#reservations.values()) {
      if (reservation.state === "reserved") {
        reservedTokens += reservation.tokens;
        reservedCost += reservation.cost;
      } else if (reservation.state === "unknown") {
        unknownTokens += reservation.tokens;
        reservedCost += reservation.cost;
      }
    }
    return {
      reservedTokens,
      unknownTokens,
      settledTokens: this.#settledTokens,
      usedTokens: this.#settledTokens + reservedTokens + unknownTokens,
      remainingTokens: this.#limits.maxTokens === undefined ? null : this.#limits.maxTokens - this.usedTokens,
      settledCost: this.#settledCost,
      remainingCost: this.#limits.maxCost === undefined ? null : this.#limits.maxCost - this.usedCost,
      inputTokens: this.#inputTokens, outputTokens: this.#outputTokens, modelCalls: this.#modelCalls,
    };
  }

  #require(id: string): Reservation {
    const reservation = this.#reservations.get(id);
    if (reservation === undefined) {
      throw new PluginError("INVALID_ARGUMENT", `Unknown budget reservation ${id}`, { details: { id } });
    }
    return reservation;
  }
}
