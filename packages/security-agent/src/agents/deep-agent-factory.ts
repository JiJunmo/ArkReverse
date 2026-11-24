import { createDeepAgent, createFilesystemMiddleware, registerHarnessProfile, StateBackend, type BackendProtocolV2, type FsToolName, type FileData, type WriteResult, type EditResult, type LsResult, type ReadResult, type ReadRawResult, type GrepResult, type GlobResult, type FileDownloadResponse, type FileUploadResponse } from "deepagents";
import type { BaseLanguageModel } from "@langchain/core/language_models/base";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { StructuredToolInterface } from "@langchain/core/tools";
import type { BaseCheckpointSaver } from "@langchain/langgraph-checkpoint";
import { PluginError } from "@arkreverse/plugin-sdk";
import type { BudgetLedger } from "../runtime/budget-ledger.js";
import { BudgetedChatModel } from "../models/budgeted-chat-model.js";
import { createAnalysisContextMiddleware } from "../context/analysis-context-middleware.js";
import type { AnalysisMemory } from "../context/analysis-memory.js";
import type { StateDatabase } from "../storage/state-database.js";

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
  readonly memory?: AnalysisMemory;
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
    // Accounting estimates do not impose a generation limit on the model.
    { maxOutputTokens: options.maxOutputTokens ?? 0,
      ...(options.estimatedCostPerCall === undefined ? {} : { estimatedCost: options.estimatedCostPerCall }) });
  // Store /conversation_history/* in StateDatabase instead of LangGraph state.files so
  // large offloaded histories do not bloat every SQLite checkpoint.
  const backend = options.memory === undefined ? new StateBackend() : new ExternalizedHistoryBackend(options.memory.options.database,
    { runId: options.memory.options.runId, taskId: options.memory.options.taskId });
  const agent = createDeepAgent({
    model,
    backend,
    tools: [...(options.tools ?? [])],
    middleware: [createFilesystemMiddleware({ tools: filesystemTools, backend }),
      ...(options.memory === undefined ? [] : [createAnalysisContextMiddleware(options.memory, backend)])],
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

const HISTORY_PREFIX = "/conversation_history/";
const HISTORY_INDEX_KEY = "history:__index__";

/**
 * Offloads `/conversation_history/*` to `StateDatabase` so LangGraph checkpoints
 * do not re-serialize multi-megabyte compaction logs on every graph step.
 */
class ExternalizedHistoryBackend implements BackendProtocolV2 {
  readonly #state = new StateBackend();
  readonly #db: StateDatabase;

  constructor(db: StateDatabase, readonly owner: { runId: string; taskId: string }) {
    this.#db = db;
  }

  #taskIndexKey(): string {
    return `${HISTORY_INDEX_KEY}:${this.owner.taskId}`;
  }

  #historyFiles(singlePath?: string): Record<string, FileData> {
    if (singlePath !== undefined) {
      const data = this.#db.getDocument<FileData>(`history:${singlePath}`);
      return data ? { [singlePath]: data } : {};
    }
    const taskPaths = this.#db.getDocument<string[]>(this.#taskIndexKey());
    const paths = taskPaths ?? (this.#db.getDocument<string[]>(HISTORY_INDEX_KEY) ?? []);
    const entries: Record<string, FileData> = {};
    for (const path of paths) {
      const data = this.#db.getDocument<FileData>(`history:${path}`);
      if (data) entries[path] = data;
    }
    return entries;
  }

  #historyDelegate(singlePath?: string): StateBackend {
    return new StateBackend({ state: { files: this.#historyFiles(singlePath) } } as unknown as ConstructorParameters<typeof StateBackend>[0]);
  }

  #saveHistoryFile(filePath: string, data: FileData): void {
    this.#db.setDocument(`history:${filePath}`, data);
    this.#db.setDocument(`history:owner:${filePath}`, { ...this.owner, historyPath: filePath });
    const paths = this.#db.getDocument<string[]>(HISTORY_INDEX_KEY) ?? [];
    if (!paths.includes(filePath)) this.#db.setDocument(HISTORY_INDEX_KEY, [...paths, filePath]);
    const taskPaths = this.#db.getDocument<string[]>(this.#taskIndexKey()) ?? [];
    if (!taskPaths.includes(filePath)) this.#db.setDocument(this.#taskIndexKey(), [...taskPaths, filePath]);
  }

  ls(path: string): LsResult {
    const base = this.#state.ls(path);
    const hist = this.#historyDelegate().ls(path);
    if (base.error && hist.error) return base;
    const files = [...(base.files ?? []), ...(hist.files ?? []).filter(item => !(base.files ?? []).some(x => x.path === item.path))];
    return { files };
  }

  read(filePath: string, offset?: number, limit?: number): ReadResult {
    return filePath.startsWith(HISTORY_PREFIX)
      ? this.#historyDelegate(filePath).read(filePath, offset, limit)
      : this.#state.read(filePath, offset, limit);
  }

  readRaw(filePath: string): ReadRawResult {
    return filePath.startsWith(HISTORY_PREFIX)
      ? this.#historyDelegate(filePath).readRaw(filePath)
      : this.#state.readRaw(filePath);
  }

  grep(pattern: string, path?: string | null, glob?: string | null): GrepResult {
    if (path?.startsWith(HISTORY_PREFIX)) {
      const single = path.length > HISTORY_PREFIX.length && !path.endsWith("/") ? path : undefined;
      return this.#historyDelegate(single).grep(pattern, path, glob ?? undefined);
    }
    return this.#state.grep(pattern, path ?? undefined, glob ?? undefined);
  }

  glob(pattern: string, path?: string): GlobResult {
    const base = this.#state.glob(pattern, path);
    const hist = this.#historyDelegate().glob(pattern, path);
    if (base.error && hist.error) return base;
    const files = [...(base.files ?? []), ...(hist.files ?? []).filter(item => !(base.files ?? []).some(x => x.path === item.path))];
    return { files };
  }

  write(filePath: string, content: string): WriteResult {
    if (!filePath.startsWith(HISTORY_PREFIX)) return this.#state.write(filePath, content);
    const result = this.#historyDelegate(filePath).write(filePath, content);
    if (result.filesUpdate?.[filePath]) this.#saveHistoryFile(filePath, result.filesUpdate[filePath]);
    return { ...(result.path === undefined ? {} : { path: result.path }), ...(result.error === undefined ? {} : { error: result.error }) };
  }

  edit(filePath: string, oldString: string, newString: string, replaceAll = false): EditResult {
    if (!filePath.startsWith(HISTORY_PREFIX)) return this.#state.edit(filePath, oldString, newString, replaceAll);
    const result = this.#historyDelegate(filePath).edit(filePath, oldString, newString, replaceAll);
    if (result.filesUpdate?.[filePath]) this.#saveHistoryFile(filePath, result.filesUpdate[filePath]);
    return {
      ...(result.path === undefined ? {} : { path: result.path }),
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.occurrences === undefined ? {} : { occurrences: result.occurrences }),
    };
  }

  uploadFiles(files: Array<[string, Uint8Array]>): FileUploadResponse[] {
    return this.#state.uploadFiles(files);
  }

  downloadFiles(paths: string[]): FileDownloadResponse[] {
    return this.#state.downloadFiles(paths);
  }
}
