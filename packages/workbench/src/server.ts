import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnnotationError, AnnotationService, HeadlessProjectSession, PROJECT_ANALYSIS_STAGES, ProjectExportService,
  ProjectQueryError, ProjectQueryService, ProjectService,
  PackageFileService, PackageResourceService, AppInfoService, PackageContentError, imageMime, jsonLocation,
  SourceSearchTaskService, NavigationError, ProjectCleanupService, ProjectCleanupError, ProjectImportError,
  verifyProjectExport, verifyStreamingSourceExport, type ProjectAnalysisStageName,
  type ProjectExportContents, type StreamingSourceExportVerification } from "@arkreverse/application";
import { ApiAssetService, scopeRevision } from "@arkreverse/api-assets";
import type { EntityQueryResult, IndexService } from "@arkreverse/index";
import { AnalysisCatalog, CatalogError } from "./catalog.js";
import { HeadlessWorkbenchCatalog } from "./headless-catalog.js";
import { LightweightWorkbenchTaskManager } from "./lightweight-task-manager.js";
import type { WorkbenchView } from "./model.js";
import { WorkbenchTaskError } from "./task-manager.js";
import { createWorkbenchPluginHost, type WorkbenchPluginHost, type WorkbenchPluginSnapshot } from "./plugin-router.js";

export interface WorkbenchServerOptions {
  readonly analysesRoot: string;
  readonly projectRoot?: string;
  readonly host?: string;
  readonly port?: number;
  readonly webRoot?: string;
  readonly pluginWebRoot?: string;
  readonly apiAssetsWebRoot?: string;
  readonly apiAssetsWorker?: string;
  readonly apiAssetsStateRoot?: string;
}

export interface RunningWorkbench {
  readonly server: Server;
  readonly url: string;
  readonly pluginHost: WorkbenchPluginHost | null;
  close(): Promise<void>;
}

