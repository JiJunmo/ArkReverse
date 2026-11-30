import { parseResourceIndex } from "@arkreverse/ingest";
import { inspectResourceReferences } from "@arkreverse/printer";
import type { PackageFileV1, ResourceEntryV1, ResourceIndexV1, SourceResultV1 } from "@arkreverse/protocol";
import { AppInfoService } from "./app-info-service.js";
import { PackageContentError, PackageFileService } from "./package-file-service.js";
import { jsonValueAtPointer } from "./package-json.js";
import { queryIdentity, readQueryCursor, writeQueryCursor } from "./query-cursor.js";

interface ResourceIndexFile { readonly file: PackageFileV1; readonly parsed: ResourceIndexV1; readonly containerName: string }
interface Declaration { readonly namespace: string; readonly type: string; readonly name: string; readonly id: number | null }
export class PackageResourceService {
  private readonly cache = new Map<string, ResourceIndexV1>();
  constructor(readonly files: PackageFileService, readonly appInfo = new AppInfoService(files)) {}

  async indexes(rootId?: string, containerId?: string) {
    const roots = containerId === undefined ? (await this.files.roots()).filter(root => rootId === undefined || root.rootId === rootId) : [];
    if (containerId === undefined && rootId !== undefined && roots.length === 0)
      throw new PackageContentError("PACKAGE_ROOT_NOT_FOUND", "当前项目没有该原包", 404);
    const containers = containerId === undefined ? roots.map(root => this.files.rootContainerId(root.rootId)) : [containerId];
    const indexes: ResourceIndexFile[] = []; const diagnostics: string[] = [];
    let scopeComplete = true, totalBytes = 0;
    for (let current = 0; current < containers.length; current++) {
      if (current >= 32) { scopeComplete = false; diagnostics.push("资源扫描最多展开 32 个容器"); break; }
      const currentId = containers[current]!;
      try {
        if (containerId === undefined) {
          const children = await this.files.list({ containerId: currentId, kind: "container", recursive: true, limit: 500 });
          for (const item of children.items) if (item.childContainerId !== null) containers.push(item.childContainerId);
          if (children.hasMore) { scopeComplete = false; diagnostics.push("容器清单超出摘要预算"); }
        }
        const page = await this.files.list({ containerId: currentId, kind: "resource-index", recursive: true, limit: 500 });
        if (page.hasMore) scopeComplete = false;
        for (const file of page.items) {
          totalBytes += file.size ?? 0;
          if (totalBytes > 32 * 1024 * 1024 || indexes.length >= 64) { scopeComplete = false; diagnostics.push("资源表超出合计 32 MiB / 64 表预算"); break; }
          let parsed = this.cache.get(file.fileId);
          if (parsed === undefined) {
            try { parsed = parseResourceIndex((await this.files.read(file.fileId, 16 * 1024 * 1024)).bytes); }
            catch (error) { parsed = { format: "unknown", version: "", status: "invalid", entries: [], diagnostics: [error instanceof Error ? error.message : String(error)] }; }
            this.cache.set(file.fileId, parsed); while (this.cache.size > 2) this.cache.delete(this.cache.keys().next().value!);
          }
          if (parsed.status !== "decoded" || parsed.entries.some(entry => entry.values.some(value => value.status !== "decoded"))) scopeComplete = false;
          indexes.push({ file, parsed, containerName: page.container.name });
        }
      } catch (error) { scopeComplete = false; diagnostics.push(error instanceof Error ? error.message : String(error)); }
    }
    return { indexes, scopeComplete, diagnostics };
  }

