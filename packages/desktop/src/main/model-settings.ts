import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PluginError, type SecurityModel, type SecurityModelSave, type SecurityModelSettings, type SecurityProvider } from "@arkreverse/plugin-sdk";

type StoredProvider = Omit<SecurityProvider, "hasApiKey"> & { apiKey: string };

interface SettingsFile {
  version: 3;
  providers: StoredProvider[];
  models: SecurityModel[];
  defaultModelId: string | null;
}

export class ModelSettingsStore {
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly path: string) {}

  async #read(): Promise<{ data: SettingsFile; legacyRaw?: string }> {
    try {
      const raw = await readFile(this.path, "utf8");
      const value = JSON.parse(raw) as Omit<SettingsFile, "version"> & { version: number };
      if (![1, 2, 3].includes(value.version) || !Array.isArray(value.providers) || !Array.isArray(value.models)) throw new Error("unsupported settings");
      const legacy = value.version === 1;
      const providers = value.providers.map(provider => {
        if (typeof provider.id !== "string" || typeof provider.baseUrl !== "string" || !legacy && typeof provider.apiKey !== "string") throw new Error("invalid provider");
        return { ...providerMetadata(provider), apiKey: legacy ? "" : provider.apiKey };
      });
      // Older forms required an output limit and prefilled 8192. They offered no
      // provider-default mode, so migrate those limits out rather than retaining
      // the old mandatory cap. New explicit overrides use schema version 3.
      const models = value.models.map(model => {
        if (value.version === 3) return modelMetadata(model);
        const { maxOutputTokens: _oldLimit, ...metadata } = model;
        return modelMetadata({ ...metadata, revision: model.revision + 1 });
      });
      return { data: { version: 3, providers, models, defaultModelId: value.defaultModelId },
        ...(legacy ? { legacyRaw: raw } : {}) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { data: { version: 3, providers: [], models: [], defaultModelId: null } };
      throw new PluginError("STORAGE_UNAVAILABLE", "模型配置文件无法读取，请保留文件后检查其格式");
    }
  }

  async list(): Promise<SecurityModelSettings> {
    await this.#queue;
    const { data } = await this.#read();
    return { providers: data.providers.map(provider => ({ ...providerMetadata(provider), hasApiKey: !!provider.apiKey })), models: data.models,
      defaultModelId: data.defaultModelId, credentialStorage: "local-file" };
  }

  async #change(work: (data: SettingsFile) => void | Promise<void>): Promise<SecurityModelSettings> {
    const operation = this.#queue.then(async () => {
      const { data, legacyRaw } = await this.#read();
      await work(data);
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      if (legacyRaw !== undefined) {
        // Keep the old encrypted file without invoking any OS-specific decryptor.
        await writeFile(`${this.path}.v1.bak`, legacyRaw, { mode: 0o600, flag: "wx" }).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        });
      }
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
        await rename(temporary, this.path);
      } finally { await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }); }
    });
    this.#queue = operation.catch(() => {});
    await operation;
    return this.list();
  }

  async save(input: SecurityModelSave): Promise<SecurityModelSettings> {
    validate(input);
    return this.#change(data => {
      const existing = data.providers.find(provider => provider.id === input.provider.id);
      const key = input.provider.apiKey?.trim();
      if (!key && !existing?.apiKey) throw new PluginError("PROVIDER_AUTH", "请填写 API Key；旧版系统加密凭据需要重新填写");
      if (!key && existing && (existing.type !== input.provider.type || existing.baseUrl !== input.provider.baseUrl.trim().replace(/\/+$/, ""))) {
        throw new PluginError("PROVIDER_AUTH", "Provider 地址或 API 类型已变化，请重新填写 API Key");
      }
      const provider: StoredProvider = {
        id: input.provider.id, name: input.provider.name.trim(), type: input.provider.type,
        baseUrl: input.provider.baseUrl.trim().replace(/\/+$/, ""), timeoutMs: input.provider.timeoutMs,
        apiKey: key || existing!.apiKey,
      };
      const previous = data.models.find(model => model.id === input.model.id);
      data.providers = [...data.providers.filter(item => item.id !== provider.id), provider];
      data.models = [...data.models.filter(item => item.id !== input.model.id), modelMetadata({ ...input.model, revision: (previous?.revision ?? 0) + 1 })];
      if (input.makeDefault || data.defaultModelId === null) data.defaultModelId = input.model.id;
    });
  }

  async remove(modelId: string): Promise<SecurityModelSettings> {
    return this.#change(data => {
      data.models = data.models.filter(model => model.id !== modelId);
      if (data.defaultModelId === modelId) data.defaultModelId = data.models[0]?.id ?? null;
      // Remove unused providers and their credentials together with their last model.
      data.providers = data.providers.filter(provider => data.models.some(model => model.providerId === provider.id));
    });
  }

  async setDefault(modelId: string): Promise<SecurityModelSettings> {
    return this.#change(data => {
      if (!data.models.some(model => model.id === modelId)) throw new PluginError("INVALID_ARGUMENT", "模型配置不存在");
      data.defaultModelId = modelId;
    });
  }

  async profile(modelId: string): Promise<Record<string, unknown>> {
    const settings = await this.list();
    const model = settings.models.find(item => item.id === modelId);
    const provider = settings.providers.find(item => item.id === model?.providerId);
    if (!model || !provider) throw new PluginError("INVALID_ARGUMENT", "请先保存并选择模型配置");
    if (!provider.hasApiKey) throw new PluginError("PROVIDER_AUTH", "请在模型配置中重新填写 API Key；旧版系统加密凭据不再自动读取");
    return { id: model.id, revision: model.revision, providerId: provider.id, provider: provider.type,
      endpoint: provider.baseUrl || (provider.type === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1"),
      modelId: model.modelId, credentialRef: credentialRef(provider),
      contextWindow: model.contextWindow, ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }), temperature: model.temperature, timeoutMs: provider.timeoutMs,
      capabilities: { tools: true, structuredOutput: false, streaming: true, usage: true, tokenCounting: false },
      limits: { concurrency: model.concurrency } };
  }

  async secret(ref: string): Promise<string> {
    await this.#queue;
    const { data } = await this.#read();
    const provider = data.providers.find(item => credentialRef(item) === ref);
    if (!provider) throw new PluginError("PROVIDER_AUTH", "Provider 凭据不存在或连接地址已变化，请新建分析");
    if (!provider.apiKey) throw new PluginError("PROVIDER_AUTH", "请在模型配置中重新填写 API Key");
    return provider.apiKey;
  }
}

