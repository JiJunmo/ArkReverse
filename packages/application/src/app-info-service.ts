import { readAbcHeader, loadBackendProfiles } from "@arkreverse/abckit";
import type { AppComponentV1, ComponentSourceTargetV1, PackageEvidenceV1, PackageFileV1 } from "@arkreverse/protocol";
import type { SourceUnit } from "@arkreverse/source";
import { PackageContentError, PackageFileService } from "./package-file-service.js";

export interface PackageSourceUnit { readonly artifactId: string; readonly unit: SourceUnit }
export interface PackageConfiguration {
  readonly fileId: string; readonly containerId: string; readonly path: string; readonly status: "parsed" | "raw-only" | "invalid" | "unavailable";
  readonly data: unknown; readonly message: string | null;
}
export class AppInfoService {
  constructor(readonly files: PackageFileService,
    private readonly sourceUnits: () => readonly PackageSourceUnit[] = () => []) {}

  async get(rootId?: string) {
    const roots = (await this.files.roots()).filter(root => rootId === undefined || root.rootId === rootId);
    if (rootId !== undefined && roots.length === 0) throw new PackageContentError("PACKAGE_ROOT_NOT_FOUND", "当前项目没有该原包", 404);
    const containers: string[] = roots.map(root => this.files.rootContainerId(root.rootId));
    const diagnostics: string[] = []; const configurations: PackageConfiguration[] = [];
    const modules: Awaited<ReturnType<AppInfoService["moduleSummary"]>>[] = [];
    let scopeComplete = true;
    for (let current = 0; current < containers.length; current++) {
      if (current >= 32) { scopeComplete = false; diagnostics.push("应用摘要最多展开 32 个容器；其他容器可在包目录手动浏览"); break; }
      const containerId = containers[current]!;
      try {
        let cursor: string | undefined;
        do {
          const page = await this.files.list({ containerId, recursive: true, kind: "container", limit: 500,
            ...(cursor === undefined ? {} : { cursor }) });
          for (const file of page.items) if (file.childContainerId !== null) containers.push(file.childContainerId);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && containers.length < 64);
        const page = await this.files.list({ containerId, recursive: true, kind: "configuration", limit: 500 });
        if (page.hasMore) { scopeComplete = false; diagnostics.push("配置摘要超过当前容器 500 文件预算，可从包目录继续读取"); }
        for (const file of page.items) {
          if (configurations.length >= 128) { scopeComplete = false; diagnostics.push("配置摘要超出 128 文件预算，其他文件可在包目录查看"); break; }
          const config: PackageConfiguration = await this.configuration(file.fileId, containerId, file.path);
          configurations.push(config);
          if (config.status !== "parsed") scopeComplete = false;
          if (config.status !== "parsed" || !["module.json", "config.json"].includes(file.name)) continue;
          modules.push(await this.moduleSummary(file, config.data));
        }
      } catch (error) { scopeComplete = false; diagnostics.push(`容器读取失败：${error instanceof Error ? error.message : String(error)}`); }
    }
    const routes: { path: string; containerId: string; evidence: PackageEvidenceV1; source: ComponentSourceTargetV1 }[] = [];
    for (const config of configurations) {
      if (config.status !== "parsed" || !/\/profile\/[^/]+\.json$/i.test(config.path)) continue;
      const paths = record(config.data).src; if (!Array.isArray(paths)) continue;
      const resolveSource = this.scopedSourceResolver(config.containerId);
      for (const [index, path] of paths.entries()) if (typeof path === "string") routes.push({ path, containerId: config.containerId,
        evidence: { fileId: config.fileId, jsonPointer: `/src/${index}`, value: path },
        source: await resolveSource(path) });
    }
    const state = await this.files.project.state(); const selectedRoots = new Set<string>(roots.map(root => root.artifactId));
    const parentIds = new Set(state.occurrences.filter(item => selectedRoots.has(item.artifactId)).map(item => item.occurrenceId));
    const abcs = state.occurrences.filter(item => item.parentOccurrenceId !== undefined && parentIds.has(item.parentOccurrenceId) &&
      state.artifacts[item.artifactId]?.mediaKind === "application/vnd.ark.abc");
    const profiles = await loadBackendProfiles(); const seen = new Set<string>();
    const abcProfiles: { artifactId: string; path: string; version: string | null; profileId: string | null; diagnostic: string | null }[] = [];
    for (const abc of abcs) {
      if (seen.has(abc.artifactId)) continue; seen.add(abc.artifactId);
      try {
        const header = await readAbcHeader(this.files.project.artifacts.objectPath(abc.artifactId));
        const profile = profiles.find(profile => profile.manifest.versionPolicy.analysisEpochs.some(epoch => epoch.abcVersion === header.versionText));
        abcProfiles.push({ artifactId: abc.artifactId, path: abc.sourcePath, version: header.versionText,
          profileId: profile?.manifest.id ?? null, diagnostic: profile === undefined ? "没有匹配版本配置" : null });
      } catch (error) { abcProfiles.push({ artifactId: abc.artifactId, path: abc.sourcePath, version: null, profileId: null,
        diagnostic: error instanceof Error ? error.message : String(error) }); }
    }
    return { schemaVersion: 1, kind: "app-info", roots, modules, routes, configurations, abcProfiles, scopeComplete, diagnostics };
  }

