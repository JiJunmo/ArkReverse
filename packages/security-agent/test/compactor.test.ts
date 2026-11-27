import assert from "node:assert/strict";
import test from "node:test";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { ContextCompactor, estimateMessageTokens, isContextOverflowError, type CompactionEvent } from "../src/context/compactor.js";

function makeExchange(index: number, payloadChars: number, toolName = "arkreverse_get_function"): BaseMessage[] {
  const id = `call_${index}`;
  return [
    new AIMessage({
      content: `Inspecting function ${index}`,
      tool_calls: [{ id, name: toolName, args: { functionEntityKey: `fn:${index}` } }],
    }),
    new ToolMessage({
      tool_call_id: id,
      name: toolName,
      content: JSON.stringify({
        evidence: [{ evidenceId: `ev:${index}`, hash: `sha256:${"a".repeat(64)}` }],
        data: { functionEntityKey: `fn:${index}`, source: "x".repeat(payloadChars) },
      }),
    }),
  ];
}

test("compactor stays 100% lossless below 85% watermark (zero hollow stubs, preserves KV-cache)", async () => {
  const events: CompactionEvent[] = [];
  const compactor = new ContextCompactor({
    contextWindow: 128_000,
    getDurableFacts: () => ({ contracts: [], verdicts: [], findings: [], visitedTargets: [] }),
    onCompacted: event => events.push(event),
  });
  const messages: BaseMessage[] = [
    new SystemMessage("SYSTEM"),
    new HumanMessage("BRIEF"),
    ...Array.from({ length: 12 }, (_, idx) => makeExchange(idx + 1, 6000)).flat(),
  ];
  const result = await compactor.compact(messages, { actualInputTokens: 45_000, recentMessagesSinceUsage: [] });
  assert.equal(result.compactedTier, 0);
  assert.equal(events.length, 0);
  assert.equal(result.messages.length, messages.length);
  for (const m of result.messages.filter((msg): msg is ToolMessage => msg instanceof ToolMessage)) {
    assert.doesNotMatch(String(m.content), /"compacted":true/);
  }
});

test("semantic compaction triggers at >= 85% real usage, archives evicted history, keeps recent 15% token budget, and embeds handoff + SQLite facts", async () => {
  const events: CompactionEvent[] = [];
  let archivedTranscript = "";
  let evictedCountPassedToSummary = 0;
  const compactor = new ContextCompactor({
    contextWindow: 32_000,
    triggerRatio: 0.85,
    keepRatio: 0.15,
    getDurableFacts: () => ({
      contracts: [{
        contractId: "contract:1",
        functionEntityKey: "fn:BridgePageUrlGuard.check",
        symbolName: "BridgePageUrlGuard.check",
        contractKind: "guard",
        trustVerdict: "conditional",
        taintSummary: "Checks host only when appId === 5845",
      }],
      verdicts: [],
      findings: [],
      visitedTargets: ["fn:CoreBridgeJsInvoker.ajax", "fn:BridgePageUrlGuard.check"],
    }),
    archiveEvicted: transcript => {
      archivedTranscript = transcript;
      return "ev:archive:abc123";
    },
    generateHandoffNote: async evicted => {
      evictedCountPassedToSummary = evicted.length;
      return "- Unrecorded lead: CoreBridgeJsInvoker.ajax has no origin guard (ev:1)";
    },
    onCompacted: event => events.push(event),
  });

  const messages: BaseMessage[] = [
    new SystemMessage("SYSTEM_PREFIX"),
    new HumanMessage("INITIAL_BRIEF"),
    ...makeExchange(1, 6_000, "arkreverse_get_source_file"),
    ...makeExchange(2, 6_000, "arkreverse_get_function"),
    ...makeExchange(3, 6_000, "arkreverse_get_function"),
    ...makeExchange(4, 6_000, "arkreverse_get_function"),
    ...makeExchange(5, 6_000, "arkreverse_get_function"), // newest exchange (~1900 tokens <= 4800 keep budget)
  ];

  // Trigger via real server inputTokens >= 85% of 32,000 (27,200)
  const result = await compactor.compact(messages, {
    actualInputTokens: 28_000,
    recentMessagesSinceUsage: [],
  });

  assert.equal(result.compactedTier, 3);
  assert.equal(result.messages[0]?.content, "SYSTEM_PREFIX");
  assert.equal(result.messages[1]?.content, "INITIAL_BRIEF");
  assert.ok(evictedCountPassedToSummary >= 4, "Older exchanges must be passed to semantic summarizer");
  assert.match(archivedTranscript, /ev:1/);
  const checkpointText = String(result.messages[2]?.content);
  assert.match(checkpointText, /ev:archive:abc123/);
  assert.match(checkpointText, /BridgePageUrlGuard\.check/);
  assert.match(checkpointText, /CoreBridgeJsInvoker\.ajax has no origin guard/);
  // Newest exchanges fitting in 15% budget (4800 tokens -> ~2 exchanges) remain intact verbatim
  const keptTools = result.messages.filter((m): m is ToolMessage => m instanceof ToolMessage);
  assert.ok(keptTools.length >= 1 && keptTools.length <= 3);
  assert.match(String(keptTools.at(-1)?.content), /ev:5/);
  assert.ok(result.estimatedTokens < estimateMessageTokens(messages));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.tier, 3);
});

