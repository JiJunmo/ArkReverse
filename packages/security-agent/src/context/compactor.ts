import { randomUUID } from "node:crypto";
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { utf8ByteLength } from "@arkreverse/plugin-sdk";

export interface DurableCompactionFacts {
  readonly contracts: readonly {
    readonly contractId: string;
    readonly functionEntityKey: string;
    readonly symbolName: string;
    readonly contractKind: string;
    readonly trustVerdict: string;
    readonly taintSummary: string;
  }[];
  readonly verdicts: readonly {
    readonly verdictId: string;
    readonly targetKey: string;
    readonly verdict: string;
    readonly conclusion: string;
  }[];
  readonly findings: readonly {
    readonly findingId: string;
    readonly title: string;
    readonly rootCauseLocation: string;
  }[];
  readonly visitedTargets: readonly string[];
}

export interface CompactionEvent {
  readonly compactionId: string;
  readonly tier: 2 | 3;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly summaryText: string;
}

export interface CompactorOptions {
  readonly contextWindow: number;
  /** Fraction of contextWindow that triggers semantic compaction (DeepAgents default: 0.85). */
  readonly triggerRatio?: number;
  /** Fraction of contextWindow kept verbatim as recent exchanges (DeepAgents-inspired default: 0.15). */
  readonly keepRatio?: number;
  readonly getDurableFacts: () => DurableCompactionFacts;
  /** Receives ONLY the evicted older messages + authoritative SQLite facts to produce a semantic handoff note. */
  readonly generateHandoffNote?: (evictedMessages: readonly BaseMessage[], factsMarkdown: string) => Promise<string | null>;
  /** Archives evicted history into durable storage (SQLite evidence) and returns its retrievable evidenceId. */
  readonly archiveEvicted?: (transcriptMarkdown: string) => string | null;
  readonly onCompacted?: (event: CompactionEvent) => void;
}

export interface CompactOverride {
  readonly force?: boolean;
  /** Alias kept for callers forcing emergency compaction on provider ContextOverflowError. */
  readonly forceTier3?: boolean;
  /** Explicit exchange cap used on emergency overflow recovery. */
  readonly keepRecentExchanges?: number;
  /** Last real server-reported input token count (OpenCode-style accurate watermark). */
  readonly actualInputTokens?: number | null;
  /** Messages appended after the turn whose actualInputTokens was measured. */
  readonly recentMessagesSinceUsage?: readonly BaseMessage[];
}

export interface CompactionResult {
  readonly messages: BaseMessage[];
  readonly estimatedTokens: number;
  readonly compactedTier: 0 | 2 | 3;
}

/**
 * Conservative token estimate for mixed Chinese/English source & JSON.
 * Uses UTF-8 bytes / 3.2 so CJK characters (~3 bytes each ≈ 1 token) are never underestimated.
 */
export function estimateMessageTokens(messages: readonly BaseMessage[]): number {
  let bytes = 0;
  for (const msg of messages) {
    bytes += 24; // role + framing overhead
    const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
    bytes += utf8ByteLength(content);
    const ai = msg as AIMessage;
    if (Array.isArray(ai.tool_calls) && ai.tool_calls.length > 0) {
      bytes += utf8ByteLength(JSON.stringify(ai.tool_calls));
    }
  }
  return Math.ceil(bytes / 3.2);
}

export function isContextOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return /(context[_ ]length[_ ]exceeded|maximum context length|prompt is too long|too many tokens|exceeds? (?:the )?(?:max(?:imum)? )?(?:context|input) (?:length|window|tokens)|input is too long)/i.test(text);
}

/**
 * DeepAgents-style Lossless-Until-Watermark Context Compactor:
 * - Below 85% of contextWindow: ZERO mutation (100% lossless memory + 100% KV-cache prefix hit rate;
 *   never replaces read source files with hollow stubs that cause reasoning-model amnesia).
 * - Uses real provider inputTokens when available (plus estimated delta for subsequent messages).
 * - At >= 85% (or emergency ContextOverflowError): archives full evicted history into SQLite evidence,
 *   keeps the newest ~15% token budget of exchanges verbatim, and replaces evicted turns with
 *   authoritative SQLite state + semantic handoff summary + retrievable archive pointer.
 */
