import { utf8ByteLength } from "@arkreverse/plugin-sdk";
import type { BudgetLedger, BudgetUsage } from "../runtime/budget-ledger.js";

export interface LanguageModelLike {
  getName(): string;
  invoke(input: unknown, options?: unknown): Promise<unknown>;
  bindTools?(tools: readonly unknown[], kwargs?: unknown): unknown;
  bind?(kwargs: unknown): unknown;
  withConfig?(config: unknown): unknown;
  stream?(input: unknown, options?: unknown): AsyncIterable<unknown>;
  batch?(inputs: readonly unknown[], options?: unknown): Promise<unknown[]>;
  readonly model_name?: string;
  readonly modelName?: string;
  readonly _defaultConfig?: unknown;
}

export interface BudgetedModelOptions {
  readonly maxOutputTokens: number;
  readonly estimatedCostPerCall?: number;
  readonly estimateInputTokens?: (input: unknown) => number;
}

export class BudgetedModel {
  readonly #inner: LanguageModelLike;
  readonly #ledger: BudgetLedger;
  readonly #options: BudgetedModelOptions;

  constructor(inner: LanguageModelLike, ledger: BudgetLedger, options: BudgetedModelOptions) {
    this.#inner = inner;
    this.#ledger = ledger;
    this.#options = options;
  }

  get inner(): LanguageModelLike {
    return this.#inner;
  }

  getName(): string {
    return this.#inner.getName();
  }

  get model_name(): string | undefined {
    return this.#inner.model_name;
  }

  get modelName(): string | undefined {
    return this.#inner.modelName;
  }

  get _defaultConfig(): unknown {
    return this.#inner._defaultConfig;
  }

  bindTools(tools: readonly unknown[], kwargs?: unknown): BudgetedModel {
    const inner = this.#inner.bindTools;
    if (inner === undefined) return this;
    return new BudgetedModel(inner.call(this.#inner, tools, kwargs) as LanguageModelLike, this.#ledger, this.#options);
  }

  bind(kwargs: unknown): BudgetedModel {
    const inner = this.#inner.bind;
    if (inner === undefined) return this;
    return new BudgetedModel(inner.call(this.#inner, kwargs) as LanguageModelLike, this.#ledger, this.#options);
  }

  withConfig(config: unknown): BudgetedModel {
    const inner = this.#inner.withConfig;
    if (inner === undefined) return this;
    return new BudgetedModel(inner.call(this.#inner, config) as LanguageModelLike, this.#ledger, this.#options);
  }

  async invoke(input: unknown, options?: unknown): Promise<unknown> {
    const reservation = this.#reserve(input);
    try {
      const result = await this.#inner.invoke(input, options);
      this.#settle(reservation, extractModelUsage(result));
      return result;
    } catch (error) {
      this.#ledger.settle(reservation, { unknown: true });
      throw error;
    }
  }

  async batch(inputs: readonly unknown[], options?: unknown): Promise<unknown[]> {
    const inner = this.#inner.batch;
    if (inner === undefined) throw new Error("Underlying model does not support batch");
    const reservations = inputs.map(input => this.#reserve(input));
    try {
      const results = await inner.call(this.#inner, inputs, options);
      results.forEach((result, index) => {
        const reservation = reservations[index];
        if (reservation !== undefined) this.#settle(reservation, extractModelUsage(result));
      });
      return results;
    } catch (error) {
      for (const reservation of reservations) this.#ledger.settle(reservation, { unknown: true });
      throw error;
    }
  }

  async *stream(input: unknown, options?: unknown): AsyncIterable<unknown> {
    const inner = this.#inner.stream;
    if (inner === undefined) throw new Error("Underlying model does not support streaming");
    const reservation = this.#reserve(input);
    let usage: BudgetUsage | undefined;
    try {
      for await (const chunk of inner.call(this.#inner, input, options)) {
        const chunkUsage = extractModelUsage(chunk);
        if (chunkUsage !== undefined) usage = chunkUsage;
        yield chunk;
      }
      this.#ledger.settle(reservation, usage ?? { unknown: true });
    } catch (error) {
      this.#ledger.settle(reservation, { unknown: true });
      throw error;
    }
  }

  #reserve(input: unknown): string {
    const estimatedInputTokens = this.#options.estimateInputTokens?.(input)
      ?? utf8ByteLength(safeJson(input));
    return this.#ledger.reserve({
      estimatedInputTokens,
      reservedOutputTokens: this.#options.maxOutputTokens,
      ...(this.#options.estimatedCostPerCall === undefined
        ? {}
        : { estimatedCost: this.#options.estimatedCostPerCall }),
    });
  }

  #settle(reservation: string, usage: BudgetUsage | undefined): void {
    this.#ledger.settle(reservation, usage ?? { unknown: true });
  }
}

export function asLanguageModel(model: BudgetedModel): unknown {
  return model;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return String(value);
  }
}

export function extractModelUsage(value: unknown): BudgetUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const usage = (value as {
    usage_metadata?: { input_tokens?: unknown; output_tokens?: unknown };
    response_metadata?: { tokenUsage?: { promptTokens?: unknown; completionTokens?: unknown } };
  });
  const direct = usage.usage_metadata;
  if (direct !== undefined) {
    const input = direct.input_tokens;
    const output = direct.output_tokens;
    if (typeof input === "number" && typeof output === "number") {
      return { inputTokens: input, outputTokens: output };
    }
  }
  const tokenUsage = usage.response_metadata?.tokenUsage;
  if (tokenUsage !== undefined) {
    const input = tokenUsage.promptTokens;
    const output = tokenUsage.completionTokens;
    if (typeof input === "number" && typeof output === "number") {
      return { inputTokens: input, outputTokens: output };
    }
  }
  return undefined;
}
