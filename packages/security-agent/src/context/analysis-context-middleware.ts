import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from "@langchain/core/messages";
import type { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import type { Runnable } from "@langchain/core/runnables";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatResult } from "@langchain/core/outputs";
import { createSummarizationMiddleware, StateBackend, type AnyBackendProtocol } from "deepagents";
import { PluginError } from "@arkreverse/plugin-sdk";
import { digest } from "../domain/identity.js";
import { assertValidSummary, type SummaryV1 } from "./summary-validator.js";
import { AnalysisMemory, ANALYSIS_MEMORY_MARKER, SUMMARY_REQUEST_MARKER } from "./analysis-memory.js";
import { promptText } from "../runtime/prompts.js";

const SUMMARY_PROMPT = promptText("summary");

/** Public SDK middleware replacement: injection happens before its token counting. */
export function createAnalysisContextMiddleware(memory: AnalysisMemory, backend: AnyBackendProtocol = new StateBackend()) {
  const profile = memory.options.profile;
  const safety = Math.max(4096, Math.ceil(profile.contextWindow * 0.08));
  const available = Math.max(1024, profile.contextWindow - (profile.maxOutputTokens ?? 0) - safety);
  const trigger = Math.max(0.1, Math.min(0.75, (available / profile.contextWindow) * 0.65));
  const keepTokens = Math.max(2_000, Math.min(16_000, Math.floor(available * 0.14)));
  const keepFraction = Math.max(0.05, Math.min(0.2, keepTokens / profile.contextWindow));
  const sdk = createSummarizationMiddleware({ backend,
    trigger: { type: "fraction", value: trigger }, keep: { type: "fraction", value: keepFraction }, summaryPrompt: SUMMARY_PROMPT });
  const wrap = sdk.wrapModelCall!;
  let cachedAnchorKey: string | undefined;
  let cachedAnchorText: string | undefined;
  const currentAnchorKey = () => `${memory.active.task.stepKey}:${memory.compactionCount()}`;
  const getAnchor = (forceRefresh = false) => {
    const key = currentAnchorKey();
    if (!forceRefresh && cachedAnchorKey === key && cachedAnchorText !== undefined) return cachedAnchorText;
    cachedAnchorText = `${ANALYSIS_MEMORY_MARKER}\n${JSON.stringify(memory.snapshot())}\n</arkreverse-analysis-memory>`;
    cachedAnchorKey = key;
    return cachedAnchorText;
  };
  return { ...sdk, wrapToolCall: (async (request, handler) => {
    const key = memory.activity.toolStart(request.toolCall.name, request.toolCall.args, request.toolCall.id);
    try { const result = await handler(request); memory.activity.toolEnd(key, result); return result; }
    catch (error) { memory.activity.toolError(key, error); throw error; }
  }) as NonNullable<typeof sdk.wrapToolCall>, wrapModelCall: (async (request, handler) => {
    const anchorBlock = getAnchor(false);
    const base = request.systemMessage?.content ?? request.systemPrompt ?? "";
    const systemMessage = new SystemMessage({ content: typeof base === "string"
      ? `${base}\n\n${anchorBlock}`
      : [...base, { type: "text", text: anchorBlock }] });
    if (!(request.model instanceof BaseChatModel)) throw new PluginError("INVALID_ARGUMENT", "Analysis context requires a concrete chat model");
    const model = new AnalysisContextModel(request.model, memory, request.model, [], { needsRefresh: false }, () => getAnchor(true));
    const result = await wrap({ ...request, systemMessage, model }, handler);
    if (typeof result === "object" && result !== null && "update" in result) {
      const update = result.update as { _summarizationEvent?: { filePath?: string | null } } | undefined;
      if (update?._summarizationEvent) {
        memory.recordCompaction(model.lastSummaryId, update._summarizationEvent.filePath ?? null);
        // Align cache key with the incremented compaction count so subsequent turns keep a stable prefix.
        cachedAnchorKey = currentAnchorKey();
      }
    }
    return result;
  }) as NonNullable<typeof sdk.wrapModelCall> };
}