export class ContextCompactor {
  readonly #options: CompactorOptions;
  readonly #triggerBudget: number;
  readonly #keepTokenBudget: number;

  constructor(options: CompactorOptions) {
    this.#options = options;
    const window = Math.max(8_192, options.contextWindow);
    this.#triggerBudget = Math.floor(window * (options.triggerRatio ?? 0.85));
    this.#keepTokenBudget = Math.max(1_024, Math.floor(window * (options.keepRatio ?? 0.15)));
  }

  async compact(
    messages: readonly BaseMessage[],
    override?: CompactOverride,
  ): Promise<CompactionResult> {
    const force = Boolean(override?.force || override?.forceTier3);
    const estimatedFull = estimateMessageTokens(messages);
    const effectiveTokens = typeof override?.actualInputTokens === "number" && override.actualInputTokens > 0
      ? override.actualInputTokens + estimateMessageTokens(override.recentMessagesSinceUsage ?? [])
      : estimatedFull;

    if (!force && effectiveTokens <= this.#triggerBudget) {
      return { messages: [...messages], estimatedTokens: effectiveTokens, compactedTier: 0 };
    }

    return this.semanticCompact(messages, effectiveTokens, override?.keepRecentExchanges, force);
  }

  async semanticCompact(
    messages: readonly BaseMessage[],
    beforeTokens: number,
    explicitKeepExchanges?: number,
    force = false,
  ): Promise<CompactionResult> {
    if (messages.length <= 2) {
      return { messages: [...messages], estimatedTokens: beforeTokens, compactedTier: 0 };
    }

    const prefix = messages.slice(0, 2);
    const exchanges = groupExchanges(messages.slice(2));
    if (exchanges.length === 0 || (!force && exchanges.length <= 1)) {
      return { messages: [...messages], estimatedTokens: beforeTokens, compactedTier: 0 };
    }

    const { evicted, kept } = force && exchanges.length === 1
      ? { evicted: exchanges, kept: [] as BaseMessage[][] }
      : splitExchangesByBudget(exchanges, this.#keepTokenBudget, explicitKeepExchanges);
    if (evicted.length === 0) {
      return { messages: [...messages], estimatedTokens: beforeTokens, compactedTier: 0 };
    }

    const evictedMessages = evicted.flat();
    const keptMessages = kept.flat();
    const facts = this.#options.getDurableFacts();
    const factsMarkdown = renderDurableFactsMarkdown(facts);

    let archiveEvidenceId: string | null = null;
    if (this.#options.archiveEvicted) {
      try {
        archiveEvidenceId = this.#options.archiveEvicted(formatEvictedTranscript(evictedMessages));
      } catch {
        archiveEvidenceId = null;
      }
    }

    let handoffNote: string | null = null;
    if (this.#options.generateHandoffNote) {
      try {
        handoffNote = await this.#options.generateHandoffNote(evictedMessages, factsMarkdown);
      } catch {
        handoffNote = null;
      }
    }

    const summaryText = [
      "[ARKREVERSE CONTEXT CHECKPOINT — SEMANTIC HANDOFF & AUTHORITATIVE SQLITE STATE]",
      "Older conversation turns were compacted because context usage approached the model limit. Every persisted item below is authoritative in SQLite; do NOT re-read already contracted functions or repeat finished checks. Any `evidenceId` returned earlier in this run can be cited directly as `{ \"evidenceId\": \"ev:...\" }` (SQLite automatically verifies and fills its hash).",
      ...(archiveEvidenceId
        ? [`Full evicted conversation transcript is archived at \`${archiveEvidenceId}\` — call \`security_read_evidence({ evidenceId: "${archiveEvidenceId}" })\` if you need verbatim older details.`]
        : []),
      "",
      factsMarkdown,
      ...(handoffNote && handoffNote.trim()
        ? ["", "### Semantic Handoff & Unrecorded Active Leads (verify against evidence before recording findings)", handoffNote.trim().slice(0, 6_000)]
        : []),
    ].join("\n");

    const nextMessages: BaseMessage[] = [
      ...prefix,
      new HumanMessage(summaryText),
      ...keptMessages,
    ];
    const afterTokens = estimateMessageTokens(nextMessages);
    this.#options.onCompacted?.({
      compactionId: `compact:${randomUUID().slice(0, 12)}`,
      tier: 3,
      beforeTokens,
      afterTokens,
      summaryText,
    });
    return { messages: nextMessages, estimatedTokens: afterTokens, compactedTier: 3 };
  }
}