function providerMetadata(provider: Omit<SecurityProvider, "hasApiKey">): Omit<SecurityProvider, "hasApiKey"> {
  return { id: provider.id, name: provider.name, type: provider.type, baseUrl: provider.baseUrl, timeoutMs: provider.timeoutMs };
}

function modelMetadata(model: SecurityModel): SecurityModel {
  return { id: model.id, providerId: model.providerId, name: model.name, modelId: model.modelId, revision: model.revision,
    contextWindow: model.contextWindow, ...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }), temperature: model.temperature, concurrency: model.concurrency };
}

function credentialRef(provider: Omit<SecurityProvider, "hasApiKey">): string {
  return `provider:${provider.id}:${createHash("sha256").update(`${provider.type}\0${provider.baseUrl}`).digest("hex")}`;
}

function validate(input: SecurityModelSave): void {
  if (!input || !input.provider || !input.model) throw new PluginError("INVALID_ARGUMENT", "缺少 Provider 或模型配置");
  const p = input.provider, m = input.model;
  for (const id of [p.id, m.id, m.providerId]) if (typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,80}$/.test(id)) {
    throw new PluginError("INVALID_ARGUMENT", "配置 ID 只能包含英文字母、数字、点、下划线和短横线（最多 80 字符）");
  }
  if (m.providerId !== p.id || !["openai-compatible", "anthropic"].includes(p.type)) throw new PluginError("INVALID_ARGUMENT", "Provider 配置无效");
  for (const value of [p.name, m.name, m.modelId]) if (typeof value !== "string" || !value.trim() || value.length > 256) throw new PluginError("INVALID_ARGUMENT", "名称和 Model ID 不能为空且不能超过 256 字符");
  if (typeof p.baseUrl !== "string") throw new PluginError("INVALID_ARGUMENT", "Base URL 无效");
  if (p.baseUrl.trim()) {
    let url: URL;
    try { url = new URL(p.baseUrl.trim()); } catch { throw new PluginError("INVALID_ARGUMENT", "Base URL 必须是完整的 HTTP/HTTPS 地址"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new PluginError("INVALID_ARGUMENT", "Base URL 不能包含凭据、查询参数或片段");
  }
  if (m.maxOutputTokens !== undefined && (!Number.isSafeInteger(m.maxOutputTokens) || m.maxOutputTokens < 1 || m.maxOutputTokens >= m.contextWindow)) {
    throw new PluginError("INVALID_ARGUMENT", "最大输出应为小于上下文长度的正整数，或留空使用模型服务默认值");
  }
  for (const [name, value, min, max] of [["上下文长度", m.contextWindow, 1024, 4_000_000],
    ["并行数", m.concurrency, 1, 8], ["超时", p.timeoutMs, 5_000, 300_000]] as const) {
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new PluginError("INVALID_ARGUMENT", `${name}应为 ${min}–${max} 的整数`);
  }
  if (!Number.isFinite(m.temperature) || m.temperature < 0 || m.temperature > 2) throw new PluginError("INVALID_ARGUMENT", "Temperature 应在 0–2 之间");
  if (p.apiKey !== undefined && (typeof p.apiKey !== "string" || p.apiKey.length > 16_384)) throw new PluginError("INVALID_ARGUMENT", "API Key 无效");
}
