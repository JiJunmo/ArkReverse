import { randomUUID } from "node:crypto";
import type { AuditDatabase } from "../storage/database.js";

/** Display-only activity journal. Never fed back as model input. */
export class ActivityJournal {
  constructor(readonly options: {
    readonly database: AuditDatabase;
    readonly runId: string;
    readonly taskId: string;
    readonly componentTaskId: string;
    readonly role: "component" | "verifier";
    readonly phase: "audit" | "verify";
    readonly formatError?: (error: unknown) => string;
  }) {}

  emit(messageId: string, kind: string, text = "", details: Record<string, unknown> = {}, eventId?: string): void {
    const pieces = text.length ? text.match(/[\s\S]{1,4000}/gu)! : [""];
    pieces.forEach((piece, index) => this.options.database.appendActivity({
      eventId: eventId ? `${eventId}:${index}` : randomUUID(),
      runId: this.options.runId,
      taskId: this.options.taskId,
      componentTaskId: this.options.componentTaskId,
      messageId,
      kind,
      text: piece,
      details: { phase: this.options.phase, role: this.options.role, ...details },
    }));
  }

  taskBanner(title: string, details: Record<string, unknown> = {}): void {
    const id = `task:${this.options.taskId}:${this.options.phase}`;
    this.emit(id, "task", title, details, id);
  }

  toolStart(name: string, args: unknown, callId?: string): string {
    const key = `tool:${callId ?? randomUUID()}`;
    this.emit(key, "tool-start", name, { name, args: preview(args, 4000) });
    return key;
  }

  toolEnd(key: string, result: string): void {
    let parsed: unknown = result;
    try { parsed = JSON.parse(result); } catch { /* Plain output */ }
    const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    this.emit(key, "tool-end", "工具已返回", {
      preview: preview(parsed, 3000),
      evidenceCount: Array.isArray(record.evidence) ? record.evidence.length : 0,
    });
  }

  toolError(key: string, error: unknown): void {
    this.emit(key, "tool-error", this.formatError(error));
  }

  formatError(error: unknown): string {
    return this.options.formatError?.(error) ?? (error instanceof Error ? error.message : String(error));
  }
}

/** Extracts only provider-exposed text/reasoning; never signatures or opaque encrypted blocks. */
export function visibleModelText(value: unknown): { reasoning: string; assistant: string } {
  if (!value || typeof value !== "object") return { reasoning: "", assistant: "" };
  const message = value as { content?: unknown; additional_kwargs?: Record<string, unknown> };
  let reasoning = typeof message.additional_kwargs?.reasoning_content === "string"
    ? message.additional_kwargs.reasoning_content : "";
  let assistant = typeof message.content === "string" ? message.content : "";
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      const item = block as Record<string, unknown>;
      if (item.type === "text" && typeof item.text === "string") assistant += item.text;
      if (["thinking", "reasoning", "reasoning-delta"].includes(String(item.type))) {
        const text = item.thinking ?? item.reasoning;
        if (typeof text === "string") reasoning += text;
        else if (Array.isArray(item.summary)) {
          for (const summary of item.summary) {
            if (summary && typeof summary === "object" && typeof (summary as Record<string, unknown>).text === "string") {
              reasoning += (summary as Record<string, unknown>).text as string;
            }
          }
        }
      }
    }
  }
  return { reasoning, assistant };
}

function preview(value: unknown, limit: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > limit ? `${text.slice(0, limit)}\n…（预览，完整内容见模型响应或原始证据）` : text;
}
