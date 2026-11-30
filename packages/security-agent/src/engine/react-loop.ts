import { randomUUID } from "node:crypto";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { ContextCompactor, estimateMessageTokens, isContextOverflowError, type DurableCompactionFacts } from "../context/compactor.js";
import { digest } from "../domain/identity.js";
import { ActivityJournal, visibleModelText } from "../runtime/agent-activity.js";
import { modelTransportError, ProviderConnectionLost } from "../runtime/phase-pause.js";
import { promptText } from "../runtime/prompts.js";
import type { AuditDatabase } from "../storage/database.js";

export interface ReactLoopOptions {
  readonly model: BaseChatModel;
  readonly tools: readonly StructuredToolInterface[];
  readonly systemPrompt: string;
  readonly initialPrompt: string;
  readonly contextWindow: number;
  readonly maxTurns: number;
  readonly initialTurnsUsed?: number;
  readonly maxStalledTurns?: number;
  readonly database: AuditDatabase;
  readonly runId: string;
  readonly taskId: string;
  readonly componentTaskId: string;
  readonly role: "component" | "verifier";
  readonly phase: "audit" | "verify";
  readonly signal: AbortSignal;
  readonly getDurableFacts: () => DurableCompactionFacts;
  readonly getProgressSignature?: () => string;
  readonly isFinished: () => boolean;
  readonly onTurnComplete?: (turn: number) => void;
  readonly onCheckpoint?: (checkpoint: { readonly turnsUsed: number; readonly handoffSummary: string | null }) => void;
  readonly formatError?: (error: unknown) => string;
}

export interface ReactLoopResult {
  readonly turnsUsed: number;
  readonly finishedByTool: boolean;
  readonly finishedInWrapUp: boolean;
  readonly stoppedByStall: boolean;
  readonly finalText: string;
}