const VIEWS = new Set<WorkbenchView>(["source", "runtime", "bytecode", "cfg", "ir", "details"]);
const MIME = new Map([[".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".svg", "image/svg+xml"]]);

export async function startWorkbenchServer(options: WorkbenchServerOptions): Promise<RunningWorkbench> {
  const shutdown = new AbortController();
  let project: ProjectService | null = null; let index: IndexService | null = null;
  let queries: ProjectQueryService | null = null;
  if (options.projectRoot !== undefined) {
    project = await ProjectService.openForAnalysis(options.projectRoot);
    try { index = await project.openIndex(); queries = new ProjectQueryService(project, index); }
    catch (error) { await project.close(); throw error; }
  }
  const openHeadless = project === null || index === null ? null : () => HeadlessProjectSession.attach(project!, index!);
  const headless = openHeadless === null ? null : new HeadlessWorkbenchCatalog(openHeadless);
  const catalog = new AnalysisCatalog({ analysesRoot: options.analysesRoot,
    ...(headless === null ? {} : { headless }) });
  await catalog.refresh();
  const taskManager = project === null || index === null ? null :
    new LightweightWorkbenchTaskManager(project,
      resolve(process.env.ARKREVERSE_RAW_INSPECTOR ??
        (process.platform === "win32" ? "build/dev/native/arkr-raw-inspect.exe" : "build/dev/native/arkr-raw-inspect")),
      async () => catalog.refresh());
  const annotations = index === null ? null : new AnnotationService(index,
    entityKey => headless?.queryEntity(entityKey) ?? null);
  const sourceSearch = headless === null ? null : new SourceSearchTaskService((query, full, signal, progress) =>
    headless.searchSource(query, full, signal, progress));
  const packageFiles = project === null ? null : new PackageFileService(project);
  const appInfo = packageFiles === null ? null : new AppInfoService(packageFiles, () => headless?.packageSourceDirectory() ?? []);
  const packageResources = packageFiles === null || appInfo === null ? null : new PackageResourceService(packageFiles, appInfo);
  const mutationToken = taskManager === null ? null : randomBytes(32).toString("base64url");
  const cleanup = project === null || index === null ? null : new ProjectCleanupService(project, index);
  const webRoot = resolve(options.webRoot ?? fileURLToPath(new URL("../../web", import.meta.url)));
  const pluginHost = project === null ? null : createWorkbenchPluginHost({
    projectHandle: project.manifest.projectId,
    attachmentEpoch: randomUUID(),
    snapshotId: pluginSnapshotId(headless?.projectSnapshot() ?? null),
    services: { appInfo, catalog: headless, resources: packageResources, packageFiles },
  });
  const apiAssets = project === null || index === null ? null : new ApiAssetService({
    projectRoot: project.root,
    database: join(options.apiAssetsStateRoot ?? join(project.root, ".arkreverse"), "api-assets",
      createHash("sha256").update(project.manifest.projectId).digest("hex") + ".sqlite"),
    scope: () => {
      const snapshot = headless?.projectSnapshot();
      if (!snapshot) return null;
      const revision = index!.readSnapshot(() => scopeRevision(snapshot.baselines, key => index!.baseline(key)));
      return revision === null ? null : { projectId: snapshot.projectId, baselines: snapshot.baselines, revision };
    },
    ...(options.apiAssetsWorker === undefined ? {} : { entry: options.apiAssetsWorker }),
    ...(process.env.ARKREVERSE_RAW_INSPECTOR === undefined ? {} : { workerPath: process.env.ARKREVERSE_RAW_INSPECTOR }),
  });
  const server = createServer(async (request, response) => {
    try {
      setSecurityHeaders(response);
      const url = new URL(request.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] === "api" && parts[1] === "api-assets" && parts.length === 3) {
        const command = parts[2];
        if (command === "status" && request.method === "GET")
          return json(response, 200, apiAssets?.status() ?? { ready: false, analysisKey: null, projectId: null, run: null });
        if (apiAssets === null) throw new CatalogError(409, "PROJECT_REQUIRED", "请先打开项目");
        if (request.method === "GET" && command === "history") return json(response, 200, { runs: apiAssets.history() });
        if (request.method === "GET" && (command === "list" || command === "report")) {
          const historyKey = url.searchParams.get("run") ?? undefined;
          if (historyKey === undefined && !apiAssets.status().ready) throw new CatalogError(409, "INDEX_NOT_READY", "项目索引尚未就绪");
          const kind = url.searchParams.get("kind") ?? "request";
          if (kind !== "request" && kind !== "configuration")
            throw new CatalogError(400, "INVALID_ARGUMENT", "无效的资产类型");
          try {
            if (command === "report") return json(response, 200, apiAssets.report(historyKey));
            return json(response, 200, apiAssets.list(kind, (url.searchParams.get("q") ?? "").slice(0, 2048),
              url.searchParams.get("cursor"), 60, historyKey));
          } catch (error) { throw new CatalogError(409, "API_ASSETS_QUERY", error instanceof Error ? error.message : String(error)); }
        }
        if (request.method === "POST" && (command === "start" || command === "resume" || command === "pause")) {
          requireMutationToken(request, mutationToken ?? "");
          await readJsonRequest(request);
          try {
            return json(response, 200, command === "pause" ? apiAssets.pause() : apiAssets.start(command === "resume"));
          } catch (error) { throw new CatalogError(409, "API_ASSETS_SCAN", error instanceof Error ? error.message : String(error)); }
        }
        throw new CatalogError(404, "API_NOT_FOUND", "API 资产接口不存在");
      }
      if (parts[0] === "api" && parts[1] === "cleanup") {
        if (cleanup === null || project === null || mutationToken === null) throw new CatalogError(409, "PROJECT_REQUIRED", "请先打开正式项目");
        if (request.method === "GET" && parts[2] === "history") return json(response, 200, { items: await project.runs() });
        if (request.method !== "POST") throw new CatalogError(405, "METHOD_NOT_ALLOWED", "清理操作需要 POST");
        if (project.readOnly) throw new CatalogError(403, "PROJECT_READ_ONLY", "当前项目仅允许只读浏览，不能执行清理");
        requireMutationToken(request, mutationToken);
        if ((await taskManager!.list()).activeTaskId !== null || sourceSearch?.busy || apiAssets?.busy) throw new CatalogError(409, "PROJECT_BUSY", "请先结束或取消分析/搜索任务");
        const body = await readJsonRequest(request);
        if (parts[2] === "preview") {
          const scope = body.scope ?? "unreferenced";
          if (scope !== "unreferenced" && scope !== "analysis") throw new CatalogError(400, "INVALID_SCOPE", "清理范围无效");
          const analysisId = optionalBodyString(body, "analysisId");
          return json(response, 200, await cleanup.preview({ scope, ...(analysisId === undefined ? {} : { analysisId }) }));
        }
        if (parts[2] === "execute") return json(response, 200, await cleanup.execute(stringBody(body, "planId"), stringBody(body, "digest")));
        throw new CatalogError(404, "NOT_FOUND", "清理接口不存在");
      }
      if (parts[0] === "api" && parts[1] === "source-search") {
        if (sourceSearch === null) throw new CatalogError(409, "SOURCE_SEARCH_UNAVAILABLE", "请打开按需项目");
        if (request.method === "POST") {
          requireMutationToken(request, mutationToken ?? ""); const body = await readJsonRequest(request);
          try {
            if (parts.length === 3 && parts[2] === "start") {
              if (body.scope !== "cached" && body.scope !== "full") throw new Error("需要指定 cached 或 full 搜索范围");
              return json(response, 202, sourceSearch.start(stringBody(body, "query"), body.scope));
            }
            if (parts.length === 4 && parts[3] === "cancel") return json(response, 200, sourceSearch.cancel(parts[2]!));
          } catch (error) { throw new CatalogError(400, "SOURCE_SEARCH_REQUEST", error instanceof Error ? error.message : String(error)); }
        }
        if (request.method === "GET" && parts.length === 3) {
          try { return json(response, 200, sourceSearch.get(parts[2]!)); }
          catch { throw new CatalogError(404, "SOURCE_SEARCH_NOT_FOUND", "源码搜索任务不存在或已淘汰"); }
        }
        throw new CatalogError(404, "API_NOT_FOUND", "源码搜索接口不存在");
      }
      if (request.method === "GET" && parts[0] === "api" && parts[1] === "navigation" &&
          parts.length === 3 && (parts[2] === "resolve" || parts[2] === "locate")) {
        if (headless === null) throw new CatalogError(409, "NAVIGATION_UNAVAILABLE", "请打开按需项目");
        const navigation = headless.navigation(); const mode = optionalParameter(url, "mode") ?? "readable-js";
        if (mode !== "readable-js" && mode !== "low-level-js") throw new CatalogError(400, "INVALID_MODE", "源码模式无效");
        if (parts[2] === "resolve") return json(response, 200, await navigation.resolve({
          sourceUnitKey: requiredParameter(url, "file"), sourceId: requiredParameter(url, "sourceId"), mode,
          offset: Number(requiredParameter(url, "offset")) }));
        if (parts[2] === "locate") return json(response, 200, { targets: await navigation.locate(requiredParameter(url, "entity"), mode, optionalParameter(url, "pc")) });
      }
      if (request.method === "GET" && parts[0] === "api" && (parts[1] === "package" || parts[1] === "app-info" || parts[1] === "resources")) {
        if (packageFiles === null || appInfo === null || packageResources === null)
          throw new PackageContentError("PACKAGE_PROJECT_REQUIRED", "请先打开保存原包的项目", 409);
        if (url.pathname === "/api/package/roots") return json(response, 200, { roots: await packageFiles.roots() });
        if (url.pathname === "/api/package/files") {
          const rootId = optionalParameter(url, "root"); const containerId = optionalParameter(url, "container") ??
            (rootId === undefined ? undefined : packageFiles.rootContainerId(rootId));
          if (containerId === undefined) throw new PackageContentError("PACKAGE_CONTAINER_REQUIRED", "请选择原包");
          return json(response, 200, await packageFiles.list({ containerId, limit: queryLimit(url),
            prefix: url.searchParams.get("prefix") ?? "", recursive: url.searchParams.get("recursive") === "1",
            ...(url.searchParams.has("q") ? { query: url.searchParams.get("q")! } : {}),
            ...(url.searchParams.has("kind") ? { kind: url.searchParams.get("kind")! } : {}),
            ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}) }));
        }
        if (parts[1] === "package" && parts[2] === "files" && parts.length === 5) {
          if (parts[4] === "preview") {
            const preview = await packageFiles.preview(parts[3]!);
            return json(response, 200, preview.file.name === "module.json" && preview.status === "text" && preview.text !== null ?
              { ...preview, manifest: await appInfo.modulePreview(preview.file, preview.text) } : preview);
          }
          if (parts[4] === "json-location" || parts[4] === "resource-reference") {
            const pointer = url.searchParams.get("pointer");
            if (pointer === null) throw new PackageContentError("INVALID_JSON_POINTER", "需要指定配置字段路径");
            if (parts[4] === "resource-reference")
              return json(response, 200, await packageResources.configurationReference(parts[3]!, pointer));
            const preview = await packageFiles.preview(parts[3]!);
            return json(response, 200, { range: preview.status === "text" && preview.language === "json" && preview.text !== null ?
              jsonLocation(preview.text, pointer) : null });
          }
          if (["image", "content"].includes(parts[4]!)) {
            const value = await packageFiles.read(parts[3]!, parts[4] === "image" ? 2 * 1024 * 1024 : undefined);
            const mime = parts[4] === "image" ? imageMime(value.bytes) : "application/octet-stream";
            if (mime === null) throw new PackageContentError("PACKAGE_IMAGE_UNSUPPORTED", "当前文件不是支持的图片", 415);
            response.writeHead(200, { "content-type": mime, "content-length": value.bytes.length,
              "content-disposition": parts[4] === "image" ? "inline" : `attachment; filename*=UTF-8''${encodeURIComponent(value.file.name)}`,
              "etag": `"${value.contentHash}"`, "cache-control": "private, max-age=3600" });
            response.end(value.bytes); return;
          }
        }
        if (url.pathname === "/api/app-info") return json(response, 200, await appInfo.get(optionalParameter(url, "root")));
        if (url.pathname === "/api/resources") return json(response, 200, await packageResources.list({ limit: queryLimit(url),
          ...(url.searchParams.has("root") ? { rootId: url.searchParams.get("root")! } : {}),
          ...(url.searchParams.has("index") ? { indexFileId: url.searchParams.get("index")! } : {}),
          ...(url.searchParams.has("q") ? { query: url.searchParams.get("q")! } : {}),
          ...(url.searchParams.has("type") ? { type: url.searchParams.get("type")! } : {}),
          ...(url.searchParams.has("qualifier") ? { qualifier: url.searchParams.get("qualifier")! } : {}),
          ...(url.searchParams.has("cursor") ? { cursor: url.searchParams.get("cursor")! } : {}) }));
        if (url.pathname === "/api/resources/references") return json(response, 200, await packageResources.configurationReferences(optionalParameter(url, "root")));
        if (url.pathname === "/api/resources/source-references") {
          if (headless === null) throw new PackageContentError("SOURCE_UNAVAILABLE", "当前没有按需源码目录", 409);
          const view = await headless.sourceResult(requiredParameter(url, "file"), annotations?.renameMap());
          if (view.sourceId !== requiredParameter(url, "sourceId")) throw new PackageContentError("STALE_SOURCE", "源码版本已变化，请重新读取", 409);
          return json(response, 200, await packageResources.sourceReferences(view));
        }
        if (parts[1] === "resources" && parts.length === 3) return json(response, 200, await packageResources.get(parts[2]!));
        throw new PackageContentError("PACKAGE_API_NOT_FOUND", "没有该包内容接口", 404);
      }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "tasks") {
        if (taskManager === null || mutationToken === null) throw new CatalogError(409, "TASK_CONTROL_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再管理分析任务");
        requireMutationToken(request, mutationToken);
        if (parts[2] === "import" && parts.length === 3) {
          const body = await readJsonRequest(request);
          const inputPaths = Array.isArray(body.inputPaths)
            ? body.inputPaths.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
            : undefined;
          const inputPath = inputPaths && inputPaths.length > 0 ? inputPaths[0]! : stringBody(body, "inputPath");
          const append = body.append === true;
          const throughStage = optionalTaskStage(body.throughStage); const storageMode = optionalStorageMode(body.storageMode);
          return json(response, 202, { task: await taskManager.import({ inputPath,
            ...(inputPaths && inputPaths.length > 0 ? { inputPaths } : {}),
            ...(append ? { append: true } : {}),
            ...(throughStage === undefined ? {} : { throughStage }),
            ...(storageMode === undefined ? {} : { storageMode }) }) });
        }
        if (parts.length === 4 && parts[3] === "resume") {
          const body = await readJsonRequest(request); const throughStage = optionalTaskStage(body.throughStage);
          const storageMode = optionalStorageMode(body.storageMode);
          return json(response, 202, { task: await taskManager.resume(parts[2]!, throughStage, storageMode) });
        }
        if (parts.length === 4 && parts[3] === "cancel") {
          await readJsonRequest(request);
          return json(response, 200, await taskManager.cancel(parts[2]!));
        }
        throw new CatalogError(404, "API_NOT_FOUND", "任务接口不存在");
      }
      if (parts[0] === "api" && parts[1] === "project" && parts[2] === "packages") {
        if (project === null) throw new CatalogError(409, "PROJECT_REQUIRED", "请先打开 .arkr 项目");
        if (request.method === "GET" && parts.length === 3) {
          return json(response, 200, { packages: headless?.listPackages() ?? [] });
        }
        if (request.method === "POST" && parts[3] === "remove" && parts.length === 4) {
          if (taskManager === null || mutationToken === null) throw new CatalogError(409, "TASK_CONTROL_UNAVAILABLE", "当前项目不可修改");
          requireMutationToken(request, mutationToken);
          const body = await readJsonRequest(request);
          const rootArtifactId = stringBody(body, "rootArtifactId");
          await taskManager.removePackage(rootArtifactId);
          return json(response, 200, { removed: true, packages: headless?.listPackages() ?? [] });
        }
        throw new CatalogError(404, "API_NOT_FOUND", "项目包接口不存在");
      }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "exports") {
        if (project === null || mutationToken === null)
          throw new CatalogError(409, "EXPORT_UNAVAILABLE", "请使用 --project 打开 .arkr 项目后再导出");
        requireMutationToken(request, mutationToken);
        const body = await readJsonRequest(request);
        if (parts.length === 3 && parts[2] === "verify") {
          const outputPath = stringBody(body, "outputPath");
          return json(response, 200, await verifyAnyExport(outputPath));
        }
        if (parts.length !== 2) throw new CatalogError(404, "API_NOT_FOUND", "导出接口不存在");
        const pipelineId = optionalBodyString(body, "pipelineId");
        const contents = exportContents(body.contents);
        const outputPath = optionalBodyString(body, "outputPath") ?? defaultExportPath(project.root, pipelineId);
        try {
          if (headless?.hasProject(project.manifest.projectId) === true && openHeadless !== null) {
            if (contents === "analysis") throw new Error("按需项目不保存完整中间分析层，只能导出最终源码和紧凑元数据");
            const session = await openHeadless();
            const overlays = sourceUnitOverlays(session, annotations?.renameMap() ?? new Map());
            const signal = requestAbortSignal(request, response, shutdown.signal);
            const result = await session.exportSources({ destination: outputPath, concurrency: 1, signal,
              schedule: headless.bulkSchedule(signal),
              resume: false, nameOverlaysBySourceUnit: overlays });
            const verification = await verifyStreamingSourceExport(result.destination);
            return json(response, 201, { outputDirectory: result.destination, snapshotId: result.exportId,
              contents: "source", files: verification.checkedFiles, byteSize: verification.checkedBytes,
              quality: { modules: session.summary.artifacts, sourceFiles: result.completedUnits, ...result.coverage },
              verification: compatibilityVerification(verification) });
          }
          const result = await new ProjectExportService(project).export({ outputDirectory: outputPath, contents,
            ...(pipelineId === undefined ? {} : { pipelineId }) });
          const verification = await verifyProjectExport(result.outputDirectory);
          return json(response, 201, { outputDirectory: result.outputDirectory,
            snapshotId: result.manifest.snapshotId, contents: result.manifest.contents,
            files: result.manifest.files.length, byteSize: result.byteSize,
            quality: result.manifest.quality, verification });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new CatalogError(message.startsWith("Export destination already exists:") ? 409 : 400,
            "EXPORT_FAILED", message);
        }
      }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "annotations") {
        if (annotations === null || mutationToken === null)
          throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE", "请使用 --project 打开 .arkr 项目后再编辑批注");
        requireMutationToken(request, mutationToken); const body = await readJsonRequest(request);
        const entityKey = stringBody(body, "entityKey");
        if (parts.length === 2) return json(response, 200, annotations.set({ entityKey,
          kind: annotationKind(body.kind), value: stringBody(body, "value") }));
        if (parts.length === 3 && parts[2] === "clear")
          return json(response, 200, annotations.clear(entityKey, annotationKind(body.kind)));
        if (parts.length === 3 && parts[2] === "undo")
          return json(response, 200, annotations.undo(entityKey, optionalAnnotationKind(body.kind)));
        throw new CatalogError(404, "API_NOT_FOUND", "批注接口不存在");
      }
      if (request.method !== "GET") return json(response, 405,
        { error: { code: "METHOD_NOT_ALLOWED", message: "该接口不支持此请求方式" } });
      if (url.pathname === "/api/projects") {
        if (url.searchParams.get("refresh") === "1") await catalog.refresh();
        return json(response, 200, { projects: catalog.listProjects() });
      }
      if (url.pathname === "/api/capabilities") return json(response, 200, {
        projectQueries: queries !== null, taskControl: taskManager !== null && project?.readOnly !== true, exportControl: project !== null,
        annotationControl: annotations !== null && project?.readOnly !== true, packageContent: packageFiles !== null,
        sourceNavigation: headless !== null, sourceSearch: sourceSearch !== null,
        projectId: project?.manifest.projectId ?? null, mutationToken,
      });
      if (url.pathname === "/api/exports/plan") {
        if (project === null) throw new CatalogError(409, "EXPORT_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再预估导出");
        const pipelineId = optionalParameter(url, "pipeline");
        const contents = exportContents(url.searchParams.get("contents"));
        if (headless?.hasProject(project.manifest.projectId) === true && openHeadless !== null) {
          if (contents === "analysis") throw new CatalogError(400, "EXPORT_CONTENTS_UNAVAILABLE",
            "按需项目不保存完整中间分析层，只能导出最终源码和紧凑元数据");
          const session = await openHeadless(); const units = session.sourceUnits();
          const bytecodeBytes = units.flatMap(unit => [...unit.classes.flatMap(item =>
            [item.constructor, ...item.methods]), ...unit.functions, ...unit.internalFunctions])
            .reduce((sum, fn) => sum + BigInt(fn.totalCodeBytes), 0n);
          const estimate = bytecodeBytes * 5n + BigInt(units.length) * 1024n;
          const estimatedBytes = Number(estimate > BigInt(Number.MAX_SAFE_INTEGER)
            ? BigInt(Number.MAX_SAFE_INTEGER) : estimate);
          const coverage = await session.sourceCoverage();
          return json(response, 200, { schemaVersion: 1, kind: "arkreverse-export-plan",
            pipelineId: project.manifest.projectId, pipelineState: "ready", contents: "source",
            estimatedFiles: units.length * 2 + 3, estimatedBytes,
            quality: { modules: session.summary.artifacts, sourceFiles: units.length,
              functions: session.summary.functions, emittedFunctions: coverage.counts.generated,
              unsupportedFunctions: coverage.counts.unsupported, failedFunctions: coverage.counts.failed,
              operations: 0, representedOperations: 0 }, missing: [] });
        }
        return json(response, 200, await new ProjectExportService(project).plan({ contents,
          ...(pipelineId === undefined ? {} : { pipelineId }) }));
      }
      if (url.pathname === "/api/annotations") {
        if (annotations === null) throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看批注");
        return json(response, 200, annotations.detail(requiredParameter(url, "entity")));
      }
      if (url.pathname === "/api/annotations/snapshot") {
        if (annotations === null) throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看批注");
        return json(response, 200, annotations.snapshot());
      }
      if (url.pathname === "/api/tasks") {
        if (taskManager === null) throw new CatalogError(409, "TASK_CONTROL_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看分析任务");
        return json(response, 200, await taskManager.list());
      }
      if (parts[0] === "api" && parts[1] === "query") {
        if (queries === null) throw new CatalogError(409, "PROJECT_QUERY_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再使用全局查询");
        const pipelineId = optionalParameter(url, "pipeline");
        if (parts[2] === "search" && parts.length === 3) {
          const text = requiredParameter(url, "q"); const mode = searchMode(url.searchParams.get("mode"));
          const kind = optionalParameter(url, "kind"); const cursor = optionalParameter(url, "cursor");
          if (headless !== null && openHeadless !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const session = await openHeadless(); const result = session.searchPage(text,
              { mode, limit: Math.min(500, queryLimit(url)), ...(cursor === undefined ? {} : { cursor }), ...(kind === undefined ? {} : { kind }) });
            const names = annotations?.renameMap() ?? new Map<string, string>();
            return json(response, 200, { schemaVersion: 1, kind: "project-search-page", query: text,
              searchMode: mode, entityKind: kind ?? null, scope: headlessScope(session),
              items: result.items.map(item => ({ documentKey: `${item.baselineKey}:${item.localId}`,
                entityKey: item.entityKey, kind: item.kind,
                text: names.get(item.entityKey) ?? item.displayName ?? item.stringValue ?? item.entityKey,
                sourcePath: item.sourcePath })), snapshotRevision: result.snapshotRevision,
              total: result.total, returned: result.returned, hasMore: result.hasMore, truncated: result.truncated,
              scopeComplete: result.scopeComplete, nextCursor: result.nextCursor, enumerationComplete: result.scopeComplete,
              coverage: result.coverage });
          }
          return json(response, 200, await queries.search({ text, mode, limit: queryLimit(url),
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(kind === undefined ? {} : { kind }),
            ...(cursor === undefined ? {} : { cursor }) }));
        }
        if (parts[2] === "function" && parts.length === 4) {
          const runKey = optionalParameter(url, "run");
          if (headless !== null && openHeadless !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const session = await openHeadless(); const entity = presentHeadlessEntity(
              headless.queryEntity(parts[3]!), annotations?.renameMap() ?? new Map());
            return json(response, 200, { schemaVersion: 1, kind: "project-function",
              identifier: parts[3]!, scope: headlessScope(session), snapshotRevision: headlessRevision(session),
              resolution: entity?.kind === "function" ? "found" : "not-found",
              candidates: entity === null ? [] : [entity], candidatesTruncated: false,
              function: entity?.kind !== "function" ? null : { entity, analyses: [],
                references: session.referenceCounts(entity.entityKey) } });
          }
          return json(response, 200, await queries.function({ identifier: parts[3]!,
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(runKey === undefined ? {} : { runKey }) }));
        }
        if (parts[2] === "xref" && parts.length === 4) {
          const cursor = optionalParameter(url, "cursor"); const relation = optionalParameter(url, "relation");
          const direction = xrefDirection(url.searchParams.get("direction"));
          const certainty = referenceCertainty(url.searchParams.get("certainty"));
          if (headless !== null && openHeadless !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const session = await openHeadless(); const names = annotations?.renameMap() ?? new Map<string, string>();
            const entity = presentHeadlessEntity(headless.queryEntity(parts[3]!), names);
            const page = session.referencePage(parts[3]!, { direction, limit: Math.min(500, queryLimit(url)),
              ...(cursor === undefined ? {} : { cursor }), ...(relation === undefined ? {} : { relation }),
              ...(certainty === undefined ? {} : { certainty }) });
            const found = page.items;
            const items = found.flatMap(item => item.sites.map(site => ({
              referenceId: JSON.stringify([item.baselineKey, item.sourceKey, item.targetKey, item.targetText,
                item.relation, item.certainty, site.pc, site.operandIndex]), revisionKey: item.baselineKey,
              sourceKey: item.sourceKey, sourceName: names.get(item.sourceKey) ?? item.sourceName,
              targetKey: item.targetKey, targetName: item.targetKey === null ? item.targetName :
                names.get(item.targetKey) ?? item.targetName, targetText: item.targetText,
              relation: item.relation, certainty: item.certainty, siteId: `pc:${site.pc}:operand:${site.operandIndex}`,
              pc: site.operandIndex === -1 && ['import', 'export', 'extends'].includes(item.relation) ? null : String(site.pc),
              evidence: { operandIndex: site.operandIndex }, directions: [
                ...(item.targetKey === parts[3] ? ["incoming" as const] : []),
                ...(item.sourceKey === parts[3] ? ["outgoing" as const] : [])] })));
            return json(response, 200, { schemaVersion: 1, kind: "project-xref-page", identifier: parts[3]!,
              scope: headlessScope(session), resolution: entity === null ? "not-found" : "found", entity,
              candidates: entity === null ? [] : [entity], candidatesTruncated: false, direction,
              relation: relation ?? null, certainty: certainty ?? null, total: null, items,
              returned: items.length, hasMore: page.hasMore, truncated: page.truncated, scopeComplete: page.scopeComplete,
              nextCursor: page.nextCursor, snapshotRevision: page.snapshotRevision, enumerationComplete: page.scopeComplete,
              coverage: page.coverage });
          }
          return json(response, 200, await queries.xrefs({ identifier: parts[3]!, direction,
            limit: queryLimit(url), ...(pipelineId === undefined ? {} : { pipelineId }),
            ...(cursor === undefined ? {} : { cursor }), ...(relation === undefined ? {} : { relation }),
            ...(certainty === undefined ? {} : { certainty }) }));
        }
        if (parts[2] === "call-graph" && parts.length === 4) {
          const direction = xrefDirection(url.searchParams.get("direction"));
          const certainty = referenceCertainty(url.searchParams.get("certainty"));
          if (headless !== null && openHeadless !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const session = await openHeadless(); const names = annotations?.renameMap() ?? new Map<string, string>();
            const depth = boundedInteger(url.searchParams.get("depth"), 1, 3, 2);
            const maxNodes = boundedInteger(url.searchParams.get("maxNodes"), 2, 200, 60);
            const root = presentHeadlessEntity(headless.queryEntity(parts[3]!), names);
            if (root === null || root.kind !== "function") return json(response, 200, {
              schemaVersion: 1, kind: "project-call-graph", identifier: parts[3]!, scope: headlessScope(session),
              snapshotRevision: headlessRevision(session), resolution: "not-found", root: null, candidates: [],
              candidatesTruncated: false, direction, certainty: certainty ?? null, depth, maxNodes,
              nodes: [], edges: [], truncated: false, omittedCallsites: 0 });
            const graph = session.callGraph(parts[3]!, { direction, depth, maxNodes,
              ...(certainty === undefined ? {} : { certainty }) });
            const nodes = graph.nodes.map(item => { const entity = presentHeadlessEntity(
              headless.queryEntity(item.entityKey), names); return { nodeId: item.entityKey, entityKey: item.entityKey,
              displayName: entity?.displayName ?? item.displayName, sourcePath: entity?.sourcePath ?? null,
              status: entity?.status ?? "decoded", distance: item.distance, root: item.root }; });
            const edges = graph.edges.filter(item => certainty === undefined || item.certainty === certainty)
              .map((item, index) => ({ edgeId: `${item.sourceKey}:${item.targetKey}:${index}`,
                sourceNodeId: item.sourceKey, targetNodeId: item.targetKey, relation: item.relation,
                certainty: item.certainty, callsites: item.sites, pcs: [] }));
            return json(response, 200, { schemaVersion: 1, kind: "project-call-graph", identifier: parts[3]!,
              scope: headlessScope(session), snapshotRevision: graph.snapshotRevision, resolution: "found",
              root, candidates: [root], candidatesTruncated: false, direction, certainty: certainty ?? null,
              depth, maxNodes, nodes, edges, truncated: graph.truncated, omittedCallsites: 0,
              scopeComplete: graph.scopeComplete, dynamicDispatchComplete: graph.dynamicDispatchComplete, coverage: graph.coverage });
          }
          return json(response, 200, await queries.callGraph({ identifier: parts[3]!, direction,
            depth: boundedInteger(url.searchParams.get("depth"), 1, 3, 2),
            maxNodes: boundedInteger(url.searchParams.get("maxNodes"), 2, 200, 60),
            ...(pipelineId === undefined ? {} : { pipelineId }),
            ...(certainty === undefined ? {} : { certainty }) }));
        }
        if (parts[2] === "diagnostics" && parts.length === 3) {
          const cursor = optionalParameter(url, "cursor"); const functionKey = optionalParameter(url, "function");
          const runKey = optionalParameter(url, "run"); const stage = optionalParameter(url, "stage");
          const severity = optionalParameter(url, "severity"); const code = optionalParameter(url, "code");
          const text = optionalParameter(url, "q");
          if (headless !== null && openHeadless !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const session = await openHeadless();
            const page = await session.diagnostics({ limit: queryLimit(url),
              ...(cursor === undefined ? {} : { cursor }), ...(functionKey === undefined ? {} : { functionKey }),
              ...(stage === undefined ? {} : { stage }), ...(severity === undefined ? {} : { severity }),
              ...(code === undefined ? {} : { code }), ...(text === undefined ? {} : { text }) });
            return json(response, 200, { schemaVersion: 1, kind: "project-diagnostic-page",
              scope: headlessScope(session), currentOnly: true, total: page.total,
              items: page.items.map(item => ({ ...item, diagnosticId: JSON.stringify([item.sourceUnitKey, item.functionEntityKey, item.code, item.message]),
                functionKey: item.functionEntityKey, pc: item.location?.startPc ?? null })),
              nextCursor: page.nextCursor, hasMore: page.hasMore, scopeComplete: page.scopeComplete,
              snapshotRevision: page.snapshotRevision, enumerationComplete: page.scopeComplete, pipelineDiagnostics: [] });
          }
          return json(response, 200, await queries.diagnostics({ limit: queryLimit(url),
            includeHistory: booleanParameter(url, "history"),
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(cursor === undefined ? {} : { cursor }),
            ...(functionKey === undefined ? {} : { functionKey }), ...(runKey === undefined ? {} : { runKey }),
            ...(stage === undefined ? {} : { stage }), ...(severity === undefined ? {} : { severity }),
            ...(code === undefined ? {} : { code }), ...(text === undefined ? {} : { text }) }));
        }
        if (parts[2] === "history" && parts.length === 3) {
          if (headless !== null && openHeadless !== null && project !== null && taskManager !== null &&
              (pipelineId === undefined || headless.hasProject(pipelineId))) {
            const tasks = await taskManager.list(); const runs = await project.runs();
            return json(response, 200, { schemaVersion: 1, kind: "project-history",
              projectId: project.manifest.projectId, selectedPipelineId: project.manifest.projectId,
              pipelines: tasks.tasks.map(task => ({ pipelineId: task.pipelineId, inputName: task.inputName,
                inputKind: task.inputKind, state: task.state, createdAt: task.createdAt, updatedAt: task.updatedAt,
                abcFiles: task.abcFiles, completedStages: task.completedStages, totalStages: task.totalStages,
                currentStage: task.currentStage, failure: task.failure, selected: task === tasks.tasks[0] })),
              projectRuns: runs.map(run => ({ runId: run.runId, kind: run.kind, status: run.status,
                artifactIds: run.artifactIds, createdAt: run.createdAt, updatedAt: run.updatedAt,
                completedAt: run.completedAt ?? null, failure: run.failure ?? null })), analysisRuns: [] });
          }
          return json(response, 200, await queries.history(pipelineId));
        }
      }
      if (parts[0] === "api" && parts[1] === "navigation" && parts[2] === "functions" && parts.length === 4) {
        const selectedProject = optionalParameter(url, "project");
        return json(response, 200, await catalog.locateFunction(parts[3]!, selectedProject, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts.length === 3) {
        return json(response, 200, catalog.getProject(parts[2]!));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 6 && parts[5] === "tree") {
        return json(response, 200, await catalog.getSourceTree(parts[2]!, parts[4]!, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 7 && parts[5] === "files") {
        return json(response, 200, await catalog.getSourceFile(parts[2]!, parts[4]!, parts[6]!, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 8 && parts[5] === "files" && parts[7] === "origins") {
        const offset = boundedInteger(url.searchParams.get("offset"), 0, 2_147_483_647, 0);
        return json(response, 200, { origins: await catalog.getSourceOrigins(parts[2]!, parts[4]!, parts[6]!, offset,
          optionalParameter(url, "sourceId")) });
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 9 && parts[5] === "files" && parts[7] === "view") {
        const view = parts[8];
        if (view !== "source" && view !== "runtime")
          throw new CatalogError(404, "VIEW_NOT_FOUND", "文件不支持这种查看方式");
        return json(response, 200, await catalog.getSourceFileView(parts[2]!, parts[4]!, parts[6]!, view,
          annotations?.renameMap(), requestAbortSignal(request, response, shutdown.signal)));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" && parts[5] === "functions") {
        const projectId = parts[2]!;
        const unitId = parts[4]!;
        if (parts.length === 6) {
          const query = url.searchParams.get("query") ?? "";
          const offset = boundedInteger(url.searchParams.get("offset"), 0, 1_000_000, 0);
          const limit = boundedInteger(url.searchParams.get("limit"), 1, 500, 200);
          return json(response, 200, catalog.listFunctions(projectId, unitId, query, offset, limit));
        }
        if (parts.length === 9 && parts[7] === "view") {
          const view = parts[8] as WorkbenchView;
          if (!VIEWS.has(view)) throw new CatalogError(404, "VIEW_NOT_FOUND", "未知的查看方式");
          const pc = optionalParameter(url, "pc");
          if (pc !== undefined && !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(pc))
            throw new CatalogError(400, "INVALID_PC", "需要十进制或十六进制指令地址");
          return json(response, 200, await catalog.getFunctionView(projectId, unitId, parts[6]!, view,
            annotations?.renameMap(), requestAbortSignal(request, response, shutdown.signal), pc));
        }
        if (parts.length === 8 && parts[7] === "generated") {
          const pc = url.searchParams.get("pc");
          if (pc === null || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(pc))
            throw new CatalogError(400, "INVALID_PC", "需要十进制或十六进制指令地址");
          return json(response, 200, { ranges: await catalog.getGeneratedRanges(projectId, unitId, parts[6]!, pc) });
        }
        if (parts.length === 8 && parts[7] === "diagnostics")
          return json(response, 200, { diagnostics: await catalog.getFunctionDiagnostics(
            projectId, unitId, parts[6]!) });
      }
      if (url.pathname.startsWith("/api/")) throw new CatalogError(404, "API_NOT_FOUND", "接口不存在");
      if (url.pathname.startsWith("/plugins/api-assets/")) return await serveStatic(response,
        options.apiAssetsWebRoot ?? fileURLToPath(new URL("../../../api-assets/web/", import.meta.url)), url.pathname.slice("/plugins/api-assets".length));
      if (url.pathname.startsWith("/plugins/security-agent/")) return await serveStatic(response,
        options.pluginWebRoot ?? fileURLToPath(new URL("../../../security-agent/web/", import.meta.url)), url.pathname.slice("/plugins/security-agent".length));
      return await serveStatic(response, webRoot, url.pathname);
    } catch (error) {
      if (error instanceof ProjectCleanupError || error instanceof ProjectImportError) return json(response,
        /BUSY|STALE|PROTECTED|REVISION|MIXED/.test(error.code) ? 409 : 400, { error: { code: error.code, message: error.message } });
      if (error instanceof NavigationError) return json(response, error.code === "STALE_SOURCE" ? 409 : error.code === "ENTITY_NOT_FOUND" ? 404 : 400,
        { error: { code: error.code, message: error.message } });
      if (error instanceof PackageContentError) return json(response, error.status, { error: { code: error.code, message: error.message } });
      if (error instanceof Error && "code" in error && /^ARCHIVE_/.test(String(error.code)))
        return json(response, 422, { error: { code: String(error.code), message: error.message } });
      if (error instanceof CatalogError) return json(response, error.status, { error: { code: error.code, message: error.message } });
      if (error instanceof ProjectQueryError) return json(response, error.code === "STALE_CURSOR" ? 409 : 400,
        { error: { code: error.code, message: error.message } });
      if (error instanceof WorkbenchTaskError) return json(response, error.status,
        { error: { code: error.code, message: error.message } });
      if (error instanceof AnnotationError) return json(response,
        error.code === "ENTITY_NOT_FOUND" ? 404 : error.code === "NAME_CONFLICT" || error.code === "NOTHING_TO_UNDO" ? 409 : 400,
        { error: { code: error.code, message: error.message } });
      console.error(error);
      return json(response, 500, { error: { code: "INTERNAL_ERROR", message: "读取分析结果时发生错误" } });
    }
  });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => { server.off("error", reject); accept(); });
    });
  } catch (error) {
    await taskManager?.close(); index?.close(); await project?.close(); throw error;
  }
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close(); index?.close(); await project?.close();
    throw new Error("Workbench server did not bind a TCP address");
  }
  const url = `http://${host}:${address.port}/`;
  let closePromise: Promise<void> | undefined;
  return { server, url, pluginHost, close: () => closePromise ??= (async () => {
    shutdown.abort(new Error("Workbench service is closing"));
    const stopped = new Promise<void>((accept, reject) =>
      server.close(error => error === undefined ? accept() : reject(error)));
    try {
      await apiAssets?.close(); await taskManager?.close(); await sourceSearch?.close(); await headless?.close(); await stopped;
    } finally { index?.close(); await project?.close(); }
  })() };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store" });
  response.end(body);
}

