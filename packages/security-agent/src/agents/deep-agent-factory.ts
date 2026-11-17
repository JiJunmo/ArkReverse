import { createDeepAgent, createFilesystemMiddleware, registerHarnessProfile, type FsToolName } from "deepagents";
import type { BaseLanguageModel } from "@langchain/core/language_models/base";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { PluginError } from "@arkreverse/plugin-sdk";
import type { BudgetLedger } from "../runtime/budget-ledger.js";
import { BudgetedChatModel } from "../models/budgeted-chat-model.js";

export const DEFAULT_FILESYSTEM_TOOLS: readonly FsToolName[] = [
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "glob",
  "grep",
];

export const ALWAYS_EXCLUDED_TOOLS: readonly string[] = ["task", "delete", "execute"];

export interface CreateSecurityAgentOptions {
  readonly model: BaseLanguageModel;
  readonly profileKey?: string;
  readonly tools?: readonly StructuredToolInterface[];
  readonly filesystemTools?: readonly FsToolName[];
  readonly excludedTools?: readonly string[];
  readonly systemPrompt?: string;
  readonly checkpointer?: BaseCheckpointSaver;
  readonly name?: string;
  readonly budget?: BudgetLedger;
  readonly maxOutputTokens?: number;
  readonly estimatedCostPerCall?: number;
}

export type SecurityAgent = ReturnType<typeof createDeepAgent> & { readonly managesModelBudget: boolean };

const registeredProfiles = new Map<string, string>();

export function createSecurityAgent(options: CreateSecurityAgentOptions): SecurityAgent {
  const derivedKey = harnessProfileKey(options.model);
  if (derivedKey === null) {
    throw new PluginError(
      "INVALID_ARGUMENT",
      "Cannot derive a Deep Agents harness profile from this model; configure a supported provider/model first",
      { details: { model: options.model.getName() } },
    );
  }
  const profileKey = options.profileKey ?? derivedKey;
  if (profileKey !== derivedKey) {
    throw new PluginError("INVALID_ARGUMENT", `profileKey ${profileKey} does not match the model's derived key ${derivedKey}`, {
      details: { profileKey, derivedKey },
    });
  }

  const filesystemTools = options.filesystemTools ?? DEFAULT_FILESYSTEM_TOOLS;
  if (!filesystemTools.includes("read_file")) {
    throw new PluginError("INVALID_ARGUMENT", "filesystemTools must include read_file for large-result recovery");
  }
  const excludedTools = [...new Set([...ALWAYS_EXCLUDED_TOOLS, ...(options.excludedTools ?? [])])];
  if (excludedTools.includes("read_file")) {
    throw new PluginError("INVALID_ARGUMENT", "read_file cannot be excluded from the agent tool surface");
  }

  const signature = JSON.stringify({ filesystemTools: [...filesystemTools].sort(), excludedTools: [...excludedTools].sort() });
  const previous = registeredProfiles.get(profileKey);
  if (previous !== undefined && previous !== signature) {
    throw new PluginError("INVALID_ARGUMENT", `Harness profile ${profileKey} is already configured differently`, {
      details: { profileKey },
    });
  }
  if (previous === undefined) {
    registerHarnessProfile(profileKey, {
      generalPurposeSubagent: { enabled: false },
      excludedTools,
    });
    registeredProfiles.set(profileKey, signature);
  }

  const budget = options.budget;
  if (budget && !(options.model instanceof BaseChatModel)) throw new PluginError("INVALID_ARGUMENT", "Budgeted agents require a concrete chat model instance");
  const model = budget === undefined ? options.model : new BudgetedChatModel(options.model as BaseChatModel, budget,
    { maxOutputTokens: options.maxOutputTokens ?? 4_096,
      ...(options.estimatedCostPerCall === undefined ? {} : { estimatedCost: options.estimatedCostPerCall }) });
  const agent = createDeepAgent({
    model,
    tools: [...(options.tools ?? [])],
    middleware: [createFilesystemMiddleware({ tools: filesystemTools })],
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    ...(options.checkpointer === undefined ? {} : { checkpointer: options.checkpointer }),
    ...(options.name === undefined ? {} : { name: options.name }),
  });
  return Object.assign(agent, { managesModelBudget: budget !== undefined });
}

export function harnessProfileKey(model: BaseLanguageModel): string | null {
  const name = model.getName();
  if (name === "ConfigurableModel") {
    const config = (model as unknown as {
      _defaultConfig?: { modelProvider?: string; model?: string };
    })._defaultConfig;
    if (config?.modelProvider === undefined || config.model === undefined) return null;
    return `${config.modelProvider}:${config.model}`;
  }
  const provider = (
    {
      ChatAnthropic: "anthropic",
      ChatOpenAI: "openai",
      ChatGoogleGenerativeAI: "google",
    } as const
  )[name as "ChatAnthropic" | "ChatOpenAI" | "ChatGoogleGenerativeAI"];
  if (provider === undefined) return null;
  const identifier = (
    model as unknown as { model_name?: string; modelName?: string; model?: string }
  ).model_name ?? (model as unknown as { modelName?: string }).modelName ?? (model as unknown as { model?: string }).model;
  if (identifier === undefined || identifier.length === 0) return null;
  return `${provider}:${identifier}`;
}