export async function runReactLoop(options: ReactLoopOptions): Promise<ReactLoopResult> {
  const { model, tools, database: db, runId, taskId, componentTaskId, role, phase, signal } = options;
  const journal = new ActivityJournal({
    database: db,
    runId,
    taskId,
    componentTaskId,
    role,
    phase,
    ...(options.formatError ? { formatError: options.formatError } : {}),
  });

  const toolMap = new Map<string, StructuredToolInterface>(tools.map(t => [t.name, t]));
  const boundModel = model.bindTools ? model.bindTools([...tools]) : model;

  const compactor = new ContextCompactor({
    contextWindow: options.contextWindow,
    getDurableFacts: options.getDurableFacts,
    archiveEvicted: transcriptMarkdown => {
      const hash = digest(transcriptMarkdown);
      const evidenceId = `ev:archive:${hash.slice(7, 23)}`;
      db.recordEvidence({
        evidenceId,
        runId,
        taskId,
        tool: "context_archive",
        args: { taskId, archivedAt: new Date().toISOString() },
        hash,
        content: transcriptMarkdown,
        coverage: { complete: true, truncated: false, nextCursor: null, gaps: [] },
      });
      return evidenceId;
    },
    generateHandoffNote: async (evictedMsgs, factsMarkdown) => {
      const requestId = `request:${randomUUID().slice(0, 16)}`;
      const handoffMessages: BaseMessage[] = [
        new SystemMessage(promptText("summary")),
        new HumanMessage(
          `Authoritative persisted state:\n${factsMarkdown}\n\nEvicted conversation history to summarize (preserve ALL unrecorded suspicious actions, sinks, sibling plugins, file paths, and evidenceIds):\n${evictedExcerpt(evictedMsgs, 24_000)}`,
        ),
      ];
      const estimated = estimateMessageTokens(handoffMessages);
      const started = Date.now();
      db.recordRequestStart({
        requestId,
        runId,
        taskId,
        componentTaskId,
        role,
        callKind: "summary",
        estimatedTokens: estimated,
        requestText: serializeMessages(handoffMessages),
      });
      journal.emit(requestId, "model-start", "正在整理分析记忆", { requestRef: requestId, callKind: "summary" });
      try {
        const response = await model.invoke(handoffMessages, { signal });
        const text = visibleModelText(response).assistant.trim();
        const usage = extractUsage(response);
        db.recordRequestFinish({
          requestId,
          state: "complete",
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens,
          elapsedMs: Date.now() - started,
          responseText: text,
        });
        journal.emit(requestId, "model-end", "记忆整理完成", { requestRef: requestId, callKind: "summary", usage });
        return text || null;
      } catch (error) {
        db.recordRequestFinish({
          requestId,
          state: signal.aborted ? "cancelled" : "failed",
          elapsedMs: Date.now() - started,
          error: journal.formatError(error),
        });
        journal.emit(requestId, signal.aborted ? "model-cancelled" : "model-error", journal.formatError(error), { requestRef: requestId, callKind: "summary" });
        if (signal.aborted) throw error;
        return null;
      }
    },
    onCompacted: event => {
      if (event.summaryText.trim()) lastHandoffSummary = event.summaryText.trim();
      db.recordCompaction({
        compactionId: event.compactionId,
        runId,
        taskId,
        tier: event.tier,
        beforeTokens: event.beforeTokens,
        afterTokens: event.afterTokens,
        summaryText: event.summaryText,
      });
      options.onCheckpoint?.({ turnsUsed, handoffSummary: lastHandoffSummary });
    },
  });

  let messages: BaseMessage[] = [
    new SystemMessage(options.systemPrompt),
    new HumanMessage(options.initialPrompt),
  ];

  const startTurn = Math.max(0, Math.min(options.initialTurnsUsed ?? 0, Math.max(0, options.maxTurns - 12)));
  let turnsUsed = startTurn;
  let finalText = "";
  let finishedInWrapUp = false;
  let lastHandoffSummary: string | null = null;
  let stalledTurns = 0;
  let stoppedByStall = false;
  let stallNudgeSent = false;
  let midPacingNudgeSent = false;
  let latePacingNudgeSent = false;
  let lastActualInputTokens: number | null = null;
  let lastUsageMsgCount = 0;
  const maxStalledTurns = options.maxStalledTurns ?? 6;
  const effectiveTurns = Math.max(1, options.maxTurns - startTurn);
  const midPacingTurn = effectiveTurns >= 12 ? startTurn + Math.floor(effectiveTurns * 0.65) : -1;
  const latePacingTurn = effectiveTurns >= 12 ? startTurn + Math.floor(effectiveTurns * 0.85) : -1;
  let lastProgressSignature = options.getProgressSignature?.() ?? "";

  for (let turn = startTurn; turn < options.maxTurns; turn++) {
    signal.throwIfAborted();

    const finishToolName = role === "verifier" ? "security_record_verification" : "security_finish_component";
    const remainingTurns = options.maxTurns - turn;

    // Gentle pacing reminders so tasks converge cleanly instead of drifting to safety ceiling
    if (!latePacingNudgeSent && latePacingTurn > 0 && turn >= latePacingTurn) {
      latePacingNudgeSent = true;
      const followupHint = toolMap.has("security_propose_followup")
        ? "enqueue any pending `security_propose_followup` tasks (one per distinct JSBridge module or IPC/service downstream module), "
        : "";
      messages.push(new HumanMessage(
        `Budget checkpoint: only ${remainingTurns} turns remain before wrap-up. `
        + `Stop exploring tangential helpers/anchors, finish checking your highest-priority unresolved sink or guard in 1–2 batched turns, `
        + `persist all remaining verdicts/contracts/findings, ${followupHint}and call ${finishToolName} cleanly.`,
      ));
    } else if (!midPacingNudgeSent && midPacingTurn > 0 && turn >= midPacingTurn) {
      midPacingNudgeSent = true;
      const followupHint = toolMap.has("security_propose_followup")
        ? "enqueue `security_propose_followup` for any reachable downstream WebView JSBridge modules or IPC/service sub-modules (one per distinct module), "
        : "";
      messages.push(new HumanMessage(
        `Progress checkpoint: ${remainingTurns} turns remaining. `
        + `Batch 3–5 read calls per turn, persist verdicts for already-verified paths now, ${followupHint}and call ${finishToolName} as soon as this task's assigned entry/chain is resolved—do not wander into unrelated anchors.`,
      ));
    }

    // Gentle nudge only when genuinely stalling (zero new reads/conclusions for 3 consecutive turns)
    if (!stallNudgeSent && stalledTurns >= 3) {
      stallNudgeSent = true;
      messages.push(new HumanMessage(
        `No new functions, contracts, verdicts, or findings were recorded in the last ${stalledTurns} turns. `
        + `Either batch 3–5 concrete new targets to inspect now, or persist your remaining verdicts and call ${finishToolName} to conclude.`,
      ));
    }

    // Lossless until 85% real usage watermark; full semantic compaction with archive when approaching context ceiling
    const compacted = await compactor.compact(messages, {
      actualInputTokens: lastActualInputTokens,
      recentMessagesSinceUsage: lastActualInputTokens ? messages.slice(lastUsageMsgCount) : [],
    });
    if (compacted.compactedTier > 0) {
      messages = compacted.messages;
      lastActualInputTokens = null;
      lastUsageMsgCount = 0;
    }

    let aiMessage: AIMessage;
    try {
      const turnOut = await invokeStreamingTurn({
        boundModel,
        messages,
        estimatedTokens: compacted.estimatedTokens,
        db,
        journal,
        runId,
        taskId,
        componentTaskId,
        role,
        signal,
      });
      aiMessage = turnOut.message;
      if (typeof turnOut.inputTokens === "number" && turnOut.inputTokens > 0) {
        lastActualInputTokens = turnOut.inputTokens;
        lastUsageMsgCount = messages.length;
      }
    } catch (error) {
      if (isContextOverflowError(error) && !signal.aborted) {
        const emergency = await compactor.compact(messages, { force: true, keepRecentExchanges: 2 });
        messages = emergency.messages;
        lastActualInputTokens = null;
        lastUsageMsgCount = 0;
        const retryOut = await invokeStreamingTurn({
          boundModel,
          messages,
          estimatedTokens: emergency.estimatedTokens,
          db,
          journal,
          runId,
          taskId,
          componentTaskId,
          role,
          signal,
        });
        aiMessage = retryOut.message;
        if (typeof retryOut.inputTokens === "number" && retryOut.inputTokens > 0) {
          lastActualInputTokens = retryOut.inputTokens;
          lastUsageMsgCount = messages.length;
        }
      } else {
        options.onCheckpoint?.({
          turnsUsed,
          handoffSummary: lastHandoffSummary ?? buildResumeHandoffExcerpt(messages),
        });
        throw error;
      }
    }

    turnsUsed += 1;
    options.onTurnComplete?.(turnsUsed);
    if (turnsUsed % 5 === 0) {
      options.onCheckpoint?.({
        turnsUsed,
        handoffSummary: lastHandoffSummary ?? buildResumeHandoffExcerpt(messages),
      });
    }
    messages.push(aiMessage);

    const visible = visibleModelText(aiMessage);
    const toolCalls = Array.isArray(aiMessage.tool_calls) ? aiMessage.tool_calls : [];
    if (toolCalls.length === 0) {
      if (visible.assistant.trim()) finalText = visible.assistant.trim();
      break;
    }

    // Execute all requested tool calls in parallel and append ToolMessages in exact call order
    const results = await Promise.all(toolCalls.map(async call => {
      const callId = call.id ?? randomUUID();
      const toolKey = journal.toolStart(call.name, call.args, callId);
      const targetTool = toolMap.get(call.name);
      if (!targetTool) {
        const errPayload = JSON.stringify({ ok: false, error: `Unknown tool: ${call.name}` });
        journal.toolError(toolKey, `Unknown tool: ${call.name}`);
        return new ToolMessage({ tool_call_id: callId, name: call.name, content: errPayload });
      }
      try {
        const raw = await targetTool.invoke(call.args ?? {});
        const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
        journal.toolEnd(toolKey, text);
        return new ToolMessage({ tool_call_id: callId, name: call.name, content: text });
      } catch (error) {
        if (signal.aborted) throw error;
        const msg = journal.formatError(error);
        journal.toolError(toolKey, msg);
        return new ToolMessage({
          tool_call_id: callId,
          name: call.name,
          content: JSON.stringify({ ok: false, error: msg }),
        });
      }
    }));

    messages.push(...results);

    if (options.isFinished()) break;

    if (options.getProgressSignature) {
      const nextSignature = options.getProgressSignature();
      if (nextSignature !== lastProgressSignature) {
        lastProgressSignature = nextSignature;
        stalledTurns = 0;
        stallNudgeSent = false;
      } else {
        stalledTurns += 1;
        if (stalledTurns >= maxStalledTurns) {
          stoppedByStall = true;
          break;
        }
      }
    }
  }

  // Guaranteed wrap-up (up to 3 turns) when stopped by stall detector or safety ceiling before explicit finish:
  // Turn 0 allows persisting any remaining verdicts/contracts + finish; Turn 1+ strictly permits ONLY the finish tool so summary is guaranteed.
  if (!options.isFinished() && !signal.aborted && (stoppedByStall || turnsUsed >= options.maxTurns)) {
    const finishToolName = role === "verifier" ? "security_record_verification" : "security_finish_component";
    const allWrapTools = tools.filter(t =>
      t.name === "security_finish_component"
      || t.name === "security_record_finding"
      || t.name === "security_record_verdict"
      || t.name === "security_record_contract"
      || t.name === "security_propose_followup"
      || t.name === "security_record_verification",
    );
    const onlyFinishTools = tools.filter(t => t.name === finishToolName);
    if (allWrapTools.length > 0) {
      const stopReasonText = stoppedByStall
        ? `Audit paused progression after ${stalledTurns} turns without new reads or records.`
        : `Safety ceiling reached (${options.maxTurns} turns).`;
      const wrapFollowupHint = allWrapTools.some(t => t.name === "security_propose_followup")
        ? " and enqueue any pending `security_propose_followup` tasks (one per distinct JSBridge module or IPC/service downstream module),"
        : "";
      for (let wrapTurn = 0; wrapTurn < 3 && !options.isFinished() && !signal.aborted; wrapTurn++) {
        const activeWrapTools = wrapTurn === 0 ? allWrapTools : (onlyFinishTools.length ? onlyFinishTools : allWrapTools);
        const activeWrapToolMap = new Map<string, StructuredToolInterface>(activeWrapTools.map(t => [t.name, t]));
        messages.push(new HumanMessage(
          wrapTurn === 0
            ? `${stopReasonText} Read tools are now disabled. Immediately persist any proven findings (security_record_finding) and remaining verdicts/contracts from evidence you already read (citing evidenceId is sufficient; SQLite auto-verifies hashes),${wrapFollowupHint} and call ${finishToolName} with a concise Chinese conclusion summarizing all audited paths, guards, findings, and any remaining gaps.`
            : `All other tools are disabled. Call ONLY ${finishToolName} right now with a concise Chinese summary of your audit conclusions and any remaining gaps.`,
        ));
        const compacted = await compactor.compact(messages, {
          actualInputTokens: lastActualInputTokens,
          recentMessagesSinceUsage: lastActualInputTokens ? messages.slice(lastUsageMsgCount) : [],
        });
        if (compacted.compactedTier > 0) {
          messages = compacted.messages;
          lastActualInputTokens = null;
          lastUsageMsgCount = 0;
        }
        const wrapModel = model.bindTools ? model.bindTools(activeWrapTools) : model;
        const wrapOut = await invokeStreamingTurn({
          boundModel: wrapModel,
          messages,
          estimatedTokens: compacted.estimatedTokens,
          db,
          journal,
          runId,
          taskId,
          componentTaskId,
          role,
          signal,
        });
        const wrapMsg = wrapOut.message;
        if (typeof wrapOut.inputTokens === "number" && wrapOut.inputTokens > 0) {
          lastActualInputTokens = wrapOut.inputTokens;
          lastUsageMsgCount = messages.length;
        }
        messages.push(wrapMsg);
        const wrapVisible = visibleModelText(wrapMsg);
        const wrapCalls = Array.isArray(wrapMsg.tool_calls) ? wrapMsg.tool_calls : [];
        if (wrapCalls.length === 0) {
          if (wrapVisible.assistant.trim()) finalText = wrapVisible.assistant.trim();
          if (wrapTurn >= 1) break;
          continue;
        }
        const wrapResults = await Promise.all(wrapCalls.map(async call => {
          const callId = call.id ?? randomUUID();
          const toolKey = journal.toolStart(call.name, call.args, callId);
          const targetTool = activeWrapToolMap.get(call.name);
          if (!targetTool) {
            const msg = `Tool "${call.name}" is disabled during wrap-up. Call ${finishToolName} directly with your summary.`;
            journal.toolError(toolKey, msg);
            return new ToolMessage({ tool_call_id: callId, name: call.name, content: JSON.stringify({ ok: false, error: msg }) });
          }
          try {
            const raw = await targetTool.invoke(call.args ?? {});
            const text = typeof raw === "string" ? raw : JSON.stringify(raw ?? {});
            journal.toolEnd(toolKey, text);
            return new ToolMessage({ tool_call_id: callId, name: call.name, content: text });
          } catch (error) {
            if (signal.aborted) throw error;
            const msg = journal.formatError(error);
            journal.toolError(toolKey, msg);
            return new ToolMessage({ tool_call_id: callId, name: call.name, content: JSON.stringify({ ok: false, error: msg }) });
          }
        }));
        messages.push(...wrapResults);
      }
      if (options.isFinished()) finishedInWrapUp = true;
    }
  }

  return {
    turnsUsed,
    finishedByTool: options.isFinished(),
    finishedInWrapUp,
    stoppedByStall,
    finalText,
  };
}