  async list(input: { readonly rootId?: string; readonly indexFileId?: string; readonly query?: string; readonly type?: string;
    readonly qualifier?: string; readonly cursor?: string; readonly limit?: number } = {}) {
    const inventory = await this.indexes(input.rootId); const rows: { index: ResourceIndexFile; entry: ResourceEntryV1; valueIndex: number }[] = [];
    const qualifiers = new Set<string>();
    for (const index of inventory.indexes) for (const entry of index.parsed.entries) for (const [valueIndex, value] of entry.values.entries()) {
      const labels = value.qualifiers.length === 0 ? ["base"] : value.qualifiers.map(item => item.label); labels.forEach(label => qualifiers.add(label));
      if (input.indexFileId !== undefined && input.indexFileId !== index.file.fileId || input.type !== undefined && input.type !== entry.type ||
          input.qualifier !== undefined && !labels.includes(input.qualifier)) continue;
      const query = input.query?.toLocaleLowerCase();
      if (query !== undefined && ![entry.name, entry.hexId, String(entry.id), value.value ?? ""].some(text => text.toLocaleLowerCase().includes(query))) continue;
      rows.push({ index, entry, valueIndex });
    }
    const queryId = queryIdentity({ project: this.files.project.manifest.projectId, operation: "resources", root: input.rootId ?? null,
      index: input.indexFileId ?? null, query: input.query ?? null, type: input.type ?? null, qualifier: input.qualifier ?? null });
    const revision = queryIdentity(inventory.indexes.map(index => index.file.fileId));
    const { offset } = readQueryCursor(input.cursor, queryId, revision); const limit = input.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new PackageContentError("INVALID_LIMIT", "资源页大小必须为 1–500");
    const items = await Promise.all(rows.slice(offset, offset + limit).map(async ({ index, entry, valueIndex }) => ({
      resourceKey: resourceKey(index.file.fileId, entry.id), indexFileId: index.file.fileId, containerId: index.file.containerId,
      id: entry.id, hexId: entry.hexId, name: entry.name, type: entry.type, typeCode: entry.typeCode, valueIndex,
      ...entry.values[valueIndex]!, mediaFiles: await this.mediaFiles(index.file, entry, valueIndex),
    })));
    const hasMore = offset + items.length < rows.length;
    return { schemaVersion: 1, kind: "query-page", queryId, snapshotRevision: revision, items, returned: items.length, total: rows.length,
      nextCursor: hasMore ? writeQueryCursor(queryId, revision, 0, offset + items.length) : null, hasMore, truncated: false,
      truncationReason: null, scopeComplete: inventory.scopeComplete, diagnostics: inventory.diagnostics,
      qualifiers: [...qualifiers].sort(), indexes: inventory.indexes.map(index => ({ file: index.file, containerName: index.containerName, format: index.parsed.format,
        version: index.parsed.version, status: index.parsed.status, resourceCount: index.parsed.entries.length, diagnostics: index.parsed.diagnostics })) };
  }

  async get(key: string) {
    let target: { indexFileId: string; id: number };
    try { if (!key.startsWith("pr1.") || key.length > 4096) throw new Error(); target = JSON.parse(Buffer.from(key.slice(4), "base64url").toString());
      if (typeof target.indexFileId !== "string" || !Number.isSafeInteger(target.id) || target.id < 0 || target.id > 0xffffffff) throw new Error(); }
    catch { throw new PackageContentError("INVALID_RESOURCE_KEY", "资源身份无效"); }
    const file = (await this.files.entry(target.indexFileId)).file;
    const parsed = parseResourceIndex((await this.files.read(file.fileId, 16 * 1024 * 1024)).bytes);
    const entry = parsed.entries.find(entry => entry.id === target.id);
    if (entry === undefined) throw new PackageContentError("RESOURCE_NOT_FOUND", "当前资源表没有该 ID", 404);
    return { resourceKey: key, indexFileId: file.fileId, containerId: file.containerId, ...entry,
      values: await Promise.all(entry.values.map(async (value, index) => ({ ...value, mediaFiles: await this.mediaFiles(file, entry, index) }))) };
  }