/**
 * Splits atomic exchanges into [evicted, kept] so kept fits within keepTokenBudget
 * (always retaining at least 1 exchange, and respecting explicitKeepExchanges on emergency overflow).
 */
function splitExchangesByBudget(
  exchanges: readonly BaseMessage[][],
  keepTokenBudget: number,
  explicitKeepExchanges?: number,
): { readonly evicted: BaseMessage[][]; readonly kept: BaseMessage[][] } {
  if (typeof explicitKeepExchanges === "number" && explicitKeepExchanges >= 1) {
    const keepCount = Math.min(exchanges.length - 1, Math.max(1, Math.floor(explicitKeepExchanges)));
    const splitAt = Math.max(1, exchanges.length - keepCount);
    return { evicted: exchanges.slice(0, splitAt), kept: exchanges.slice(splitAt) };
  }

  let keptTokens = 0;
  let splitAt = exchanges.length;
  for (let i = exchanges.length - 1; i >= 1; i--) {
    const cost = estimateMessageTokens(exchanges[i]!);
    if (splitAt < exchanges.length && keptTokens + cost > keepTokenBudget) break;
    keptTokens += cost;
    splitAt = i;
  }
  return { evicted: exchanges.slice(0, splitAt), kept: exchanges.slice(splitAt) };
}

/**
 * Groups messages after the [system, brief] prefix into atomic exchanges so we never
 * split an AIMessage with tool_calls from its corresponding ToolMessage responses.
 */
function groupExchanges(tail: readonly BaseMessage[]): BaseMessage[][] {
  const exchanges: BaseMessage[][] = [];
  let i = 0;
  while (i < tail.length) {
    const current = tail[i]!;
    if (current instanceof AIMessage) {
      const group: BaseMessage[] = [current];
      i += 1;
      while (i < tail.length && tail[i] instanceof ToolMessage) {
        group.push(tail[i]!);
        i += 1;
      }
      exchanges.push(group);
    } else {
      exchanges.push([current]);
      i += 1;
    }
  }
  return exchanges;
}

function formatEvictedTranscript(messages: readonly BaseMessage[]): string {
  return messages.map((msg, idx) => {
    const role = msg._getType();
    const name = msg instanceof ToolMessage && msg.name ? `(${msg.name})` : "";
    const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
    const ai = msg as AIMessage;
    const calls = Array.isArray(ai.tool_calls) && ai.tool_calls.length > 0
      ? `\nToolCalls: ${JSON.stringify(ai.tool_calls)}`
      : "";
    return `## [${idx + 1}] ${role}${name}\n${content}${calls}`;
  }).join("\n\n");
}

export function renderDurableFactsMarkdown(facts: DurableCompactionFacts): string {
  const lines: string[] = [];
  lines.push(`### Reusable Security Contracts (${facts.contracts.length})`);
  if (facts.contracts.length === 0) lines.push("- None yet.");
  else {
    for (const c of facts.contracts.slice(0, 20)) {
      lines.push(`- [${c.contractId}] \`${c.symbolName}\` (${c.functionEntityKey}) — ${c.contractKind} / **${c.trustVerdict}**: ${c.taintSummary}`);
    }
  }
  lines.push("", `### Recorded Path Verdicts (${facts.verdicts.length})`);
  if (facts.verdicts.length === 0) lines.push("- None yet.");
  else {
    for (const v of facts.verdicts.slice(-20)) {
      lines.push(`- [${v.verdict}] \`${v.targetKey}\`: ${v.conclusion}`);
    }
  }
  lines.push("", `### Recorded Exploitable Findings (${facts.findings.length})`);
  if (facts.findings.length === 0) lines.push("- None yet.");
  else {
    for (const f of facts.findings) {
      lines.push(`- [${f.findingId}] **${f.title}** @ \`${f.rootCauseLocation}\``);
    }
  }
  if (facts.visitedTargets.length > 0) {
    lines.push("", `### Already Read Targets (${facts.visitedTargets.length})`, facts.visitedTargets.slice(-32).join(", "));
  }
  return lines.join("\n");
}