async function readJsonRequest(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers["content-type"] ?? "").toLocaleLowerCase().startsWith("application/json"))
    throw new CatalogError(415, "INVALID_CONTENT_TYPE", "任务请求必须使用 application/json");
  const chunks: Buffer[] = []; let byteSize = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteSize += bytes.length;
    if (byteSize > 32 * 1024) throw new CatalogError(413, "REQUEST_TOO_LARGE", "任务请求过大");
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new CatalogError(400, "INVALID_JSON", "任务请求不是有效 JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new CatalogError(400, "INVALID_JSON", "任务请求必须是 JSON 对象");
  return value as Record<string, unknown>;
}

function requireMutationToken(request: IncomingMessage, expected: string): void {
  const value = request.headers["x-arkreverse-token"];
  const token = Array.isArray(value) ? value[0] : value;
  const actualBytes = Buffer.from(token ?? ""); const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
    throw new CatalogError(403, "INVALID_MUTATION_TOKEN", "任务操作令牌无效，请刷新工作台");
}

function stringBody(body: Readonly<Record<string, unknown>>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0)
    throw new CatalogError(400, "INVALID_QUERY", `${key} 不能为空`);
  return value;
}

function optionalBodyString(body: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.trim().length === 0)
    throw new CatalogError(400, "INVALID_QUERY", `${key} 必须是非空字符串`);
  return value.trim();
}

