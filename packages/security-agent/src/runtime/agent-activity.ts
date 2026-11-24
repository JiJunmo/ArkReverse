import { randomUUID } from "node:crypto";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { BaseMessage } from "@langchain/core/messages";
import type { StateDatabase } from "../storage/state-database.js";

interface ActivityContext { stepKey: string; phase: string; role: string; payload: Record<string, unknown> }

/** Display-only journal. Never used as model input or a domain completion signal. */
export class AgentActivity {
  constructor(readonly options: { database: StateDatabase; runId: string; taskId: string; componentTaskId: string;
    context: () => ActivityContext; formatError?: (error: unknown) => string }) {}

  emit(messageId: string, kind: string, text = "", details: Record<string, unknown> = {}, eventId?: string): void {
    const context = this.options.context();
    // Bound transport frames, not generation length. Preserve all visible text.
    const pieces = text.length ? text.match(/[\s\S]{1,4000}/gu)! : [""];
    pieces.forEach((piece, index) => this.options.database.appendActivity({ eventId: eventId ? `${eventId}:${index}` : randomUUID(),
      runId: this.options.runId, taskId: this.options.taskId, componentTaskId: this.options.componentTaskId,
      messageId, kind, text: piece, details: { phase: context.phase, role: context.role, stepKey: context.stepKey, ...details } }));
  }

  begin(): void {
    const { stepKey, phase, payload } = this.options.context();
    const round = Number(payload.roundNo ?? 0), batch = Number(payload.batchNo ?? 1), batches = Number(payload.batchCount ?? 1);
    const title = phase === "discover" ? `第 ${round} 轮：寻找新的风险操作和敏感数据读写`
      : phase === "trace" ? `第 ${round} 轮：追踪第 ${batch}/${batches} 批风险的完整链路`
      : `独立验证候选发现`;
    this.emit(`task:${stepKey}`, "task", title, { roundNo: round, batchNo: batch, batchCount: batches,
      riskCount: Array.isArray(payload.riskIds) ? payload.riskIds.length : 0 }, `task:${stepKey}`);
  }

  model(requestRef: string, kind: string): ModelActivityStream { return new ModelActivityStream(this, requestRef, kind); }

  toolStart(name: string, args: unknown, id?: string): string {
    const key = `tool:${id ?? randomUUID()}`;
    this.emit(key, "tool-start", name, { name, args: preview(args, 4000) });
    return key;
  }

  toolEnd(key: string, result: unknown): void {
    let value = result as { content?: unknown; update?: { messages?: { content?: unknown }[] } };
    const content = value?.content ?? value?.update?.messages?.at(-1)?.content ?? result;
    let parsed: unknown = content;
    if (typeof content === "string") { try { parsed = JSON.parse(content); } catch { /* Plain tool output. */ } }
    const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    this.emit(key, "tool-end", "工具已返回", { preview: preview(parsed, 3000), evidenceCount: Array.isArray(record.evidence) ? record.evidence.length : 0 });
  }

  toolError(key: string, error: unknown): void { this.emit(key, "tool-error", this.error(error)); }
  error(error: unknown): string { return this.options.formatError?.(error) ?? (error instanceof Error ? error.message : String(error)); }
}

class ModelActivityStream {
  readonly callback: BaseCallbackHandler;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #buffers = { reasoning: "", assistant: "" };
  #seen = { reasoning: 0, assistant: 0 };
  #ended = false;
  constructor(readonly activity: AgentActivity, readonly requestRef: string, readonly callKind: string) {
    activity.emit(requestRef, "model-start", callKind === "summary" ? "正在整理分析记忆" : "模型处理中", { requestRef, callKind });
    this.callback = BaseCallbackHandler.fromMethods({ handleLLMNewToken: (token: string, ...rest: unknown[]) => {
      const fields = rest.at(-1) as { chunk?: { message?: unknown } } | undefined;
      this.push(fields?.chunk?.message ?? { content: token });
    } });
  }
  push(value: unknown): void {
    if (this.#ended) return;
    const delta = visibleModelText(value);
    for (const kind of ["reasoning", "assistant"] as const) {
      this.#buffers[kind] += delta[kind]; this.#seen[kind] += delta[kind].length;
    }
    if (this.#buffers.reasoning.length + this.#buffers.assistant.length >= 4000) this.flush();
    else if (!this.#timer) this.#timer = setTimeout(() => this.flush(), 120);
  }
  flush(): void {
    clearTimeout(this.#timer); this.#timer = undefined;
    for (const kind of ["reasoning", "assistant"] as const) if (this.#buffers[kind]) {
      this.activity.emit(this.requestRef, kind, this.#buffers[kind]); this.#buffers[kind] = "";
    }
  }
  finish(message: BaseMessage): void {
    const full = visibleModelText(message);
    for (const kind of ["reasoning", "assistant"] as const) if (this.#seen[kind] === 0) this.#buffers[kind] += full[kind];
    this.flush(); this.#ended = true;
    const data = message as BaseMessage & { usage_metadata?: unknown };
    this.activity.emit(this.requestRef, "model-end", "模型已返回", { reasoningVisible: this.#seen.reasoning > 0 || !!full.reasoning,
      finishReason: message.response_metadata?.finish_reason ?? message.response_metadata?.stop_reason ?? null, usage: data.usage_metadata ?? null });
  }
  fail(error: unknown, cancelled: boolean): void {
    if (this.#ended) return;
    this.flush(); this.#ended = true;
    this.activity.emit(this.requestRef, cancelled ? "model-cancelled" : "model-error", cancelled ? "请求已取消，保留已返回片段" : this.activity.error(error));
  }
}

/** Only provider-exposed text; never signatures, encrypted/redacted reasoning or invented progress. */
export function visibleModelText(value: unknown): { reasoning: string; assistant: string } {
  if (!value || typeof value !== "object") return { reasoning: "", assistant: "" };
  const message = value as { content?: unknown; additional_kwargs?: Record<string, unknown> };
  let reasoning = typeof message.additional_kwargs?.reasoning_content === "string" ? message.additional_kwargs.reasoning_content : "";
  let assistant = typeof message.content === "string" ? message.content : "";
  if (Array.isArray(message.content)) for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") assistant += item.text;
    if (["thinking", "reasoning", "reasoning-delta"].includes(String(item.type))) {
      const text = item.thinking ?? item.reasoning;
      if (typeof text === "string") reasoning += text;
      else if (Array.isArray(item.summary)) for (const summary of item.summary) {
        if (summary && typeof summary === "object" && typeof summary.text === "string") reasoning += summary.text;
      }
    }
  }
  return { reasoning, assistant };
}

function preview(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > limit ? `${text.slice(0, limit)}\n…（预览，完整内容见模型响应或原始证据）` : text;
}