  async configurationReferences(rootId?: string) {
    const info = await this.appInfo.get(rootId); const inventory = await this.indexes(rootId);
    const references: { fileId: string; jsonPointer: string; declaration: string; resolution: ReturnType<typeof resolveDeclaration> }[] = [];
    let truncated = false;
    for (const config of info.configurations.filter(config => config.status === "parsed")) {
      const walk = (value: unknown, pointer: string, depth: number) => {
        if (depth > 64 || references.length >= 10000) { truncated = true; return; }
        if (typeof value === "string") {
          const declaration = parseDeclaration(value);
          if (declaration !== null) references.push({ fileId: config.fileId, jsonPointer: pointer, declaration: value,
            resolution: resolveDeclaration(declaration, inventory.indexes.filter(index => index.file.containerId === config.containerId)) });
        } else if (value !== null && typeof value === "object") for (const [key, child] of Object.entries(value))
          walk(child, `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, depth + 1);
      };
      walk(config.data, "", 0);
    }
    return { items: references, returned: references.length, truncated, scopeComplete: info.scopeComplete && inventory.scopeComplete && !truncated };
  }

  async configurationReference(fileId: string, pointer: string) {
    const preview = await this.files.preview(fileId);
    let value: unknown;
    if (preview.file.kind === "configuration" && preview.status === "text" && preview.text !== null) {
      try { value = jsonValueAtPointer(JSON.parse(preview.text), pointer); }
      catch { /* Invalid configuration has no structured resource references. */ }
    }
    const declaration = typeof value === "string" ? parseDeclaration(value) : null;
    if (declaration === null) throw new PackageContentError("PACKAGE_RESOURCE_REFERENCE_NOT_FOUND", "此字段没有可识别的资源引用", 404);
    const inventory = declaration.namespace === "sys" ? { indexes: [], scopeComplete: true } :
      await this.indexes(undefined, preview.file.containerId);
    const resolution = resolveDeclaration(declaration, inventory.indexes);
    // An incomplete inventory cannot establish a unique match.
    if (!inventory.scopeComplete) return { ...resolution, status: resolution.targets.length ? "candidate" : "unresolved",
      reason: "当前容器资源表未完整解析" };
    return resolution;
  }

  async sourceReferences(view: SourceResultV1) {
    const inventory = await this.indexes(); const ownership = await this.files.containersForArtifact(view.identity.artifactId);
    const localContainers = new Set(ownership.containerIds);
    const indexes = inventory.indexes.filter(index => localContainers.has(index.file.containerId));
    const items = await Promise.all(inspectResourceReferences(view.text).map(async reference => {
      const declaration = parseDeclaration(reference.declaration);
      const fn = view.functions.find(fn => fn.bodyRange !== null && fn.bodyRange.start <= reference.start && fn.bodyRange.end >= reference.end);
      if (reference.kind === "rawfile-call") {
        const safe = reference.declaration !== "" && !reference.declaration.startsWith("/") && !reference.declaration.includes("\\") &&
          !reference.declaration.split("/").includes("..");
        const files = safe ? (await Promise.all([...localContainers].map(container => this.files.matchingFiles(container,
          [`resources/rawfile/${reference.declaration}`])))).flat() : [];
        return { ...reference, sourceId: view.sourceId, functionEntityKey: fn?.entityKey ?? null, certainty: "candidate",
          resolution: { status: files.length === 1 ? "exact" : files.length > 1 ? "candidate" : "unresolved", targets: [], files,
            reason: files.length ? "明确 rawfile 调用在同容器中的路径匹配" : "未找到可验证的同容器 rawfile 文件" } };
      }
      return { ...reference, sourceId: view.sourceId, functionEntityKey: fn?.entityKey ?? null, certainty: "candidate",
        resolution: declaration === null ? { status: "unresolved", targets: [], reason: "未识别的资源声明" }
          : resolveDeclaration({ ...declaration, id: reference.resourceId ?? declaration.id }, indexes) };
    }));
    return { sourceId: view.sourceId, items, returned: items.length, truncated: items.length >= 10000,
      scopeComplete: inventory.scopeComplete && ownership.scopeComplete && items.length < 10000, evidence: "generated-source-syntax",
      bytecodeReferencesComplete: false, note: "仅关联明确资源调用和资源对象；普通整数/字符串不关联，当前不宣称精确字节码资源引用。" };
  }

  private async mediaFiles(file: PackageFileV1, entry: ResourceEntryV1, index: number) {
    if (!["media", "profile", "svg"].includes(entry.type)) return [];
    const path = entry.values[index]?.value;
    if (path === null || path === undefined || path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) return [];
    const candidates = [path]; const start = path.indexOf("/resources/"); if (start >= 0) candidates.push(path.slice(start + 1));
    return this.files.matchingFiles(file.containerId, candidates);
  }
}

function resourceKey(indexFileId: string, id: number): string { return `pr1.${Buffer.from(JSON.stringify({ indexFileId, id })).toString("base64url")}`; }
function parseDeclaration(text: string): Declaration | null {
  const config = /^\$([a-z]+):([^\s]+)$/i.exec(text); const code = /^(app|sys)\.([a-z]+)\.([^\s]+)$/i.exec(text);
  const type = config?.[1] ?? code?.[2], name = config?.[2] ?? code?.[3]; if (type === undefined || name === undefined) return null;
  return { namespace: code?.[1] ?? "app", type, name, id: /^\d+$/.test(name) ? Number(name) : null };
}
function resolveDeclaration(declaration: Declaration, indexes: readonly ResourceIndexFile[]) {
  if (declaration.namespace === "sys") return { status: "external", targets: [], reason: "系统资源不属于应用资源表" };
  const targets = indexes.flatMap(index => index.parsed.entries.filter(entry => entry.type === declaration.type &&
    (declaration.id === null ? entry.name === declaration.name : entry.id === declaration.id && (/^\d+$/.test(declaration.name) || entry.name === declaration.name)))
    .map(entry => ({ resourceKey: resourceKey(index.file.fileId, entry.id), id: entry.id, type: entry.type, name: entry.name, indexFileId: index.file.fileId })));
  return { status: targets.length === 1 ? "exact" : targets.length > 1 ? "candidate" : "unresolved", targets,
    reason: targets.length === 1 ? "同容器资源表中的唯一类型/名称或 ID 匹配" : targets.length > 1 ? "多个资源表匹配，保留所有候选" : "没有可验证的本地资源匹配" };
}