function exportContents(value: unknown): ProjectExportContents {
  if (value === undefined || value === null || value === "") return "mixed";
  if (value === "source" || value === "mixed" || value === "analysis") return value;
  throw new CatalogError(400, "INVALID_QUERY", "导出内容只能是 source、mixed 或 analysis");
}

function annotationKind(value: unknown): "rename" | "comment" {
  if (value === "rename" || value === "comment") return value;
  throw new CatalogError(400, "INVALID_QUERY", "批注类型只能是 rename 或 comment");
}

function optionalAnnotationKind(value: unknown): "rename" | "comment" | undefined {
  return value === undefined || value === null || value === "" ? undefined : annotationKind(value);
}

function defaultExportPath(projectRoot: string, pipelineId?: string): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return join(projectRoot, "exports", `${pipelineId?.slice(0, 8) ?? "latest"}-${timestamp}`);
}

function sourceUnitOverlays(session: HeadlessProjectSession,
                            names: ReadonlyMap<string, string>): Readonly<Record<string, Readonly<Record<string, string>>>> {
  if (names.size === 0) return {};
  return Object.fromEntries(session.sourceUnits().flatMap(unit => {
    const keys = new Set([...unit.classes.flatMap(item => [item.constructor.entityKey,
      ...item.methods.map(method => method.entityKey)]), ...unit.functions.map(fn => fn.entityKey),
      ...unit.internalFunctions.map(fn => fn.entityKey)]);
    const overlays = Object.fromEntries([...names].filter(([key]) => keys.has(key)));
    return Object.keys(overlays).length === 0 ? [] : [[unit.sourceUnitKey, overlays] as const];
  }));
}

