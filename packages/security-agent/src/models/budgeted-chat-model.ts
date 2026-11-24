import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { BaseMessage } from "@langchain/core/messages";
import type { BaseLanguageModelInput } from "@langchain/core/language_models/base";
import type { Runnable } from "@langchain/core/runnables";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import type { ChatResult } from "@langchain/core/outputs";
import { PluginError } from "@arkreverse/plugin-sdk";
import { countTokensApproximately } from "langchain";
import type { BudgetLedger } from "../runtime/budget-ledger.js";
import { extractModelUsage } from "./budgeted-model.js";

/** A real SDK chat model adapter; tool binding and SDK summaries retain the same budget. */
export class BudgetedChatModel extends BaseChatModel {
  constructor(readonly source: BaseChatModel, readonly ledger: BudgetLedger,
    readonly budgetOptions: { maxOutputTokens: number; estimatedCost?: number },
    readonly bound: Runnable<BaseLanguageModelInput, BaseMessage> = source,
    readonly toolSchemaTokens = 0) { super({}); }

  override getName(): string { return this.source.getName(); }
  override _llmType(): string { return "security-budgeted-chat"; }
  get model_name(): string | undefined {
    const source = this.source as BaseChatModel & { model_name?: string; modelName?: string; model?: string };
    return source.model_name ?? source.modelName ?? source.model;
  }
  get modelName(): string | undefined { return this.model_name; }
  get model(): string | undefined { return this.model_name; }
  get profile(): Record<string, unknown> { return (this.source as BaseChatModel & { profile?: Record<string, unknown> }).profile ?? {}; }

  override bindTools(tools: Parameters<NonNullable<BaseChatModel["bindTools"]>>[0], kwargs?: Parameters<NonNullable<BaseChatModel["bindTools"]>>[1]): this {
    if (!this.source.bindTools) throw new PluginError("CAPABILITY_DENIED", "Model does not support tool binding");
    return new BudgetedChatModel(this.source, this.ledger, this.budgetOptions, this.source.bindTools(tools, kwargs),
      Math.ceil(countTokensApproximately([], tools as Record<string, unknown>[]) * 1.15)) as this;
  }

  override async _generate(messages: BaseMessage[], options: this["ParsedCallOptions"], runManager?: CallbackManagerForLLMRun): Promise<ChatResult> {
    // Count message content and tool schemas, not serialized LangChain objects or usage metadata.
    // Retain headroom for JSON/BPE and non-ASCII text; settle to provider usage after the call.
    const nonAscii = messages.reduce((sum, message) => sum + (JSON.stringify(message.content).match(/[^\x00-\x7f]/gu)?.length ?? 0), 0);
    const estimatedInputTokens = Math.ceil(countTokensApproximately(messages) * 1.15 + nonAscii * 0.6) + this.toolSchemaTokens + messages.length * 8 + 128;
    const reservation = this.ledger.reserve({ estimatedInputTokens,
      reservedOutputTokens: this.budgetOptions.maxOutputTokens,
      ...(this.budgetOptions.estimatedCost === undefined ? {} : { estimatedCost: this.budgetOptions.estimatedCost }) });
    let message: BaseMessage;
    try {
      message = await this.bound.invoke(messages, { ...options, ...(runManager === undefined ? {} : { callbacks: runManager.handlers }) });
    } catch (error) { this.ledger.settle(reservation, { unknown: true }); throw error; }
    this.ledger.settle(reservation, extractModelUsage(message) ?? { unknown: true });
    return { generations: [{ text: typeof message.content === "string" ? message.content : JSON.stringify(message.content), message }] };
  }
}
