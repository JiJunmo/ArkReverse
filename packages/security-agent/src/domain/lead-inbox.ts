import { digestOf } from "./identity.js";

export type LeadReadWrite = "read" | "write" | "read-write";

export interface LeadInput {
  readonly sourceTaskId: string;
  readonly targetTaskId: string;
  readonly resourceKey: string;
  readonly readWrite: LeadReadWrite;
  readonly conditions: readonly string[];
  readonly evidenceIds: readonly string[];
}

export interface Lead extends LeadInput {
  readonly eventId: string;
}

export interface EnqueueResult {
  readonly eventId: string;
  readonly queued: boolean;
}

export function leadEventId(input: LeadInput): string {
  return `lead:${digestOf({
    kind: "cross-component-lead:v1",
    sourceTaskId: input.sourceTaskId,
    targetTaskId: input.targetTaskId,
    resourceKey: input.resourceKey,
    readWrite: input.readWrite,
    conditions: [...input.conditions].sort(),
    evidenceIds: [...input.evidenceIds].sort(),
  })}`;
}

export class LeadInbox {
  readonly #pending = new Map<string, Lead>();
  readonly #delivered = new Set<string>();

  enqueue(input: LeadInput): EnqueueResult {
    const eventId = leadEventId(input);
    if (this.#delivered.has(eventId) || this.#pending.has(eventId)) {
      return { eventId, queued: false };
    }
    this.#pending.set(eventId, {
      eventId,
      ...input,
      conditions: [...input.conditions],
      evidenceIds: [...input.evidenceIds],
    });
    return { eventId, queued: true };
  }

  pending(targetTaskId: string): readonly Lead[] {
    return [...this.#pending.values()]
      .filter(lead => lead.targetTaskId === targetTaskId)
      .sort((left, right) => left.eventId.localeCompare(right.eventId));
  }

  consume(targetTaskId: string): readonly Lead[] {
    const leads = this.pending(targetTaskId);
    for (const lead of leads) {
      this.#pending.delete(lead.eventId);
      this.#delivered.add(lead.eventId);
    }
    return leads;
  }

  get size(): number {
    return this.#pending.size;
  }
}