async function verifyAnyExport(outputPath: string) {
  try {
    const manifest = JSON.parse(await readFile(join(resolve(outputPath), "manifest.json"), "utf8")) as
      { readonly kind?: unknown };
    if (manifest.kind === "streaming-source-export-manifest")
      return compatibilityVerification(await verifyStreamingSourceExport(outputPath));
  } catch { /* The legacy verifier returns a structured invalid result for missing/corrupt manifests. */ }
  return verifyProjectExport(outputPath);
}

function compatibilityVerification(value: StreamingSourceExportVerification) {
  return { schemaVersion: 1 as const, kind: "arkreverse-export-verification" as const,
    directory: value.directory, valid: value.valid, snapshotId: value.exportId,
    checkedFiles: value.checkedFiles, checkedBytes: value.checkedBytes,
    errors: value.errors, warnings: value.warnings };
}

function headlessScope(session: HeadlessProjectSession) {
  return { pipelineId: session.summary.projectId, artifactIds: null };
}

function pluginSnapshotId(snapshot: WorkbenchPluginSnapshot | null): string {
  return createHash("sha256").update(JSON.stringify(snapshot ?? { unattached: true })).digest("hex");
}

function headlessRevision(session: HeadlessProjectSession): string {
  return session.summary.baselines.join("+") || "headless-baseline";
}

