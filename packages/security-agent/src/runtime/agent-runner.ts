import { HumanMessage } from "@langchain/core/messages";
import { PluginError, utf8ByteLength, type PhaseTask } from "@arkreverse/plugin-sdk";
import type { AgentExecutionOptions, AgentExecutionResult, AgentPort } from "@arkreverse/plugin-sdk/node";
import type { BudgetLedger } from "./budget-ledger.js";
import type { OutputStore } from "./output-store.js";
import { promptForRole, type PromptRole } from "./prompts.js";
import { digestOf } from "../domain/identity.js";
import { decideRecovery, type SdkCheckpointStatus } from "./recovery.js";
import type { StateDatabase } from "../storage/state-database.js";

export interface AgentInvocationRequest {
  readonly messages: readonly { readonly role: "user"; readonly content: string }[];
  readonly threadId: string;
  readonly signal: AbortSignal;
  readonly recursionLimit?: number;
  readonly stepKey?: string;
  readonly resume?: boolean;
}

export interface AgentCheckpoint {
  readonly status: SdkCheckpointStatus;
  readonly checkpointRef?: string;
  readonly output?: unknown;
}

export interface AgentInvoker {
  readonly managesModelBudget?: boolean;
  invoke(request: AgentInvocationRequest): Promise<unknown>;
  inspect?(request: AgentInvocationRequest): Promise<AgentCheckpoint>;
}

export interface DeepAgentLike {
  readonly managesModelBudget?: boolean;
  invoke(input: { messages: unknown[] } | null, config?: unknown): Promise<unknown>;
  getState?(config: { configurable: { thread_id: string } }): Promise<{
    values: unknown; next: readonly string[]; config?: { configurable?: Record<string, unknown> };
  }>;
}

export interface AgentRunnerOptions {
  readonly invoker: AgentInvoker;
  readonly database: StateDatabase;
  readonly outputs: OutputStore;
  readonly payloadLoader: (payloadRef: string) => Promise<string>;
  readonly prepareTask?: (task: PhaseTask, payload: string, options: AgentExecutionOptions) => void;
  readonly recursionLimit?: number;
  readonly budget?: BudgetLedger;
  readonly maxOutputTokens?: number;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 4_096;

export class AgentRunner implements AgentPort {
  readonly #options: AgentRunnerOptions;

  constructor(options: AgentRunnerOptions) {
    this.#options = options;
  }