  async modulePreview(file: PackageFileV1, text: string) {
    let data: unknown;
    try { data = JSON.parse(text); }
    catch { return { module: null, message: "JSON 格式无效，可查看原文" }; }
    const module = record(data).module;
    if (module === null || typeof module !== "object" || Array.isArray(module))
      return { module: null, message: "缺少模块配置对象，可查看原文" };
    return { module: await this.moduleSummary(file, data), message: null };
  }

  private async moduleSummary(file: PackageFileV1, data: unknown) {
    const root = record(data); const module = record(root.module); const app = record(root.app);
    const mainElement = module.mainElement ?? module.mainAbility ?? null;
    const name = typeof module.name === "string" ? module.name : typeof module.moduleName === "string" ? module.moduleName : null;
    const srcEntry = typeof module.srcEntry === "string" ? module.srcEntry : null;
    const resolveSource = this.scopedSourceResolver(file.containerId);
    const components: AppComponentV1[] = [];
    for (const field of ["abilities", "extensionAbilities"] as const) {
      const values = module[field]; if (!Array.isArray(values)) continue;
      for (const [index, raw] of values.entries()) {
        const value = record(raw); const entry = typeof value.srcEntry === "string" ? value.srcEntry : null;
        const componentName = typeof value.name === "string" ? value.name : `<unnamed:${index}>`;
        components.push({ name: componentName, type: typeof value.type === "string" ? value.type : field === "abilities" ? "ability" : "extension",
          main: value.name === mainElement && typeof mainElement === "string", exported: value.exported ?? null,
          srcEntry: entry, skills: value.skills ?? null, evidence: { fileId: file.fileId, jsonPointer: `/module/${field}/${index}`, value: raw },
          source: await resolveSource(entry) });
      }
    }
    return { fileId: file.fileId, containerId: file.containerId, name, type: module.type ?? null, app, mainElement, srcEntry,
      source: await resolveSource(srcEntry), permissions: module.requestPermissions ?? module.reqPermissions ?? [],
      definedPermissions: module.definePermissions ?? [], pages: module.pages ?? module.js ?? null, components };
  }

  private scopedSourceResolver(containerId: string) {
    let sources: ReturnType<AppInfoService["sourcesInContainer"]> | undefined;
    return (entry: string | null) => this.resolveSource(entry, () => sources ??= this.sourcesInContainer(containerId));
  }

  private async configuration(fileId: string, containerId: string, path: string): Promise<PackageConfiguration> {
    try {
      const { bytes } = await this.files.read(fileId, 2 * 1024 * 1024);
      if (/\.json5$/i.test(path)) return { fileId, containerId, path, status: "raw-only", data: null, message: "JSON5 提供原文；当前不进行语义解析" };
      try { return { fileId, containerId, path, status: "parsed", data: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), message: null }; }
      catch (error) { return { fileId, containerId, path, status: "invalid", data: null, message: error instanceof Error ? error.message : String(error) }; }
    } catch (error) { return { fileId, containerId, path, status: "unavailable", data: null, message: error instanceof Error ? error.message : String(error) }; }
  }

  private async resolveSource(srcEntry: string | null, sources: () => ReturnType<AppInfoService["sourcesInContainer"]>): Promise<ComponentSourceTargetV1> {
    const unresolved = (reason: string): ComponentSourceTargetV1 => ({ status: "unresolved", candidates: [], reason });
    if (srcEntry === null) return unresolved("配置没有明确 srcEntry，不根据组件名称猜入口");
    const path = srcEntry.replace(/^\.\//, "").replace(/\.(?:ets|ts|js)$/i, "");
    if (!path || path.startsWith("/") || path.split("/").includes("..") || path.includes("\\")) return unresolved("srcEntry 不是安全的包内相对路径");
    const units = await sources();
    if (units === null) return unresolved("容器名称存在歧义，无法证明源码归属");
    const candidates = units.filter(item => item.path.endsWith(`/${path}`)).map(item => item.target);
    return { status: candidates.length === 1 ? "exact" : candidates.length > 1 ? "candidate" : "unresolved", candidates,
      reason: candidates.length === 1 ? "同容器 ABC 中存在唯一规范路径匹配" : candidates.length > 1 ? "存在多个相同路径候选，请选择" : "同容器源码目录尚无匹配路径" };
  }

  private async sourcesInContainer(containerId: string) {
    const container = await this.files.describeContainer(containerId); const state = await this.files.project.state();
    if (container.paths.some(path => path.includes("!/"))) return null;
    const parentIds = new Set(state.occurrences.filter(item => item.artifactId === container.root.artifactId).map(item => item.occurrenceId));
    const prefix = container.paths.length === 0 ? "" : container.paths.join("!/") + "!/";
    const artifacts = new Set<string>(state.occurrences.filter(item => item.parentOccurrenceId !== undefined && parentIds.has(item.parentOccurrenceId) &&
      item.sourcePath.startsWith(prefix) && !item.sourcePath.slice(prefix.length).includes("!/")).map(item => item.artifactId));
    return this.sourceUnits().filter(item => artifacts.has(item.artifactId)).map(({ unit }) => ({
      path: `/${unit.logicalPath.replace(/\.(?:ets|ts|js)$/i, "")}`,
      target: { sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath },
    }));
  }
}
function record(value: unknown): Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