function presentHeadlessEntity(entity: EntityQueryResult | null,
                               names: ReadonlyMap<string, string>): EntityQueryResult | null {
  if (entity === null) return null;
  const overlayName = names.get(entity.entityKey) ?? null;
  return overlayName === null ? entity : { ...entity, overlayName, displayName: overlayName };
}

function optionalTaskStage(value: unknown): ProjectAnalysisStageName | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized = value === "raw-graph" ? "raw" : value;
  if (typeof normalized === "string" && (PROJECT_ANALYSIS_STAGES as readonly string[]).includes(normalized))
    return normalized as ProjectAnalysisStageName;
  throw new CatalogError(400, "INVALID_QUERY", "未知的分析截止阶段");
}

function optionalStorageMode(value: unknown): "source" | "standard" | "debug" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "source" || value === "standard" || value === "debug") return value;
  throw new CatalogError(400, "INVALID_QUERY", "未知的产物保留模式");
}

async function serveStatic(response: ServerResponse, webRoot: string, requestPath: string): Promise<void> {
  const root = resolve(webRoot);
  const relative = requestPath === "/" ? "index.html" : normalize(requestPath).replace(/^[/\\]+/, "");
  const candidate = resolve(root, relative);
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在");
  let info;
  try { info = await stat(candidate); } catch { throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在"); }
  if (!info.isFile()) throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在");
  response.writeHead(200, { "Content-Type": MIME.get(extname(candidate)) ?? "application/octet-stream",
    "Content-Length": info.size, "Cache-Control": "no-cache" });
  createReadStream(candidate).pipe(response);
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; worker-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

function requestAbortSignal(request: IncomingMessage, response: ServerResponse, shutdown?: AbortSignal): AbortSignal {
  const abort = new AbortController();
  const cancel = () => { if (!response.writableEnded) abort.abort(new Error("源码请求已取消")); };
  request.once("aborted", cancel); response.once("close", cancel);
  response.once("finish", () => { request.removeListener("aborted", cancel); response.removeListener("close", cancel); });
  return shutdown === undefined ? abort.signal : AbortSignal.any([abort.signal, shutdown]);
}

function boundedInteger(value: string | null, min: number, max: number, fallback: number): number {
  if (value === null || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Math.max(min, Math.min(max, parsed));
}

function requiredParameter(url: URL, name: string): string {
  const value = url.searchParams.get(name)?.trim();
  if (value === undefined || value.length === 0) throw new CatalogError(400, "INVALID_QUERY", `${name} 不能为空`);
  return value;
}

function optionalParameter(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)?.trim(); return value === undefined || value.length === 0 ? undefined : value;
}

function queryLimit(url: URL): number { return boundedInteger(url.searchParams.get("limit"), 1, 1_000, 200); }

function booleanParameter(url: URL, name: string): boolean {
  const value = url.searchParams.get(name);
  if (value === null || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new CatalogError(400, "INVALID_QUERY", `${name} 只能是 0 或 1`);
}

function searchMode(value: string | null): "exact" | "prefix" | "substring" | "fulltext" {
  if (value === null) return "fulltext";
  if (value === "exact" || value === "prefix" || value === "substring" || value === "fulltext") return value;
  throw new CatalogError(400, "INVALID_SEARCH_MODE", "未知的搜索方式");
}

function xrefDirection(value: string | null): "incoming" | "outgoing" | "both" {
  if (value === null) return "both";
  if (value === "incoming" || value === "outgoing" || value === "both") return value;
  throw new CatalogError(400, "INVALID_XREF_DIRECTION", "未知的引用方向");
}

function referenceCertainty(value: string | null): "exact" | "candidate" | "unresolved" | undefined {
  if (value === null || value.length === 0) return undefined;
  if (value === "exact" || value === "candidate" || value === "unresolved") return value;
  throw new CatalogError(400, "INVALID_REFERENCE_CERTAINTY", "未知的引用可信度");
}