function buildResumeHandoffExcerpt(messages: readonly BaseMessage[]): string | null {
  const recentAssistant = messages
    .filter(m => m._getType() === "ai")
    .slice(-4)
    .map(m => {
      const visible = visibleModelText(m);
      const calls = Array.isArray((m as AIMessage).tool_calls)
        ? ((m as AIMessage).tool_calls ?? []).map(c => `${c.name}(${JSON.stringify(c.args ?? {}).slice(0, 120)})`).join(", ")
        : "";
      const body = visible.assistant.trim() || visible.reasoning.trim().slice(-400);
      return [body.slice(0, 400), calls ? `Tools: ${calls}` : ""].filter(Boolean).join(" | ");
    })
    .filter(Boolean);
  if (recentAssistant.length === 0) return null;
  return recentAssistant.join("\n").slice(0, 2400);
}

async function invokeStreamingTurn(params: {
  readonly boundModel: Pick<BaseChatModel, "invoke" | "stream">;
  readonly messages: readonly BaseMessage[];
  readonly estimatedTokens: number;
  readonly db: AuditDatabase;
  readonly journal: ActivityJournal;
  readonly runId: string;
  readonly taskId: string;
  readonly componentTaskId: string;
  readonly role: "component" | "verifier";
  readonly signal: AbortSignal;
}): Promise<{ readonly message: AIMessage; readonly inputTokens: number | null }> {
  const { boundModel, messages, estimatedTokens, db, journal, runId, taskId, componentTaskId, role, signal } = params;
  const requestId = `request:${randomUUID().slice(0, 16)}`;
  const started = Date.now();
  db.recordRequestStart({
    requestId,
    runId,
    taskId,
    componentTaskId,
    role,
    callKind: "analysis",
    estimatedTokens,
    requestText: serializeMessages(messages),
  });
  journal.emit(requestId, "model-start", "模型处理中", { requestRef: requestId, callKind: "analysis" });

  const buffers = { reasoning: "", assistant: "" };
  const seen = { reasoning: 0, assistant: 0 };
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = undefined; }
    for (const kind of ["reasoning", "assistant"] as const) {
      if (buffers[kind]) {
        journal.emit(requestId, kind, buffers[kind]);
        buffers[kind] = "";
      }
    }
  };
  const push = (chunk: unknown) => {
    const delta = visibleModelText(chunk);
    for (const kind of ["reasoning", "assistant"] as const) {
      buffers[kind] += delta[kind];
      seen[kind] += delta[kind].length;
    }
    if (buffers.reasoning.length + buffers.assistant.length >= 4000) flush();
    else if (!flushTimer) flushTimer = setTimeout(flush, 120);
  };

  try {
    let finalMsg: AIMessage;
    if (typeof boundModel.stream === "function") {
      const stream = await boundModel.stream([...messages], { signal });
      let aggregated: AIMessageChunk | undefined;
      let directMessage: AIMessage | undefined;
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const item: unknown = chunk;
        push(item);
        if (item instanceof AIMessageChunk) {
          aggregated = aggregated ? aggregated.concat(item) : item;
        } else if (item instanceof AIMessage) {
          directMessage = item;
        }
      }
      if (aggregated) {
        finalMsg = new AIMessage({
          content: aggregated.content,
          additional_kwargs: aggregated.additional_kwargs,
          response_metadata: aggregated.response_metadata,
          ...(aggregated.tool_calls?.length ? { tool_calls: aggregated.tool_calls } : {}),
          ...(aggregated.usage_metadata ? { usage_metadata: aggregated.usage_metadata } : {}),
        });
      } else if (directMessage) {
        finalMsg = directMessage;
      } else {
        throw new Error("Model stream ended without producing a message");
      }
    } else {
      const response = await boundModel.invoke([...messages], { signal });
      finalMsg = response instanceof AIMessage ? response : new AIMessage(String(response));
    }

    const full = visibleModelText(finalMsg);
    if (seen.reasoning === 0 && full.reasoning) buffers.reasoning += full.reasoning;
    if (seen.assistant === 0 && full.assistant) buffers.assistant += full.assistant;
    flush();

    const usage = extractUsage(finalMsg);
    const finishReason = extractFinishReason(finalMsg);
    db.recordRequestFinish({
      requestId,
      state: "complete",
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      elapsedMs: Date.now() - started,
      responseText: JSON.stringify({
        reasoning: full.reasoning || undefined,
        content: full.assistant || undefined,
        tool_calls: finalMsg.tool_calls?.length ? finalMsg.tool_calls : undefined,
        finishReason,
        usage,
      }, null, 2),
    });
    journal.emit(requestId, "model-end", "模型已返回", {
      requestRef: requestId,
      callKind: "analysis",
      finishReason,
      reasoningVisible: seen.reasoning > 0 || !!full.reasoning,
      usage,
    });
    return { message: finalMsg, inputTokens: usage.inputTokens };
  } catch (error) {
    flush();
    const mapped = modelTransportError(error);
    const cancelled = signal.aborted;
    db.recordRequestFinish({
      requestId,
      state: cancelled ? "cancelled" : "failed",
      elapsedMs: Date.now() - started,
      error: journal.formatError(mapped),
    });
    journal.emit(
      requestId,
      cancelled ? "model-cancelled" : "model-error",
      cancelled ? "请求已取消，保留已返回片段" : journal.formatError(mapped),
      { requestRef: requestId, callKind: "analysis" },
    );
    if (mapped instanceof ProviderConnectionLost) throw mapped;
    throw error;
  }
}