  async execute(task: PhaseTask, options: AgentExecutionOptions): Promise<AgentExecutionResult> {
    if (options.signal.aborted) return { status: "interrupted" };
    const payload = await this.#options.payloadLoader(task.payloadRef);
    this.#options.prepareTask?.(task, payload, options);
    const prompt = `${promptForRole(task.role as PromptRole)}\n\n${payload}`;
    const request: AgentInvocationRequest = {
      messages: [{ role: "user", content: prompt }], threadId: options.threadId, signal: options.signal,
      stepKey: task.stepKey,
      ...(this.#options.recursionLimit === undefined ? {} : { recursionLimit: this.#options.recursionLimit }),
    };
    const db = this.#options.database;
    const requestHash = digestOf({ prompt, phase: task.phase, role: task.role, snapshotId: task.snapshotId });
    const previous = db.getExecution(task.stepKey);
    if (previous !== undefined && (previous.requestHash !== requestHash || previous.threadId !== options.threadId)) {
      throw new PluginError("REVISION_CONFLICT", `Execution ${task.stepKey} changed its request or thread`);
    }
    let resultJson = previous?.resultJson ?? null;
    let checkpointRef = previous?.checkpointRef ?? undefined;
    let startCheckpointRef = previous?.startCheckpointRef ?? undefined;
    let reservation: string | undefined;
    let dispatched = false;
    try {
      if (resultJson === null) {
        const checkpoint = await this.#options.invoker.inspect?.(request);
        const lastExecution = db.latestExecution(options.threadId);
        if (previous === undefined && lastExecution?.checkpointRef != null && checkpoint?.checkpointRef === undefined) {
          throw new PluginError("REVISION_CONFLICT", "SDK checkpoints are missing for an existing session; recovery is required", {
            retryable: false, details: { recoveryRequired: true },
          });
        }
        startCheckpointRef ??= checkpoint?.checkpointRef;
        const decision = checkpoint === undefined ? "recovery-required" : decideRecovery({
          hasReceipt: false, sdkStatus: checkpoint.status, outputAvailable: checkpoint.output !== undefined,
        });
        if (previous !== undefined && decision === "recovery-required") {
          throw new PluginError("REVISION_CONFLICT", `Execution ${task.stepKey} needs recovery before retrying`, {
            retryable: false, details: { recoveryRequired: true, sdkStatus: checkpoint?.status ?? "unknown" },
          });
        }
        if (options.signal.aborted) return { status: "interrupted" };
        if (decision !== "commit-from-output" && this.#options.invoker.managesModelBudget !== true) reservation = this.#options.budget?.reserve({
          estimatedInputTokens: utf8ByteLength(prompt),
          reservedOutputTokens: this.#options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        });
        db.beginExecution({ stepKey: task.stepKey, requestHash, threadId: options.threadId, startCheckpointRef: startCheckpointRef ?? null });
        let result: unknown;
        if (decision === "commit-from-output") {
          result = checkpoint?.output;
          checkpointRef = checkpoint?.checkpointRef;
        } else {
          dispatched = true;
          result = await this.#options.invoker.invoke({ ...request, resume: decision === "resume-sdk" });
          if (reservation !== undefined) {
            this.#options.budget?.settle(reservation, extractUsage(result) ?? { unknown: true });
            reservation = undefined;
          }
        }
        resultJson = JSON.stringify({ stepKey: task.stepKey, phase: task.phase, role: task.role, text: extractOutputText(result),
          ...extractCompletionMetadata(result) });
        // Preserve completed output before any secondary output-store operation can fail.
        db.completeExecution(task.stepKey, resultJson, checkpointRef ?? null);
        const after = await this.#options.invoker.inspect?.(request);
        checkpointRef = after?.checkpointRef ?? checkpointRef;
        db.completeExecution(task.stepKey, resultJson, checkpointRef ?? null);
      }
      // Check durable results too: a retry must not accept or try to repair the
      // same truncated generation as if it were a complete JSON response.
      assertCompleteGeneration(JSON.parse(resultJson) as CompletionMetadata);
      const stored = await this.#options.outputs.put(
        resultJson,
        { stepKey: task.stepKey, taskId: task.componentTaskId, phase: task.phase, role: task.role },
      );
      return { status: "complete", outputRef: stored.ref,
        ...(checkpointRef === undefined ? {} : { checkpointRef }),
        ...(startCheckpointRef === undefined ? {} : { startCheckpointRef }) };
    } catch (error) {
      if (reservation !== undefined) {
        if (dispatched) this.#options.budget?.settle(reservation, { unknown: true });
        else this.#options.budget?.release(reservation);
      }
      if (options.signal.aborted || isAbortError(error)) return { status: "interrupted" };
      throw error;
    }
  }
}

interface CompletionMetadata {
  readonly finishReason?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningTokens?: number;
}

function extractCompletionMetadata(result: unknown): CompletionMetadata {
  if (typeof result !== "object" || result === null) return {};
  const messages = (result as { messages?: unknown }).messages;
  const last = Array.isArray(messages) ? messages.at(-1) : result;
  if (typeof last !== "object" || last === null) return {};
  const message = last as {
    response_metadata?: { finish_reason?: string; stop_reason?: string;
      usage?: { completion_tokens_details?: { reasoning_tokens?: number } } };
    usage_metadata?: { input_tokens?: number; output_tokens?: number; output_token_details?: { reasoning?: number } };
  };
  const finishReason = message.response_metadata?.finish_reason ?? message.response_metadata?.stop_reason;
  const inputTokens = message.usage_metadata?.input_tokens;
  const outputTokens = message.usage_metadata?.output_tokens;
  const reasoningTokens = message.usage_metadata?.output_token_details?.reasoning
    ?? message.response_metadata?.usage?.completion_tokens_details?.reasoning_tokens;
  return {
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

function assertCompleteGeneration(metadata: CompletionMetadata): void {
  if (metadata.finishReason !== "length" && metadata.finishReason !== "max_tokens") return;
  const usage = metadata.outputTokens === undefined ? "" : `（输出 ${metadata.outputTokens} Token${
    metadata.reasoningTokens === undefined ? "" : `，其中推理 ${metadata.reasoningTokens} Token`}）`;
  throw new PluginError("PROVIDER_OUTPUT_TRUNCATED", `模型输出被服务端截断${usage}，无法作为完整分析结果。请检查模型服务的输出限制；如任务使用旧版配置，请新建分析。`, {
    retryable: false, details: { ...metadata },
  });
}

export function createDeepAgentInvoker(agent: DeepAgentLike): AgentInvoker {
  return {
    ...(agent.managesModelBudget === undefined ? {} : { managesModelBudget: agent.managesModelBudget }),
    inspect: async request => {
      if (agent.getState === undefined || request.stepKey === undefined) return { status: "unknown" };
      let state: Awaited<ReturnType<NonNullable<DeepAgentLike["getState"]>>>;
      try {
        state = await agent.getState({ configurable: { thread_id: request.threadId } });
      } catch (error) {
        if (error instanceof Error && /no checkpointer|checkpointer.*required/i.test(error.message)) return { status: "unknown" };
        throw error;
      }
      const ref = state.config?.configurable?.checkpoint_id;
      const checkpointRef = typeof ref === "string" ? { checkpointRef: ref } : {};
      const values = state.values as { messages?: unknown };
      const messages = Array.isArray(values?.messages) ? values.messages : [];
      const id = messageId(request.stepKey);
      const index = messages.findIndex(message => message?.id === id);
      if (index < 0) {
        if (state.next.length > 0) throw new PluginError("REVISION_CONFLICT", "Another phase is still pending on this thread");
        return { status: "missing", ...checkpointRef };
      }
      if (messages[index]?.content !== request.messages[0]?.content) {
        throw new PluginError("REVISION_CONFLICT", "Checkpoint task payload differs from the requested step");
      }
      if (messages.slice(index + 1).some(message => typeof message?.id === "string" && message.id.startsWith("agent-step:"))) {
        throw new PluginError("REVISION_CONFLICT", "Thread advanced beyond this phase without an accepted output");
      }
      return state.next.length > 0
        ? { status: "pending", ...checkpointRef }
        : { status: "ended", output: state.values, ...checkpointRef };
    },
    invoke: request =>
      agent.invoke(
        request.resume === true ? null : { messages: request.messages.map(message => new HumanMessage({
          content: message.content,
          ...(request.stepKey === undefined ? {} : { id: messageId(request.stepKey) }),
        })) },
        {
          configurable: { thread_id: request.threadId },
          durability: "sync",
          signal: request.signal,
          ...(request.recursionLimit === undefined ? {} : { recursionLimit: request.recursionLimit }),
        },
      ),
  };
}

function messageId(stepKey: string): string {
  return `agent-step:${digestOf(stepKey)}`;
}

function extractUsage(result: unknown): { inputTokens: number; outputTokens: number } | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const messages = (result as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const last = messages.at(-1);
  if (typeof last !== "object" || last === null) return undefined;
  const usage = (last as {
    usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown };
  }).usage_metadata;
  if (usage === undefined) return undefined;
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number") return undefined;
  return { inputTokens, outputTokens };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "AbortSignalError");
}

function extractOutputText(result: unknown): string {
  if (typeof result === "string") return result;
  if (Array.isArray(result)) return result.length === 0 ? "" : extractOutputText(result.at(-1));
  if (typeof result !== "object" || result === null) return result === undefined ? "" : String(result);
  const messages = (result as { messages?: unknown }).messages;
  if (Array.isArray(messages) && messages.length > 0) return extractMessageText(messages.at(-1));
  const content = (result as { content?: unknown }).content;
  if (content !== undefined) return extractMessageText(result);
  try {
    return JSON.stringify(result);
  } catch {
    return "";
  }
}

function extractMessageText(message: unknown): string {
  if (typeof message === "string") return message;
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(block => {
        if (typeof block === "string") return block;
        if (typeof block === "object" && block !== null) {
          const text = (block as { text?: unknown }).text;
          if (typeof text === "string") return text;
        }
        return "";
      })
      .join("");
  }
  return "";
}