/** The SDK uses this model for both summaries and the final, compacted request. */
class AnalysisContextModel extends BaseChatModel {
  lastSummaryId: string | undefined;
  constructor(readonly source: BaseChatModel, readonly memory: AnalysisMemory,
    readonly bound: Runnable<BaseLanguageModelInput, BaseMessage> = source,
    readonly tools: readonly Record<string, unknown>[] = [],
    readonly anchorState: { needsRefresh: boolean } = { needsRefresh: false },
    readonly refreshAnchor: () => string = () => `${ANALYSIS_MEMORY_MARKER}\n${JSON.stringify(memory.snapshot())}\n</arkreverse-analysis-memory>`) { super({}); }
  override getName(): string { return this.source.getName(); }
  override _llmType(): string { return "arkreverse-analysis-context"; }
  get profile() { return this.source.profile; }
  override bindTools(tools: Parameters<NonNullable<BaseChatModel["bindTools"]>>[0], kwargs?: Parameters<NonNullable<BaseChatModel["bindTools"]>>[1]): this {
    if (!this.source.bindTools) throw new PluginError("CAPABILITY_DENIED", "Model cannot bind analysis tools");
    return new AnalysisContextModel(this.source, this.memory, this.source.bindTools(tools, kwargs), tools as Record<string, unknown>[],
      this.anchorState, this.refreshAnchor) as this;
  }
  override async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"], runManager?: CallbackManagerForLLMRun): Promise<ChatResult> {
    const invokeOptions = { ...options, ...(runManager === undefined ? {} : { callbacks: runManager.handlers }) };
    const summary = messages.length === 1 && typeof messages[0]?.content === "string" && messages[0].content.startsWith(SUMMARY_REQUEST_MARKER);
    if (!summary) {
      let liveMessages = messages;
      if (this.anchorState.needsRefresh) {
        this.anchorState.needsRefresh = false;
        const anchor = this.refreshAnchor();
        const refresh = (text: string) => {
          const start = text.lastIndexOf(ANALYSIS_MEMORY_MARKER), end = text.indexOf("</arkreverse-analysis-memory>", start);
          return start < 0 || end < 0 ? text : text.slice(0, start) + anchor + text.slice(end + "</arkreverse-analysis-memory>".length);
        };
        liveMessages = messages.map(message => !SystemMessage.isInstance(message) ? message : new SystemMessage({
          content: typeof message.content === "string" ? refresh(message.content) : message.content.map(block =>
            typeof block === "object" && block !== null && "text" in block && typeof block.text === "string" ? { ...block, text: refresh(block.text) } : block) }));
      }
      const requestRef = this.memory.capture(liveMessages, this.tools, "analysis");
      this.memory.markDispatched(requestRef);
      const stream = this.memory.activity.model(requestRef, "analysis");
      let message: BaseMessage;
      let cancelled = false;
      const onAbort = () => { cancelled = true; stream.fail(options.signal?.reason, true); this.memory.recordFailure(requestRef, options.signal?.reason, true); };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        options.signal?.throwIfAborted();
        message = await this.bound.invoke(liveMessages, { ...invokeOptions, callbacks: [...(runManager?.handlers ?? []), stream.callback] });
        options.signal?.throwIfAborted();
      }
      catch (error) { if (!cancelled) { stream.fail(error, options.signal?.aborted === true); this.memory.recordFailure(requestRef, error, options.signal?.aborted === true); } throw error; }
      finally { options.signal?.removeEventListener("abort", onAbort); }
      this.memory.recordResponse(requestRef, message);
      stream.finish(message);
      return { generations: [{ message, text: typeof message.content === "string" ? message.content : JSON.stringify(message.content) }] };
    }
    const sourceRef = `history:${digest(JSON.stringify(messages.map(message => message.toDict())))}`;
    const expectations = this.memory.summaryExpectations(sourceRef, messages[0]!.text);
    const identities = JSON.stringify({ requiredRetainedIds: [...expectations.requiredRetainedIds],
      requiredSourceRefs: [...expectations.requiredSourceRefs ?? []], allowedSourceRefs: [...expectations.availableSourceRefs],
      allowedEvidenceIds: [...expectations.knownEvidenceIds], requiredWorkIds: [...expectations.requiredWorkIds ?? []],
      maxSummaryBytes: expectations.maxBytes });
    const prompt = `${messages[0]!.content}\n\nLedger-derived facts and counter-evidence (preserve scope and uncertainty):\n${JSON.stringify(this.memory.snapshot().summary)}\n\nSummary validation identities (authoritative):\n${identities}`;
    const errors: string[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      options.signal?.throwIfAborted();
      const request = [new HumanMessage(attempt === 0 ? prompt : `${prompt}\nPrevious summary failed validation: ${errors.at(-1)}. Correct the JSON. Do not invent evidence.`)];
      const requestRef = this.memory.capture(request, [], "summary");
      if (!this.memory.requestFits(requestRef)) {
        errors.push("摘要输入超出配置容量；保留完整外置历史，改用持久化事实重建并重新取证。");
        break;
      }
      // Provider errors propagate; do not conceal auth failures, cancellation or unknown costs.
      this.memory.markDispatched(requestRef);
      const stream = this.memory.activity.model(requestRef, "summary");
      let message: Awaited<ReturnType<BaseChatModel["invoke"]>>;
      let cancelled = false;
      const onAbort = () => { cancelled = true; stream.fail(options.signal?.reason, true); this.memory.recordFailure(requestRef, options.signal?.reason, true); };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        options.signal?.throwIfAborted();
        message = await this.source.invoke(request, { ...invokeOptions, callbacks: [...(runManager?.handlers ?? []), stream.callback] });
        options.signal?.throwIfAborted();
      }
      catch (error) { if (!cancelled) { stream.fail(error, options.signal?.aborted === true); this.memory.recordFailure(requestRef, error, options.signal?.aborted === true); } throw error; }
      finally { options.signal?.removeEventListener("abort", onAbort); }
      this.memory.recordResponse(requestRef, message);
      stream.finish(message);
      try {
        const stop = message.response_metadata?.finish_reason ?? message.response_metadata?.stop_reason;
        if (stop === "length" || stop === "max_tokens") throw new Error("Summary generation was truncated");
        const text = message.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
        const parsed = assertValidSummary(JSON.parse(text), expectations);
        this.lastSummaryId = this.memory.recordSummary(parsed, sourceRef, "validated", errors);
        this.anchorState.needsRefresh = true;
        return { generations: [{ message: new AIMessage(JSON.stringify(parsed)), text: JSON.stringify(parsed) }] };
      } catch (error) {
        const details = error instanceof PluginError && Array.isArray(error.details?.errors)
          ? `: ${(error.details.errors as string[]).join("; ")}`
          : "";
        errors.push((error instanceof Error ? error.message : String(error)) + details);
      }
    }
    // Preserve the ledger-derived facts. Explicitly retain the unresolved history
    // review rather than accepting a malformed/unsupported semantic summary.
    const snapshot = this.memory.snapshot();
    const fallback: SummaryV1 = { ...snapshot.summary, sourceRefs: [sourceRef, ...snapshot.summary.sourceRefs],
      unresolved: [...snapshot.summary.unresolved, { workId: `review:${sourceRef}`, reason: "语义摘要未通过校验；请回读已外置的原始历史，不能据此认定已覆盖或已排除风险。" }] };
    // The semantic summary target is not a new cap on durable facts. The final
    // reconstructed request is checked against the real context capacity below.
    const { maxBytes: _summaryTarget, ...fallbackExpectations } = expectations;
    assertValidSummary(fallback, fallbackExpectations);
    this.lastSummaryId = this.memory.recordSummary(fallback, sourceRef, "fallback", errors);
    this.anchorState.needsRefresh = true;
    const text = JSON.stringify(fallback);
    return { generations: [{ message: new AIMessage(text), text }] };
  }
}