function extractUsage(message: unknown): {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
} {
  if (!message || typeof message !== "object") return { inputTokens: null, outputTokens: null, reasoningTokens: null };
  const msg = message as {
    usage_metadata?: { input_tokens?: number; output_tokens?: number; output_token_details?: { reasoning?: number } };
    response_metadata?: { usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } };
  };
  const inputTokens = msg.usage_metadata?.input_tokens ?? msg.response_metadata?.usage?.prompt_tokens ?? null;
  const outputTokens = msg.usage_metadata?.output_tokens ?? msg.response_metadata?.usage?.completion_tokens ?? null;
  const reasoningTokens = msg.usage_metadata?.output_token_details?.reasoning
    ?? msg.response_metadata?.usage?.completion_tokens_details?.reasoning_tokens ?? null;
  return { inputTokens, outputTokens, reasoningTokens };
}

function extractFinishReason(message: AIMessage): string | null {
  const meta = message.response_metadata as { finish_reason?: string; stop_reason?: string } | undefined;
  return meta?.finish_reason ?? meta?.stop_reason ?? null;
}

function serializeMessages(messages: readonly BaseMessage[]): string {
  return JSON.stringify(messages.map(m => ({
    role: m._getType(),
    ...(m instanceof ToolMessage && m.name ? { name: m.name } : {}),
    content: typeof m.content === "string" ? m.content : m.content,
    ...(m instanceof AIMessage && m.tool_calls?.length ? { tool_calls: m.tool_calls } : {}),
  })), null, 2);
}

function evictedExcerpt(messages: readonly BaseMessage[], maxChars: number): string {
  if (messages.length === 0) return "";
  const perMsgBudget = Math.max(400, Math.min(2_400, Math.floor(maxChars / Math.max(1, messages.length))));
  const parts = messages.map(m => {
    const role = m._getType();
    const name = m instanceof ToolMessage && m.name ? `(${m.name})` : "";
    const body = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    const ai = m as AIMessage;
    const calls = Array.isArray(ai.tool_calls) && ai.tool_calls.length > 0
      ? ` calls=${JSON.stringify(ai.tool_calls).slice(0, 400)}`
      : "";
    return `[${role}${name}]${calls} ${body.slice(0, perMsgBudget)}`;
  }).join("\n\n");
  return parts.length <= maxChars ? parts : `${parts.slice(0, Math.floor(maxChars * 0.45))}\n\n...[middle evicted turns truncated — full transcript archived in SQLite]...\n\n${parts.slice(-Math.floor(maxChars * 0.5))}`;
}