test("forced emergency overflow compaction falls back cleanly to SQLite ground truth if summary LLM fails", async () => {
  const events: CompactionEvent[] = [];
  const compactor = new ContextCompactor({
    contextWindow: 8_192,
    getDurableFacts: () => ({
      contracts: [{
        contractId: "contract:1",
        functionEntityKey: "fn:UrlGuard.check",
        symbolName: "UrlGuard.check",
        contractKind: "guard",
        trustVerdict: "blocks-untrusted",
        taintSummary: "Enforces https://trusted.example allowlist",
      }],
      verdicts: [{
        verdictId: "verdict:1",
        targetKey: "fn:MainAbility.onNewWant",
        verdict: "guarded",
        conclusion: "Blocked by UrlGuard.check",
      }],
      findings: [],
      visitedTargets: ["fn:MainAbility.onNewWant", "fn:UrlGuard.check"],
    }),
    generateHandoffNote: async () => { throw new Error("Simulated transient summary failure"); },
    onCompacted: event => events.push(event),
  });

  const messages: BaseMessage[] = [
    new SystemMessage("SYSTEM"),
    new HumanMessage("BRIEF"),
    ...makeExchange(1, 12_000),
    ...makeExchange(2, 12_000),
    ...makeExchange(3, 12_000),
    ...makeExchange(4, 12_000),
  ];

  const result = await compactor.compact(messages, { force: true, keepRecentExchanges: 1 });
  assert.equal(result.compactedTier, 3);
  assert.equal(result.messages[0]?.content, "SYSTEM");
  assert.equal(result.messages[1]?.content, "BRIEF");
  const checkpointMsg = String(result.messages[2]?.content);
  assert.match(checkpointMsg, /AUTHORITATIVE SQLITE STATE/);
  assert.match(checkpointMsg, /UrlGuard\.check/);
  assert.match(checkpointMsg, /blocks-untrusted/);
  assert.match(checkpointMsg, /MainAbility\.onNewWant/);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.tier, 3);
});

test("isContextOverflowError matches common provider context-limit errors", () => {
  assert.equal(isContextOverflowError(new Error("This model's maximum context length is 128000 tokens")), true);
  assert.equal(isContextOverflowError(new Error("BadRequestError: context_length_exceeded")), true);
  assert.equal(isContextOverflowError(new Error("prompt is too long: 210000 tokens > 200000 maximum")), true);
  assert.equal(isContextOverflowError(new Error("Connection reset by peer")), false);
});
