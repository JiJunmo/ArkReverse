import { createSourceEditor } from "./editor.js";
import { createSourceWorkflow } from "./source-workflow.js";
import { shortcutLabel } from "./commands.js";
import { createPackageBrowser } from "./package-browser.js";
import { installMcpPanel } from "./mcp-panel.js";
import { installCleanupPanel } from "./cleanup-panel.js";
import { installProjectLibrary } from "./project-library.js";
import { installSecurityWorkspace } from "./security-host.js";
import {scopedChildren,independentFunctions,classPublicNames,ownsFunction} from './source-tree-scopes.js';
import { createViewCache, viewCacheKey } from "./view-cache.js";

const elements = Object.fromEntries([
  "package-mode-button", "package-switcher", "package-files-button", "summary-task-button", "app-info-button", "resources-button", "package-panel", "refresh-button", "theme-button", "export-button", "tasks-button", "diagnostics-button", "desktop-menu-button", "desktop-import-application-button", "desktop-new-project-button", "desktop-open-project-button", "desktop-delete-project-button", "summary-status", "summary-title",
  "summary-subtitle", "summary-metrics", "function-search", "function-count", "function-list", "add-packages-button",
  "tree-mode-button", "search-mode-button", "navigator-heading", "function-title", "function-meta",
  "xref-button", "copy-button", "download-button", "view-tabs", "content-area",
  "mapping-panel", "mapping-precision", "mapping-status", "mapping-detail", "mapping-position",
  "mapping-prev-button", "mapping-next-button", "mapping-source-button", "mapping-bytecode-button",
  "mapping-clear-button",
  "empty-state", "loading-state", "graph-panel", "cfg-graph", "cfg-graph-summary", "cfg-fold-button",
  "cfg-graph-note", "code-panel", "line-numbers", "code-content",
  "query-panel", "entity-summary", "analysis-summary", "open-source-button", "xref-total", "xref-direction",
  "xref-certainty", "xref-list", "xref-more-button", "function-diagnostic-count", "function-diagnostic-list",
  "callgraph-card", "callgraph-summary", "callgraph-direction", "callgraph-depth", "callgraph-certainty",
  "callgraph-svg", "callgraph-note",
  "annotation-card", "annotation-revision", "annotation-rename", "annotation-rename-save",
  "annotation-rename-clear", "annotation-rename-undo", "annotation-comment", "annotation-comment-save",
  "annotation-comment-clear", "annotation-comment-undo", "annotation-message", "annotation-history",
  "diagnostics-panel", "task-switcher", "task-runs-button", "task-history-button", "diagnostic-refresh-button", "diagnostic-toolbar", "diagnostic-search",
  "diagnostic-severity", "diagnostic-stage", "diagnostic-history", "diagnostic-summary", "diagnostic-list",
  "diagnostic-more-button", "history-list", "error-state", "error-message", "connection-status", "view-status",
  "tasks-panel", "task-input-path", "task-choose-file-button", "task-start-button",
  "task-action-message", "task-refresh-button", "task-list",
  "export-panel", "export-output-path", "export-choose-directory-button", "export-contents", "export-start-button", "export-verify-button",
  "export-plan", "export-action-message", "export-result",
].map((id) => [id, document.getElementById(id)]));

const state = {
  projects: [], project: null, unit: null, tree: null, selectedFile: null, selectedFunction: null,
  visibleFunctions: [], view: "source", viewResult: null, query: "", treeRequest: null, viewRequest: null,
  capabilities: { projectQueries: false, taskControl: false, exportControl: false, annotationControl: false,
    mutationToken: null }, navMode: "tree",
  searchPage: null, searchRequest: null,
  indexedEntity: null, functionDetail: null, xrefPage: null, xrefDirection: "both", xrefCertainty: "",
  callGraph: null, callGraphDirection: "both", callGraphDepth: 2, callGraphCertainty: "", callGraphRequest: null,
  queryRequest: null, mappingItems: [], mappingIndex: 0, mappingMessage: "", mappingRequest: null,
  functionDiagnostics: [], diagnosticMode: "diagnostics", diagnosticPage: null, history: null, diagnosticRequest: null,
  taskPage: null, taskRequest: null, taskPollTimer: null, taskLoading: false, taskMode: "runs",
  exportPlanRequest: null,
  annotationDetail: null, annotationBusy: false,
  cfgGraphKey: null, cfgCollapsedRegions: new Set(),
  initialized: false,
};

const viewCache = createViewCache();

const sourceEditor = createSourceEditor(elements["code-panel"], event => {
  workflow.pointer(event);
  if (!event.command && !event.context && (event.event?.detail ?? 0) < 2) void handleCodeMappingClick(event);
});
const workflow = createSourceWorkflow({ state, editor: sourceEditor, api, mutate: mutationApi,
  search() {
    setNavigationMode("search");
    document.getElementById("source-search-scope").value = "full";
    state.searchPage = null;
    renderSearchResults();
    elements["function-search"].placeholder = "搜索全应用源码，回车开始";
    elements["function-search"].focus();
  },
  details: openIndexedEntity, empty() { state.viewRequest?.abort(); state.selectedFile=null;state.selectedFunction=null;
    state.viewResult=null;renderSelectionHeader();renderEmpty(); },
  refresh: async () => { viewCache.invalidateProject(state.project?.id); await refreshSourceTreeNames(); renderSelectionHeader();
    if (state.selectedFunction) await loadFunctionView(undefined, { bypassCache: true }); else if (state.selectedFile) await loadFileView({ bypassCache: true }); },
  async open(target) {
    const file = state.tree?.files.find(file => file.id === target.file);
    if (!file) throw new Error("当前项目没有该源码文件，请刷新目录");
    setNavigationMode("tree");
    if (target.fn) {
      let detail = file;
      if (file.lazy) {
        detail = await api(`/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}/files/${enc(file.id)}`);
        const index = state.tree.files.findIndex(item => item.id === detail.id);
        if (index >= 0) state.tree.files[index] = detail;
      }
      const fn = sourceFileFunctions(detail).find(fn => fn.id === target.fn); if (!fn) throw new Error("函数已不存在");
      await selectFunction(detail, fn, target.view);
    } else await selectFile(file, false, target.view ?? "source");
  },
});

const packageBrowser = createPackageBrowser({ api, panel: elements["package-panel"], sidebar: elements["function-list"],
  count: elements["function-count"],
  enter(mode) {
    state.viewRequest?.abort(); state.navMode = "package"; hideContentStates(); elements["package-panel"].hidden = false;
    elements["package-switcher"].hidden = false; setRail("package"); selectGroupMode("package-switcher", mode);
    elements["view-tabs"].hidden = true;
    elements["function-title"].textContent = { files: "原包文件", app: "应用信息与组件", resources: "资源表与引用" }[mode];
    document.getElementById("source-search-controls").hidden = true;
    elements["navigator-heading"].textContent = "应用包"; elements["function-meta"].textContent = "项目内保存的原始文件";
    elements["function-list"].setAttribute("aria-label", "原包目录树"); elements["view-status"].textContent = "原包浏览 · 按需读取";
    elements["function-search"].placeholder = `筛选当前包内文件  ${shortcutLabel("Mod+K")}`;
    for (const id of ["copy-button", "download-button", "xref-button"]) elements[id].disabled = true;

  },
  resetSearch(query) { elements["function-search"].value = query; },
  openSource(key) {
    const file = state.tree?.files.find(file => file.id === key);
    if (!file) throw new Error("当前源码目录没有该文件，请先完成分析并刷新目录");
    setNavigationMode("tree"); selectFile(file);
  },
  sourceContext() { return state.view === "source" && state.selectedFunction === null && state.viewResult?.sourceId
    ? { file: state.selectedFile.id, sourceId: state.viewResult.sourceId } : null; },
});

initializeTheme();
elements["function-search"].placeholder = `搜索文件、类、方法  ${shortcutLabel("Mod+K")}`;
bindEvents();
installSecurityWorkspace({ desktop: window.arkreverseDesktop, api, mutationApi,
  openSource: (target, workspace) => workspace === "api-assets"
    ? openAssetEvidence(target)
    : workflow.navigateEntity(target.entityKey, target.pc) });
installCleanupPanel({ api, mutationApi, refreshed: async () => { await loadProjects(true); await loadTasks(); } });
const consumePendingDesktopImport = bindDesktop();
await loadCapabilities();
await loadProjects(false);
state.initialized = true;
if (consumePendingDesktopImport !== null) await consumePendingDesktopImport();

function bindEvents() {
  document.getElementById("source-search-scope").addEventListener("change", () => { state.searchPage=null;renderSearchResults(); });
  document.getElementById("source-search-start").addEventListener("click", () => { void runGlobalSearch(false); });
  elements["refresh-button"].addEventListener("click", () => loadProjects(true));
  elements["theme-button"].addEventListener("click", toggleTheme);
  elements["export-button"].addEventListener("click", () => { openExportPanel(); });
  elements["tasks-button"].addEventListener("click", () => { void showTaskMode(state.taskMode); });
  elements["summary-task-button"].addEventListener("click", () => {
    void showTaskMode("runs");
  });
  elements["task-runs-button"].addEventListener("click", () => { void showTaskMode("runs"); });
  elements["diagnostics-button"].addEventListener("click", () => { void showTaskMode("diagnostics"); });
  elements["task-history-button"].addEventListener("click", () => { void showTaskMode("history"); });
  elements["tree-mode-button"].addEventListener("click", () => {
    const wasShowingSource = state.navMode === "tree" && !elements["code-panel"].hidden;
    setNavigationMode("tree");
    if (!wasShowingSource && !workflow.restoreActive()) {
      renderSelectionHeader();
      if (state.selectedFunction) void loadFunctionView();
      else if (state.selectedFile) void loadFileView();
      else renderEmpty();
    }
  });
  elements["search-mode-button"].addEventListener("click", () => setNavigationMode("search"));
  elements["package-mode-button"].addEventListener("click", () => { void packageBrowser.reopen(); });
  for (const [id, mode] of [["package-files-button", "files"], ["app-info-button", "app"], ["resources-button", "resources"]])
    elements[id].addEventListener("click", () => { void packageBrowser.open(mode); });
  elements["function-search"].addEventListener("input", debounce(() => {
    if (state.navMode === "tree") {
      state.query = elements["function-search"].value.trim().toLocaleLowerCase(); renderSourceTree();
    } else if (state.navMode === "package") void packageBrowser.search(elements["function-search"].value.trim());
    else if (document.getElementById("source-search-scope").value === "index") void runGlobalSearch(false);
  }, 180));
  elements["function-search"].addEventListener("keydown", (event) => {
    if (event.key === "Enter" && state.navMode === "search") { event.preventDefault(); void runGlobalSearch(false); }
  });
  elements["view-tabs"].addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (button === null || button.hidden) return;
    workflow.beforeSelect(); state.view = button.dataset.view; updateTabs();
    if (state.selectedFunction !== null) void loadFunctionView();
    else if (state.selectedFile !== null) void loadFileView();
  });
  elements["copy-button"].addEventListener("click", async () => {
    if (state.viewResult === null) return;
    await navigator.clipboard.writeText(state.viewResult.content);
    const previous = elements["copy-button"].textContent;
    elements["copy-button"].textContent = "已复制";
    setTimeout(() => { elements["copy-button"].textContent = previous; }, 1000);
  });
  elements["download-button"].addEventListener("click", downloadView);
  elements["xref-button"].addEventListener("click", () => {
    const key = state.selectedFunction?.id; if (key) void openIndexedEntity(key);
  });
  elements["open-source-button"].addEventListener("click", () => {
    if (state.indexedEntity !== null) void openIndexedSource(state.indexedEntity.entityKey);
  });
  elements["xref-direction"].addEventListener("click", (event) => {
    const button = event.target.closest("button[data-direction]"); if (button === null) return;
    state.xrefDirection = button.dataset.direction; void loadXrefs(false);
  });
  elements["xref-certainty"].addEventListener("change", () => {
    state.xrefCertainty = elements["xref-certainty"].value; void loadXrefs(false);
  });
  elements["xref-more-button"].addEventListener("click", () => loadXrefs(true));
  elements["annotation-rename-save"].addEventListener("click", () => { void saveAnnotation("rename"); });
  elements["annotation-comment-save"].addEventListener("click", () => { void saveAnnotation("comment"); });
  elements["annotation-rename-clear"].addEventListener("click", () => { void clearAnnotation("rename"); });
  elements["annotation-comment-clear"].addEventListener("click", () => { void clearAnnotation("comment"); });
  elements["annotation-rename-undo"].addEventListener("click", () => { void undoAnnotation("rename"); });
  elements["annotation-comment-undo"].addEventListener("click", () => { void undoAnnotation("comment"); });
  elements["callgraph-direction"].addEventListener("click", (event) => {
    const button = event.target.closest("button[data-direction]"); if (button === null) return;
    state.callGraphDirection = button.dataset.direction; void loadCallGraph();
  });
  elements["callgraph-depth"].addEventListener("change", () => {
    state.callGraphDepth = Number(elements["callgraph-depth"].value); void loadCallGraph();
  });
  elements["callgraph-certainty"].addEventListener("change", () => {
    state.callGraphCertainty = elements["callgraph-certainty"].value; void loadCallGraph();
  });
  elements["cfg-fold-button"].addEventListener("click", () => {
    const regions = state.viewResult?.graph?.regions ?? [];
    if (state.cfgCollapsedRegions.size > 0) state.cfgCollapsedRegions.clear();
    else for (const region of regions) state.cfgCollapsedRegions.add(region.id);
    renderCfgGraph(state.viewResult?.graph ?? null);
  });

  elements["diagnostic-refresh-button"].addEventListener("click", () => { void loadDiagnosticMode(true); });
  elements["diagnostic-search"].addEventListener("input", debounce(() => { void loadDiagnostics(false); }, 180));
  elements["diagnostic-severity"].addEventListener("change", () => { void loadDiagnostics(false); });
  elements["diagnostic-stage"].addEventListener("change", () => { void loadDiagnostics(false); });
  elements["diagnostic-history"].addEventListener("change", () => { void loadDiagnostics(false); });
  elements["diagnostic-more-button"].addEventListener("click", () => { void loadDiagnostics(true); });
  elements["task-start-button"].addEventListener("click", () => { void startTask(); });
  elements["add-packages-button"]?.addEventListener("click", () => { void addPackagesToProject(); });
  elements["task-refresh-button"].addEventListener("click", () => { void loadTasks(); });
  elements["task-input-path"].addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void startTask(); }
  });
  elements["export-start-button"].addEventListener("click", () => { void startExport(); });
  elements["export-verify-button"].addEventListener("click", () => { void verifyExport(); });
  elements["export-contents"].addEventListener("change", () => { void loadExportPlan(); });
  elements["export-output-path"].addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); void startExport(); }
  });
  elements["mapping-prev-button"].addEventListener("click", () => moveMapping(-1));
  elements["mapping-next-button"].addEventListener("click", () => moveMapping(1));
  elements["mapping-source-button"].addEventListener("click", () => { void openMappingSource(); });
  elements["mapping-bytecode-button"].addEventListener("click", () => { void openMappingBytecode(); });
  elements["mapping-clear-button"].addEventListener("click", () => clearMapping(true));
  document.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && ((event.key ?? "").toLowerCase() === "k" || event.code === "KeyK")) {
      event.preventDefault(); elements["function-search"].focus(); elements["function-search"].select();
    }
    if (state.navMode === "tree" && event.key === "ArrowDown" && document.activeElement === elements["function-search"]) selectAdjacent(1);
    if (state.navMode === "tree" && event.key === "ArrowUp" && document.activeElement === elements["function-search"]) selectAdjacent(-1);
  });
}

function bindDesktop() {
  const desktop = window.arkreverseDesktop;
  if (!desktop?.isDesktop) return null;
  installMcpPanel(desktop);
  installProjectLibrary(desktop);
  desktop.onSourceCommand(command => {
    if (command === "toggle-theme") toggleTheme();
    if (command === "export-project") openExportPanel();
  });
  document.documentElement.dataset.desktop = "true";
  const applyPlatform = (platform) => {
    document.documentElement.dataset.platform = platform;
    const isWindows = platform === "win32";
    if (elements["desktop-menu-button"]) elements["desktop-menu-button"].hidden = !isWindows;
    elements["connection-status"].textContent = isWindows ? "Windows 本地分析服务" : platform === "darwin" ? "macOS 本地分析服务" : "本地分析服务";
  };
  applyPlatform(/Win/i.test(navigator.platform ?? "") ? "win32" : /Mac/i.test(navigator.platform ?? "") ? "darwin" : "linux");
  void desktop.getState?.().then(info => { if (info?.platform) applyPlatform(info.platform); }).catch(() => {});
  elements["desktop-menu-button"]?.addEventListener("click", () => {
    const rect = elements["desktop-menu-button"].getBoundingClientRect();
    void desktop.showMenu?.({ x: Math.round(rect.left), y: Math.round(rect.bottom) });
  });
  for (const id of ["desktop-import-application-button", "desktop-new-project-button", "desktop-open-project-button", "desktop-delete-project-button", "task-choose-file-button",
    "export-choose-directory-button"]) elements[id].hidden = false;
  void desktop.setTheme?.(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  elements["desktop-import-application-button"].addEventListener("click", async () => {
    elements["connection-status"].textContent = "请选择要分析的 HAP、APP、HSP 或 ABC…";
    try { await desktop.importApplication(); }
    catch (error) { elements["connection-status"].textContent = `打开应用失败：${error.message}`; }
  });
  elements["desktop-new-project-button"].addEventListener("click", async () => {
    elements["connection-status"].textContent = "正在创建项目…";
    try { await desktop.createProject(); }
    catch (error) { elements["connection-status"].textContent = `创建项目失败：${error.message}`; }
  });
  elements["desktop-open-project-button"].addEventListener("click", async () => {
    elements["connection-status"].textContent = "正在打开项目…";
    try { await desktop.openProject(); }
    catch (error) { elements["connection-status"].textContent = `打开项目失败：${error.message}`; }
  });
  elements["desktop-delete-project-button"].addEventListener("click", () => { void deleteSelectedProject(desktop); });
  elements["task-choose-file-button"].addEventListener("click", async () => {
    try {
      const path = await desktop.chooseImport();
      if (path !== null) await selectDesktopImport(path, false);
    } catch (error) {
      elements["connection-status"].textContent = `选择文件失败：${error.message}`;
    }
  });
  elements["export-choose-directory-button"].addEventListener("click", async () => {
    const path = await desktop.chooseExportDirectory();
    if (path !== null) elements["export-output-path"].value = path;
  });
  let consumingImport = false;
  const consumeImport = async () => {
    if (consumingImport) return;
    consumingImport = true;
    try {
      const path = await desktop.takePendingImport();
      if (path !== null) await selectDesktopImport(path, true);
    } catch (error) {
      elements["connection-status"].textContent = `启动分析失败：${error.message}`;
    } finally { consumingImport = false; }
  };
  desktop.onImportReady(() => { if (state.initialized) void consumeImport(); });
  return consumeImport;
}

async function selectDesktopImport(pending, startImmediately) {
  if (!state.capabilities.taskControl) await loadCapabilities();
  if (!state.capabilities.taskControl) {
    elements["connection-status"].textContent = "请先新建或打开一个项目，再导入应用";
    return;
  }
  if (Array.isArray(pending)) {
    if (pending.length === 0) return;
    elements["task-input-path"].value = pending[0];
    await openTasksPanel();
    if (startImmediately) {
      setTaskBusy(true);
      setTaskMessage(`正在导入 ${pending.length} 个包并建立跨包链接…`, false);
      try {
        const task = (await mutationApi("/api/tasks/import", { inputPaths: pending, append: true })).task;
        setTaskMessage(`任务已创建：${task.inputName}`, false);
        await loadTasks();
      } catch (error) { setTaskMessage(`创建失败：${error.message}`, true); }
      finally { setTaskBusy(false); }
    } else {
      setTaskMessage(`已选择 ${pending.length} 个包，可点击开始分析`, false);
    }
    return;
  }
  const path = pending;
  elements["task-input-path"].value = path;
  await openTasksPanel();
  if (startImmediately) await startTask();
  else setTaskMessage(`已选择：${path.split(/[\\/]/).pop() ?? path}，可调整选项后开始分析`, false);
}

async function loadCapabilities() {
  try { state.capabilities = await api("/api/capabilities"); }
  catch { state.capabilities = { projectQueries: false, taskControl: false, exportControl: false,
    annotationControl: false, mutationToken: null }; }
  elements["search-mode-button"].disabled = !state.capabilities.projectQueries;
  elements["tasks-button"].disabled = !state.capabilities.taskControl && !state.capabilities.projectQueries;
  if (elements["add-packages-button"]) elements["add-packages-button"].hidden = !state.capabilities.taskControl;
  elements["task-runs-button"].disabled = !state.capabilities.taskControl;
  elements["task-history-button"].disabled = !state.capabilities.projectQueries;
  if (state.capabilities.taskControl) void loadTasks();
  else elements["summary-task-button"].hidden = true;
  elements["export-button"].disabled = !state.capabilities.exportControl;
  elements["diagnostics-button"].disabled = !state.capabilities.projectQueries;
  for (const id of ["package-mode-button", "package-files-button", "app-info-button", "resources-button"]) elements[id].disabled = !state.capabilities.packageContent;
  elements["search-mode-button"].title = state.capabilities.projectQueries ? "搜索完整项目索引" :
    "使用 --project 打开 .arkr 项目后可用";
  elements["diagnostics-button"].title = state.capabilities.projectQueries ? "查看分析诊断与历史" :
    "使用 --project 打开 .arkr 项目后可用";
  elements["tasks-button"].title = state.capabilities.taskControl ? "导入应用并管理分析任务" :
    "使用 --project 打开 .arkr 项目后可用";
  elements["export-button"].title = state.capabilities.exportControl ? "导出完整项目结果" :
    "使用 --project 打开 .arkr 项目后可用";
}

function setNavigationMode(mode) {
  if (mode === "search" && !state.capabilities.projectQueries) return;
  state.navMode = mode; state.query = ""; elements["function-search"].value = "";
  document.getElementById("source-search-controls").hidden = mode !== "search";
  packageBrowser.suspend();
  if (!elements["package-panel"].hidden) renderEmpty();
  setRail(mode);
  elements["navigator-heading"].textContent = mode === "tree" ? "源码" : "项目索引";
  elements["function-list"].setAttribute("aria-label", mode === "tree" ? "源码目录树" : "项目搜索结果");
  elements["function-search"].placeholder = mode === "tree"
    ? `筛选文件、类、方法  ${shortcutLabel("Mod+K")}`
    : `搜索函数名、类名、字符串  ${shortcutLabel("Mod+K")}`;
  if (mode === "tree") renderSourceTree();
  else { state.searchPage = null; renderSearchResults(); elements["function-search"].focus(); }
}

async function runGlobalSearch(append) {
  if (!state.capabilities.projectQueries || state.project === null) return;
  const text = elements["function-search"].value.trim();
  const scope = document.getElementById("source-search-scope").value;
  if (scope !== "index") { if (!append && text) await workflow.startSearch(scope, text); return; }
  if (text.length === 0) { state.searchPage = null; renderSearchResults(); return; }
  if (!append) { state.searchRequest?.abort(); state.searchRequest = new AbortController(); }
  const cursor = append ? state.searchPage?.nextCursor : null;
  if (append && cursor === null) return;
  elements["function-count"].textContent = "…";
  try {
    const parameters = new URLSearchParams({ q: text, mode: "fulltext", limit: "100", pipeline: state.project.id });
    if (cursor) parameters.set("cursor", cursor);
    const page = await api(`/api/query/search?${parameters}`, state.searchRequest?.signal);
    if (append && state.searchPage !== null) page.items = [...state.searchPage.items, ...page.items];
    state.searchPage = page; renderSearchResults();
  } catch (error) {
    if (error.name === "AbortError") return;
    if (append && error.code === "STALE_CURSOR") { state.searchPage = null; return runGlobalSearch(false); }
    elements["function-list"].replaceChildren(messageNode(`搜索失败：${error.message}`));
    elements["function-count"].textContent = "失败";
  }
}

function renderSearchResults() {
  if (document.getElementById("source-search-scope").value !== "index") { workflow.renderSearch(); return; }
  const container = elements["function-list"]; container.replaceChildren();
  if (state.searchPage === null) {
    container.append(messageNode("输入名称或字符串，查询完整项目索引。"));
    elements["function-count"].textContent = "0"; return;
  }
  elements["function-count"].textContent = `${state.searchPage.items.length.toLocaleString()} 条`;
  const coverageNote = indexCoverageNote(state.searchPage);
  if (coverageNote) container.append(messageNode(coverageNote));
  if (state.searchPage.items.length === 0) {
    if (!coverageNote) container.append(messageNode("没有匹配的索引记录"));
    return;
  }
  for (const item of state.searchPage.items) {
    const button = document.createElement("button"); button.type = "button";
    button.className = `search-result${state.indexedEntity?.entityKey === item.entityKey ? " selected" : ""}`;
    const row = document.createElement("span"); row.className = "search-result-title";
    const kind = document.createElement("span"); kind.className = "kind-badge"; kind.textContent = kindName(item.kind);
    const title = document.createElement("span"); title.textContent = item.text; row.append(kind, title);
    const meta = document.createElement("span"); meta.className = "search-result-meta";
    meta.textContent = item.sourcePath ?? item.entityKey ?? item.documentKey;
    button.append(row, meta); button.addEventListener("click", () => {
      if (item.entityKey !== null) void openIndexedEntity(item.entityKey);
    });
    container.append(button);
  }
  if (state.searchPage.nextCursor !== null) {
    const more = document.createElement("button"); more.className = "load-more"; more.textContent = "加载更多";
    more.addEventListener("click", () => runGlobalSearch(true)); container.append(more);
  }
}

function setRail(mode) {
  for (const [id, active] of [["tree-mode-button", mode === "tree"], ["search-mode-button", mode === "search"],
    ["package-mode-button", mode === "package"], ["tasks-button", mode === "tasks"]]) {
    elements[id].classList.toggle("active", active);
    elements[id].setAttribute("aria-pressed", String(active));
    elements[id].removeAttribute("aria-selected");
  }
}

function selectGroupMode(id, mode) {
  for (const button of elements[id].querySelectorAll("button[data-mode]")) {
    const active = button.dataset.mode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
}

function enterTaskGroup(mode) {
  if (state.navMode === "package") setNavigationMode("tree");
  state.viewRequest?.abort();
  hideContentStates();
  elements["task-switcher"].hidden = false;
  elements["view-tabs"].hidden = true;
  setRail("tasks");
  selectGroupMode("task-switcher", mode);
}

async function showTaskMode(mode) {
  if (mode === "runs" && state.capabilities.taskControl) return openTasksPanel();
  if (!state.capabilities.projectQueries) return;
  state.taskMode = state.diagnosticMode = mode === "history" ? "history" : "diagnostics";
  await openDiagnosticsPanel();
}

async function openTasksPanel() {
  if (!state.capabilities.taskControl) return;
  state.taskMode = "runs"; enterTaskGroup("runs"); elements["tasks-panel"].hidden = false;
  elements["function-title"].textContent = "导入与分析任务";
  elements["function-meta"].replaceChildren(); appendMeta("轻量目录与索引", "源码按打开的文件生成");
  elements["copy-button"].disabled = true; elements["download-button"].disabled = true;
  elements["xref-button"].disabled = true; await loadTasks();
}

async function loadTasks() {
  if (!state.capabilities.taskControl || state.taskLoading) return;
  const previousActiveTaskId = state.taskPage?.activeTaskId ?? null;
  state.taskLoading = true;
  try {
    state.taskPage = await api("/api/tasks");
    renderTasks();
    const nowActiveTaskId = state.taskPage?.activeTaskId ?? null;
    if (previousActiveTaskId !== null && nowActiveTaskId === null) {
      const finished = (state.taskPage?.tasks ?? []).find(item => item.pipelineId === previousActiveTaskId);
      if (finished?.state === "completed") {
        viewCache.clear();
        const prevFileId = state.selectedFile?.id ?? null;
        await loadProjects(true);
        if (prevFileId && state.tree) {
          const reopened = state.tree.files.find(item => item.id === prevFileId);
          if (reopened) void selectFile(reopened, false, state.view);
        }
      }
    }
  }
  catch (error) { setTaskMessage(`任务读取失败：${error.message}`, true); }
  finally { state.taskLoading = false; scheduleTaskPoll(); }
}

async function addPackagesToProject() {
  if (!state.capabilities.taskControl) return;
  const desktop = window.arkreverseDesktop;
  if (!desktop?.chooseImportFiles) {
    await openTasksPanel();
    return;
  }
  try {
    const paths = await desktop.chooseImportFiles();
    if (!Array.isArray(paths) || paths.length === 0) return;
    elements["connection-status"].textContent = `正在添加 ${paths.length} 个包并建立跨包链接…`;
    const result = await mutationApi("/api/tasks/import", { inputPaths: paths, append: true });
    elements["connection-status"].textContent = `已加入队列：${result.task.inputName}`;
    await loadTasks();
  } catch (error) {
    elements["connection-status"].textContent = `添加包失败：${error.message}`;
  }
}

async function removePackageFromProject(pkg) {
  if (!state.capabilities.taskControl) return;
  if (!window.confirm(`确定从当前项目中移除“${pkg.name}”吗？\n移除后将重新计算跨包链接，原磁盘文件不受影响。`)) return;
  elements["connection-status"].textContent = `正在移除 ${pkg.name} 并重链…`;
  try {
    await mutationApi("/api/project/packages/remove", { rootArtifactId: pkg.id });
    viewCache.clear();
    await loadProjects(true);
    elements["connection-status"].textContent = `已移除 ${pkg.name}`;
  } catch (error) {
    elements["connection-status"].textContent = `移除失败：${error.message}`;
  }
}

function scheduleTaskPoll() {
  clearTimeout(state.taskPollTimer); state.taskPollTimer = null;
  if (state.taskPage?.activeTaskId === null || state.taskPage?.activeTaskId === undefined) return;
  state.taskPollTimer = setTimeout(() => { void loadTasks(); }, 1000);
}

async function startTask() {
  const inputPath = elements["task-input-path"].value.trim();
  if (inputPath.length === 0) { setTaskMessage("请输入应用或 ABC 的本地绝对路径", true); return; }
  setTaskBusy(true); setTaskMessage("正在导入文件并创建分析任务…", false);
  try {
    const task = (await mutationApi("/api/tasks/import", { inputPath })).task;
    setTaskMessage(`任务已创建：${task.inputName}`, false); await loadTasks();
  } catch (error) { setTaskMessage(`创建失败：${error.message}`, true); }
  finally { setTaskBusy(false); }
}

async function taskAction(task, action) {
  setTaskMessage(action === "cancel" ? `正在取消 ${task.inputName}…` : `正在恢复 ${task.inputName}…`, false);
  try {
    const result = await mutationApi(`/api/tasks/${enc(task.pipelineId)}/${action}`, {});
    if (action === "cancel" && !result.accepted) setTaskMessage("任务当前没有可取消的运行阶段", true);
    else setTaskMessage(action === "cancel" ? "已发出取消请求" : "任务已恢复", false);
    await loadTasks();
  } catch (error) { setTaskMessage(`操作失败：${error.message}`, true); }
}

function renderTasks() {
  const list = elements["task-list"]; list.replaceChildren(); const tasks = state.taskPage?.tasks ?? [];
  const active = tasks.find(task => task.pipelineId === state.taskPage?.activeTaskId);
  const failed = !active && tasks[0]?.failure;
  const summary = elements["summary-task-button"];
  summary.hidden = !active && !failed;
  summary.textContent = active ? `分析中 · ${Math.round(active.overallProgress * 100)}%` : "查看分析失败详情";
  summary.title = failed?.message ?? "";
  if (tasks.length === 0) { list.append(messageNode("还没有分析任务，可以从上方导入应用或 ABC")); return; }
  for (const task of tasks) list.append(taskCard(task));
  if (!elements["tasks-panel"].hidden) elements["view-status"].textContent = state.taskPage.activeTaskId === null ?
    `${tasks.length} 个持久化任务` : `正在分析 · ${tasks.length} 个任务`;
}

function taskCard(task) {
  const card = document.createElement("article"); card.className = `task-card ${task.state}${task.active ? " active" : ""}`;
  const heading = document.createElement("div"); heading.className = "task-card-heading";
  const identity = document.createElement("div");
  const name = document.createElement("strong"); name.textContent = task.inputName;
  const path = document.createElement("span"); path.textContent = task.inputPath; identity.append(name, path);
  heading.append(identity, badge(taskStateName(task), task.state));
  const progressRow = document.createElement("div"); progressRow.className = "task-progress-row";
  const progress = document.createElement("div"); progress.className = "task-progress";
  const fill = document.createElement("span"); fill.style.width = `${Math.round(task.overallProgress * 100)}%`; progress.append(fill);
  const progressText = document.createElement("span"); progressText.textContent =
    `${Math.round(task.overallProgress * 100)}% · ${task.completedStages}/${task.totalStages} 阶段`;
  progressRow.append(progress, progressText);
  const stages = document.createElement("div"); stages.className = "task-stages";
  for (const stage of task.stages) {
    const item = document.createElement("span"); item.className = `task-stage ${stage.state}`;
    item.textContent = stageName(stage.name); item.title = stage.error?.message ?? `${Math.round(stage.progress * 100)}%`;
    stages.append(item);
  }
  card.append(heading, progressRow, stages);
  if (task.failure) { const failure = document.createElement("p"); failure.className = "task-failure";
    failure.textContent = `${stageName(task.failure.stage)}：${task.failure.message}`; card.append(failure); }
  const footer = document.createElement("div"); footer.className = "task-card-footer";
  const meta = document.createElement("span"); meta.textContent =
    `${task.abcFiles} 个 ABC · ${formatTime(task.updatedAt)} · ${task.pipelineId.slice(0, 8)}`;
  const actions = document.createElement("div"); actions.className = "task-card-actions";
  if (task.canResume) { const resume = document.createElement("button"); resume.className = "small-button";
    resume.textContent = task.state === "failed" ? "重试" : "继续分析";
    resume.addEventListener("click", () => { void taskAction(task, "resume"); }); actions.append(resume); }
  if (task.canCancel) { const cancel = document.createElement("button"); cancel.className = "small-button danger-button";
    cancel.textContent = "取消"; cancel.addEventListener("click", () => { void taskAction(task, "cancel"); }); actions.append(cancel); }
  if (task.sourceReady || task.state === "completed") {
    const open = document.createElement("button"); open.className = "small-button";
    open.textContent = task.active ? "浏览源码" : task.resultProjectId ? "打开当前结果" : "打开结果";
    open.addEventListener("click", () => { void openTaskResult(task.resultProjectId ?? task.pipelineId, !task.sourceReady); });
    actions.append(open);
  }
  footer.append(meta, actions); card.append(footer); return card;
}

async function openTaskResult(pipelineId, refresh) {
  try {
    const response = await api(refresh ? "/api/projects?refresh=1" : "/api/projects"); state.projects = response.projects;
    if (!state.projects.some((project) => project.id === pipelineId)) throw new Error("该任务尚未生成可打开的源码结果");
    await loadProject(pipelineId);
  } catch (error) { setTaskMessage(`打开失败：${error.message}`, true); }
}

function setTaskBusy(busy) {
  elements["task-start-button"].disabled = busy;
  elements["task-start-button"].textContent = busy ? "正在导入…" : "导入并开始";
}

function setTaskMessage(message, error) {
  const target = elements["task-action-message"]; target.hidden = message.length === 0;
  target.textContent = message; target.classList.toggle("error", error);
}

function openExportPanel() {
  if (!state.capabilities.exportControl || state.project === null) return;
  enterTaskGroup("export"); elements["export-panel"].hidden = false;
  elements["function-title"].textContent = "导出与完整性校验";
  elements["function-meta"].replaceChildren(); appendMeta(state.project.name, "CLI 与界面共用同一导出格式");
  elements["copy-button"].disabled = true; elements["download-button"].disabled = true;
  elements["xref-button"].disabled = true;
  void loadExportPlan();
}

async function loadExportPlan() {
  if (state.project === null) return;
  state.exportPlanRequest?.abort(); state.exportPlanRequest = new AbortController();
  const target = elements["export-plan"]; target.classList.remove("error");
  target.textContent = "正在计算预计空间…";
  try {
    const parameters = new URLSearchParams({ pipeline: state.project.id,
      contents: elements["export-contents"].value });
    const plan = await api(`/api/exports/plan?${parameters}`, state.exportPlanRequest.signal);
    const missing = plan.missing.length === 0 ? "所需产物齐全" : `缺少 ${plan.missing.length.toLocaleString()} 项`;
    target.textContent = `预计 ${plan.estimatedFiles.toLocaleString()} 个文件 · ${formatBytes(plan.estimatedBytes)}；` +
      `源码函数 ${plan.quality.emittedFunctions.toLocaleString()} / ${plan.quality.functions.toLocaleString()}；${missing}`;
    elements["export-start-button"].disabled = plan.pipelineState === "running" || plan.pipelineState === "cancelling";
  } catch (error) {
    if (error.name === "AbortError") return;
    target.textContent = `无法预估：${error.message}`; target.classList.add("error");
  }
}

async function startExport() {
  if (state.project === null) return;
  setExportBusy(true); setExportMessage("正在生成原子导出快照并校验全部文件…", false);
  elements["export-result"].hidden = true;
  try {
    const outputPath = elements["export-output-path"].value.trim() || undefined;
    const result = await mutationApi("/api/exports", { pipelineId: state.project.id,
      contents: elements["export-contents"].value, outputPath });
    if (outputPath === undefined) elements["export-output-path"].value = result.outputDirectory;
    renderExportResult(result, result.verification);
    setExportMessage(result.verification.valid ? "导出完成，哈希和文件清单校验通过" : "导出完成，但完整性校验失败", !result.verification.valid);
  } catch (error) { setExportMessage(`导出失败：${error.message}`, true); }
  finally { setExportBusy(false); }
}

async function verifyExport() {
  const outputPath = elements["export-output-path"].value.trim();
  if (outputPath.length === 0) { setExportMessage("请输入需要校验的导出目录", true); return; }
  setExportBusy(true); setExportMessage("正在重新计算文件大小和 SHA-256…", false);
  try {
    const verification = await mutationApi("/api/exports/verify", { outputPath });
    renderExportResult(null, verification);
    setExportMessage(verification.valid ? "目录校验通过" : `目录校验失败：${verification.errors.length} 个问题`, !verification.valid);
  } catch (error) { setExportMessage(`校验失败：${error.message}`, true); }
  finally { setExportBusy(false); }
}

function renderExportResult(result, verification) {
  const target = elements["export-result"]; target.replaceChildren(); target.hidden = false;
  const rows = result === null ? [
    ["目录", verification.directory], ["快照", verification.snapshotId ?? "无法读取"],
    ["完整性", verification.valid ? "通过" : "失败"],
    ["已校验", `${verification.checkedFiles.toLocaleString()} 个文件 · ${formatBytes(verification.checkedBytes)}`],
  ] : [
    ["目录", result.outputDirectory], ["快照", result.snapshotId], ["内容", exportContentsName(result.contents)],
    ["文件", `${result.files.toLocaleString()} 个 · ${formatBytes(result.byteSize)}`],
    ["源码函数", `${result.quality.emittedFunctions.toLocaleString()} / ${result.quality.functions.toLocaleString()}`],
    ["完整性", verification.valid ? "通过" : "失败"],
  ];
  for (const [label, value] of rows) target.append(detailRow(label, String(value)));
  for (const error of verification.errors.slice(0, 20)) {
    const item = document.createElement("p"); item.className = "export-error"; item.textContent = error; target.append(item);
  }
  elements["view-status"].textContent = verification.valid ? "导出校验通过" : "导出校验失败";
}

function setExportBusy(busy) {
  elements["export-start-button"].disabled = busy; elements["export-verify-button"].disabled = busy;
  elements["export-start-button"].textContent = busy ? "处理中…" : "开始导出";
}

function setExportMessage(message, error) {
  const target = elements["export-action-message"]; target.hidden = message.length === 0;
  target.textContent = message; target.classList.toggle("error", error);
}

function exportContentsName(value) {
  return value === "source" ? "仅源码" : value === "analysis" ? "完整分析证据" : "标准可追溯";
}

async function openDiagnosticsPanel() {
  if (!state.capabilities.projectQueries || state.project === null) return;
  enterTaskGroup(state.diagnosticMode); elements["diagnostics-panel"].hidden = false;
  elements["function-title"].textContent = "分析诊断与历史";
  elements["function-meta"].replaceChildren(); appendMeta(state.project.name, "只读取已有分析记录");
  elements["copy-button"].disabled = true; elements["download-button"].disabled = true;
  elements["xref-button"].disabled = true;
  await loadDiagnosticMode();
}

async function loadDiagnosticMode(refresh = false) {
  const diagnostics = state.diagnosticMode === "diagnostics";
  elements["diagnostic-toolbar"].hidden = !diagnostics;
  elements["diagnostic-list"].hidden = !diagnostics;
  elements["diagnostic-more-button"].hidden = true;
  elements["history-list"].hidden = diagnostics;
  if (diagnostics) await loadDiagnostics(false);
  else await loadHistory(refresh);
}

async function loadDiagnostics(append) {
  if (state.project === null) return;
  const cursor = append ? state.diagnosticPage?.nextCursor : null;
  if (append && cursor === null) return;
  if (!append) { state.diagnosticRequest?.abort(); state.diagnosticRequest = new AbortController(); }
  elements["diagnostic-summary"].textContent = "正在读取诊断…";
  try {
    const parameters = new URLSearchParams({ pipeline: state.project.id, limit: "100" });
    const text = elements["diagnostic-search"].value.trim();
    if (text) parameters.set("q", text);
    if (elements["diagnostic-severity"].value) parameters.set("severity", elements["diagnostic-severity"].value);
    if (elements["diagnostic-stage"].value) parameters.set("stage", elements["diagnostic-stage"].value);
    if (elements["diagnostic-history"].checked) parameters.set("history", "1");
    if (cursor) parameters.set("cursor", cursor);
    const page = await api(`/api/query/diagnostics?${parameters}`, state.diagnosticRequest?.signal);
    if (append && state.diagnosticPage !== null) {
      page.items = [...state.diagnosticPage.items, ...page.items];
      page.pipelineDiagnostics = state.diagnosticPage.pipelineDiagnostics;
    }
    state.diagnosticPage = page; renderDiagnostics();
  } catch (error) {
    if (error.name === "AbortError") return;
    if (append && error.code === "STALE_CURSOR") { state.diagnosticPage = null; return loadDiagnostics(false); }
    elements["diagnostic-summary"].textContent = `诊断读取失败：${error.message}`;
  }
}

function renderDiagnostics() {
  const page = state.diagnosticPage; const list = elements["diagnostic-list"]; list.replaceChildren();
  if (page === null) return;
  const total = page.total + page.pipelineDiagnostics.length;
  elements["diagnostic-summary"].textContent = `${total.toLocaleString()} 条${page.currentOnly ? "当前诊断" : "诊断（含旧批次）"}${page.scopeComplete === false ? " · 仅已生成源码，尚未覆盖全应用" : ""}`;
  for (const item of page.pipelineDiagnostics) list.append(pipelineDiagnosticRow(item));
  for (const item of page.items) list.append(diagnosticRow(item));
  if (total === 0) list.append(messageNode("当前筛选条件下没有诊断"));
  elements["diagnostic-more-button"].hidden = page.nextCursor === null;
  elements["view-status"].textContent = `诊断索引 · ${page.items.length.toLocaleString()} 条已载入`;
}

function diagnosticRow(item) {
  const row = document.createElement("article"); row.className = `diagnostic-row ${item.severity}`;
  const heading = document.createElement("div"); heading.className = "diagnostic-row-heading";
  const title = document.createElement("strong"); title.textContent = item.title;
  heading.append(badge(severityName(item.severity), item.severity), title, badge(stageName(item.stage), "stage"));
  const code = document.createElement("code"); code.textContent = item.code;
  const message = document.createElement("p"); message.textContent = item.message;
  const context = document.createElement("div"); context.className = "diagnostic-context";
  context.textContent = [item.sourcePath, item.functionName ?? item.functionKey, item.pc === null ? null : `PC ${item.pc}`]
    .filter(Boolean).join(" · ");
  row.append(heading, code, message, context);
  if (item.recoveryAction) { const recovery = document.createElement("div"); recovery.className = "diagnostic-recovery";
    recovery.textContent = `处理方式：${item.recoveryAction}`; row.append(recovery); }
  if (item.functionKey) { row.classList.add("clickable"); row.tabIndex = 0;
    const open = () => { void openIndexedSource(item.functionKey); };
    row.addEventListener("click", open); row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") open();
    }); }
  return row;
}

function pipelineDiagnosticRow(item) {
  return diagnosticRow({ ...item, title: "分析任务未正常完成", functionKey: null, functionName: null,
    sourcePath: item.inputName, pc: null, recoveryAction: "查看历史中的失败阶段后重新运行该阶段" });
}

async function loadHistory(refresh) {
  if (state.project === null) return;
  elements["diagnostic-summary"].textContent = "正在读取分析历史…";
  try {
    const path = `/api/query/history?pipeline=${enc(state.project.id)}${refresh ? `&_=${Date.now()}` : ""}`;
    state.history = await api(path); renderHistory();
  } catch (error) { elements["diagnostic-summary"].textContent = `历史读取失败：${error.message}`; }
}

function renderHistory() {
  const value = state.history; const list = elements["history-list"]; list.replaceChildren(); if (value === null) return;
  elements["diagnostic-summary"].textContent = `${value.pipelines.length} 次应用分析 · ${value.analysisRuns.length} 个代码分析批次`;
  for (const pipeline of value.pipelines) {
    const row = document.createElement("article"); row.className = `history-row${pipeline.selected ? " selected" : ""}`;
    const heading = document.createElement("div"); heading.className = "history-heading";
    const title = document.createElement("strong"); title.textContent = pipeline.inputName;
    heading.append(title, badge(pipelineStateName(pipeline.state), pipeline.state));
    const progress = document.createElement("div"); progress.textContent =
      `${pipeline.completedStages}/${pipeline.totalStages} 阶段 · ${pipeline.abcFiles} 个 ABC · ${formatTime(pipeline.updatedAt)}`;
    row.append(heading, progress);
    if (pipeline.failure) { const failure = document.createElement("p"); failure.className = "history-failure";
      failure.textContent = `${stageName(pipeline.failure.stage)}：${pipeline.failure.message}`; row.append(failure); }
    list.append(row);
  }
  if (value.analysisRuns.length > 0) {
    const heading = document.createElement("h3"); heading.textContent = "代码分析批次"; list.append(heading);
    for (const run of value.analysisRuns) {
      const row = document.createElement("article"); row.className = "history-row compact";
      const title = document.createElement("strong"); title.textContent = run.runKey;
      const detail = document.createElement("div"); detail.textContent =
        `${run.functions.toLocaleString()} 函数 · ${run.sources.toLocaleString()} 文件 · ${run.diagnostics.toLocaleString()} 诊断 · ${formatTime(run.createdAt)}`;
      row.append(title, detail); list.append(row);
    }
  }
  if (value.pipelines.length === 0 && value.analysisRuns.length === 0) list.append(messageNode("还没有分析历史"));
  elements["view-status"].textContent = "项目分析历史";
}

async function openIndexedEntity(entityKey) {
  if (!state.capabilities.projectQueries || state.project === null) return;
  state.queryRequest?.abort(); state.queryRequest = new AbortController(); state.annotationDetail = null; showLoading();
  try {
    const parameters = new URLSearchParams({ pipeline: state.project.id, direction: state.xrefDirection, limit: "100" });
    if (state.xrefCertainty) parameters.set("certainty", state.xrefCertainty);
    const scope = `pipeline=${enc(state.project.id)}`;
    const [xref, annotationDetail] = await Promise.all([
      api(`/api/query/xref/${enc(entityKey)}?${parameters}`, state.queryRequest.signal),
      state.capabilities.annotationControl ? api(`/api/annotations?entity=${enc(entityKey)}`, state.queryRequest.signal) : null,
    ]);
    if (xref.resolution !== "found" || xref.entity === null) throw new Error("索引实体已经不存在或存在歧义");
    let detail = null; let diagnostics = []; let callGraph = null;
    if (xref.entity.kind === "function") {
      const graphParameters = callGraphParameters();
      const [value, diagnosticPage, graph] = await Promise.all([
        api(`/api/query/function/${enc(entityKey)}?${scope}`, state.queryRequest.signal),
        api(`/api/query/diagnostics?${scope}&function=${enc(entityKey)}&limit=100`, state.queryRequest.signal),
        api(`/api/query/call-graph/${enc(entityKey)}?${graphParameters}`, state.queryRequest.signal),
      ]);
      detail = value.resolution === "found" ? value.function : null; diagnostics = diagnosticPage.items; callGraph = graph;
      try {
        const location = await api(`/api/navigation/functions/${enc(entityKey)}?project=${enc(state.project.id)}`,
          state.queryRequest.signal);
        const shard = await api(`/api/projects/${enc(location.projectId)}/units/${enc(location.unitId)}/functions/${enc(entityKey)}/diagnostics`,
          state.queryRequest.signal);
        diagnostics = mergeFunctionDiagnostics(diagnostics, shard.diagnostics);
      } catch (error) { if (error.name === "AbortError") throw error; }
    }
    state.indexedEntity = xref.entity; state.functionDetail = detail; state.xrefPage = xref;
    state.callGraph = callGraph;
    state.annotationDetail = annotationDetail;
    state.functionDiagnostics = diagnostics;
    renderQueryPanel(); if (state.navMode === "search") renderSearchResults();
  } catch (error) { if (error.name !== "AbortError") renderError(error.message); }
}

async function loadCallGraph() {
  if (state.indexedEntity?.kind !== "function" || state.project === null) return;
  state.callGraphRequest?.abort(); state.callGraphRequest = new AbortController();
  try {
    state.callGraph = await api(`/api/query/call-graph/${enc(state.indexedEntity.entityKey)}?${callGraphParameters()}`,
      state.callGraphRequest.signal);
    renderCallGraphCard();
  } catch (error) { if (error.name !== "AbortError") renderError(error.message); }
}

function callGraphParameters() {
  const parameters = new URLSearchParams({ pipeline: state.project.id, direction: state.callGraphDirection,
    depth: String(state.callGraphDepth), maxNodes: "60" });
  if (state.callGraphCertainty) parameters.set("certainty", state.callGraphCertainty);
  return parameters;
}

async function loadXrefs(append) {
  if (state.indexedEntity === null || state.project === null) return;
  const cursor = append ? state.xrefPage?.nextCursor : null; if (append && cursor === null) return;
  try {
    const parameters = new URLSearchParams({ pipeline: state.project.id, direction: state.xrefDirection, limit: "100" });
    if (state.xrefCertainty) parameters.set("certainty", state.xrefCertainty);
    if (cursor) parameters.set("cursor", cursor);
    const page = await api(`/api/query/xref/${enc(state.indexedEntity.entityKey)}?${parameters}`);
    if (append && state.xrefPage !== null) page.items = [...state.xrefPage.items, ...page.items];
    state.xrefPage = page; renderQueryPanel();
  } catch (error) {
    if (append && error.code === "STALE_CURSOR") return loadXrefs(false);
    renderError(error.message);
  }
}

function renderQueryPanel() {
  const entity = state.indexedEntity; if (entity === null) return;
  hideContentStates(); elements["query-panel"].hidden = false; elements["view-tabs"].hidden = true;
  elements["function-title"].textContent = entity.displayName ?? "<unnamed>";
  elements["function-meta"].replaceChildren(); appendMeta(kindName(entity.kind), entity.status,
    entity.sourcePath ?? "无原始源码路径");
  elements["copy-button"].disabled = true; elements["download-button"].disabled = true;
  elements["xref-button"].disabled = true; elements["open-source-button"].hidden = entity.kind !== "function";
  elements["entity-summary"].replaceChildren(
    detailRow("实体键", entity.entityKey), detailRow("原始编号", entity.originalEntityId),
    detailRow("原始名称", entity.originalDisplayName ?? entity.displayName ?? "未知"),
    detailRow("所属文件", entity.sourcePath ?? "未知"), detailRow("解析状态", entity.status));
  const analyses = state.functionDetail?.analyses ?? []; elements["analysis-summary"].replaceChildren();
  if (analyses.length > 0) for (const analysis of analyses) {
    const block = document.createElement("div"); block.className = "analysis-run";
    const title = document.createElement("strong"); title.textContent = analysis.sourceKind === "js" ? "JavaScript 输出" : "仅分析结果";
    const status = document.createElement("span"); status.textContent =
      `${analysis.decode} / ${analysis.semantics} / ${analysis.structure}`; block.append(title, status);
    for (const source of analysis.sources) {
      const path = document.createElement("span"); path.className = "analysis-path";
      path.textContent = source.sourcePath + (source.available ? "" : "（文件当前不可用）"); block.append(path);
    }
    elements["analysis-summary"].append(block);
  } else elements["analysis-summary"].append(messageNode(entity.kind === "function" ? "没有完成的源码分析 run" : "该实体没有函数分析结果"));
  renderAnnotationCard();
  for (const button of elements["xref-direction"].querySelectorAll("button"))
    button.classList.toggle("active", button.dataset.direction === state.xrefDirection);
  elements["xref-certainty"].value = state.xrefCertainty; renderXrefList();
  renderCallGraphCard();
  renderFunctionDiagnostics();
  elements["view-status"].textContent = `${kindName(entity.kind)} · 索引快照 ${state.xrefPage?.snapshotRevision?.slice(0, 19) ?? "未知"}`;
  elements["content-area"].scrollTo({ top: 0 });
}

function renderAnnotationCard() {
  const card = elements["annotation-card"], detail = state.annotationDetail, entity = state.indexedEntity;
  card.hidden = !state.capabilities.annotationControl || entity === null;
  if (card.hidden) return;
  const current = new Map((detail?.current ?? []).map((item) => [item.kind, item.value]));
  elements["annotation-revision"].textContent = `revision ${detail?.revision ?? 0}`;
  if (document.activeElement !== elements["annotation-rename"])
    elements["annotation-rename"].value = current.get("rename") ?? "";
  if (document.activeElement !== elements["annotation-comment"])
    elements["annotation-comment"].value = current.get("comment") ?? "";
  const renameable = ["module", "module-record", "class", "function", "field"].includes(entity.kind);
  elements["annotation-rename"].disabled = !renameable || state.annotationBusy;
  elements["annotation-rename-save"].disabled = !renameable || state.annotationBusy;
  elements["annotation-rename-clear"].disabled = !current.has("rename") || state.annotationBusy;
  elements["annotation-comment-clear"].disabled = !current.has("comment") || state.annotationBusy;
  for (const id of ["annotation-rename-undo", "annotation-comment-undo", "annotation-comment",
    "annotation-comment-save"]) elements[id].disabled = state.annotationBusy;
  const history = elements["annotation-history"]; history.replaceChildren();
  for (const item of (detail?.history ?? []).slice(0, 8)) {
    const row = document.createElement("div"); row.className = "annotation-history-row";
    const revision = document.createElement("span"); revision.textContent = `r${item.revision}`;
    const operation = document.createElement("span"); operation.textContent = annotationOperationName(item.operation);
    const value = document.createElement("code"); value.textContent = item.value ?? "（清除）";
    const kind = document.createElement("span"); kind.textContent = item.kind === "rename" ? "名称" : "批注";
    row.append(revision, kind, value, operation); history.append(row);
  }
}

async function saveAnnotation(kind) {
  const entityKey = state.indexedEntity?.entityKey; if (!entityKey) return;
  const value = elements[kind === "rename" ? "annotation-rename" : "annotation-comment"].value;
  if (value.trim().length === 0) { setAnnotationMessage(kind === "rename" ? "名称不能为空" : "批注不能为空", true); return; }
  await performAnnotationMutation("/api/annotations", { entityKey, kind, value }, "已保存");
}

async function clearAnnotation(kind) {
  const entityKey = state.indexedEntity?.entityKey; if (!entityKey) return;
  await performAnnotationMutation("/api/annotations/clear", { entityKey, kind }, "已清除，可使用撤销恢复");
}

async function undoAnnotation(kind) {
  const entityKey = state.indexedEntity?.entityKey; if (!entityKey) return;
  await performAnnotationMutation("/api/annotations/undo", { entityKey, kind }, "已撤销最近一次操作");
}

async function performAnnotationMutation(path, body, successMessage) {
  const entityKey = state.indexedEntity?.entityKey; if (!entityKey) return;
  state.annotationBusy = true; renderAnnotationCard(); setAnnotationMessage("正在提交 overlay…", false);
  try {
    state.annotationDetail = await mutationApi(path, body); setAnnotationMessage(successMessage, false);
    viewCache.invalidateProject(state.project?.id);
    await Promise.all([openIndexedEntity(entityKey), refreshSourceTreeNames()]);
  } catch (error) { setAnnotationMessage(error.message, true); }
  finally { state.annotationBusy = false; renderAnnotationCard(); }
}

async function refreshSourceTreeNames() {
  if (state.project === null || state.unit === null || state.tree === null) return;
  const selectedFileId = state.selectedFile?.id, selectedFunctionId = state.selectedFunction?.id;
  const tree = await api(`/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}/tree`);
  let selectedFile = selectedFileId === undefined ? null : tree.files.find((file) => file.id === selectedFileId) ?? null;
  if (selectedFile?.lazy) {
    const detail = await api(`/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}/files/${enc(selectedFile.id)}`);
    const index = tree.files.findIndex((file) => file.id === detail.id);
    if (index >= 0) tree.files[index] = detail; selectedFile = detail;
  }
  state.tree = tree;
  if (selectedFile !== null) state.selectedFile = selectedFile;
  if (selectedFunctionId !== undefined && selectedFile !== null) state.selectedFunction = sourceFileFunctions(selectedFile)
    .find((fn) => fn.id === selectedFunctionId) ?? state.selectedFunction;
  renderSourceTree();
}

function sourceFileFunctions(file) {
  return [...file.classes.flatMap((item) => [item.constructor, ...item.methods]),
    ...file.functions, ...file.internalFunctions];
}

function setAnnotationMessage(message, error) {
  const target = elements["annotation-message"]; target.hidden = message.length === 0;
  target.textContent = message; target.classList.toggle("error", error);
}

function annotationOperationName(value) {
  return value === "undo" ? "撤销" : value === "clear" ? "清除" : "保存";
}

let callGraphRenderVersion = 0;

function renderCallGraphCard() {
  const graph = state.callGraph; const visible = state.indexedEntity?.kind === "function";
  elements["callgraph-card"].hidden = !visible;
  if (!visible) return;
  for (const button of elements["callgraph-direction"].querySelectorAll("button"))
    button.classList.toggle("active", button.dataset.direction === state.callGraphDirection);
  elements["callgraph-depth"].value = String(state.callGraphDepth);
  elements["callgraph-certainty"].value = state.callGraphCertainty;
  if (graph === null) {
    elements["callgraph-summary"].textContent = "正在读取";
    elements["callgraph-note"].textContent = "";
    elements["callgraph-svg"].replaceChildren(); return;
  }
  elements["callgraph-summary"].textContent = `${graph.nodes.length.toLocaleString()} 个节点 · ${graph.edges.length.toLocaleString()} 条边`;
  elements["callgraph-note"].textContent = graph.truncated ?
    `图已按 ${graph.maxNodes} 个节点截断，另有 ${graph.omittedCallsites.toLocaleString()} 个调用点未展开。` :
    `显示根函数周围 ${graph.depth} 层；边上的数字表示相同调用关系的调用点数量。`;
  const coverageNote = indexCoverageNote(graph);
  if (coverageNote) elements["callgraph-note"].textContent += ` ${coverageNote}`;
  if (graph.dynamicDispatchComplete === false) elements["callgraph-note"].textContent += " 动态调用仍可能有未解析目标。";
  const version = ++callGraphRenderVersion; void drawCallGraph(graph, version);
}

function renderFunctionDiagnostics() {
  const list = elements["function-diagnostic-list"]; list.replaceChildren();
  elements["function-diagnostic-count"].textContent = `${state.functionDiagnostics.length} 条`;
  if (state.functionDiagnostics.length === 0) list.append(messageNode("该函数没有记录诊断"));
  else for (const item of state.functionDiagnostics) list.append(diagnosticRow(item));
}

function mergeFunctionDiagnostics(indexed, shard) {
  const result = [...indexed]; const keys = new Set(indexed.map(diagnosticKey));
  for (const item of shard ?? []) {
    const presented = { ...item, title: diagnosticTitle(item.code), functionKey: item.functionKey ?? null,
      functionName: null, sourcePath: null, pc: item.originalPc ?? null };
    const key = diagnosticKey(presented); if (!keys.has(key)) { keys.add(key); result.push(presented); }
  }
  return result;
}

function diagnosticKey(item) { return [item.code, item.stage, item.message, item.pc ?? item.originalPc ?? ""].join("\0"); }

function renderXrefList() {
  const page = state.xrefPage, list = elements["xref-list"]; list.replaceChildren();
  elements["xref-total"].textContent = page === null ? "0" : page.total === null ?
    `已加载 ${page.items.length} 条${page.nextCursor ? "，可继续加载" : ""}` : `${page.total.toLocaleString()} 条`;
  const coverageNote = indexCoverageNote(page);
  if (coverageNote) list.append(messageNode(coverageNote));
  if ((page?.items.length ?? 0) === 0 && !coverageNote) list.append(messageNode("没有符合条件的已记录引用"));
  for (const item of page?.items ?? []) list.append(xrefRow(item));
  elements["xref-more-button"].hidden = page?.nextCursor == null;
}

function indexCoverageNote(page) {
  const coverage = page?.coverage;
  if (coverage?.requiresReindex) return "当前项目索引需要重建。";
  if (coverage?.scanComplete !== false) return "";
  if (!(coverage.totalFunctions > 0)) return "索引扫描尚未完成。";
  return `索引扫描尚未完成，已提交 ${coverage.indexedFunctions.toLocaleString()} / ${coverage.totalFunctions.toLocaleString()} 个函数。`;
}

function xrefRow(item) {
  const row = document.createElement("article"); row.className = "xref-row";
  const badges = document.createElement("div"); badges.className = "xref-badges";
  badges.append(badge(item.directions.includes("incoming") ? "引用者" : "被引用", "direction"),
    badge(certaintyName(item.certainty), item.certainty), badge(relationName(item.relation), "relation"));
  const path = document.createElement("div"); path.className = "xref-path";
  const source = entityButton(item.sourceKey, item.sourceName ?? item.sourceKey);
  const arrow = document.createElement("span"); arrow.textContent = "→";
  const target = item.targetKey === null ? document.createElement("span") :
    entityButton(item.targetKey, item.targetName ?? item.targetKey);
  if (item.targetKey === null) target.textContent = item.targetText ?? "<未解析>";
  path.append(source, arrow, target);
  const site = document.createElement("div"); site.className = "xref-site";
  site.textContent = item.pc === null ? `模块 / 继承关系 · ${item.siteId}` : `PC ${item.pc} · ${item.siteId}`;
  if (state.unit?.id === "on-demand" && item.pc !== null) {
    const jump = document.createElement("button"); jump.textContent = "打开调用位置";
    jump.addEventListener("click", () => { void workflow.navigateEntity(item.sourceKey, item.pc); }); site.append(jump);
  }
  row.append(badges, path, site); return row;
}

function entityButton(entityKey, label) {
  const button = document.createElement("button"); button.className = "entity-link"; button.textContent = label;
  button.addEventListener("click", () => openIndexedEntity(entityKey)); return button;
}

async function openIndexedSource(entityKey) {
  if (state.unit?.id === "on-demand") { await workflow.navigateEntity(entityKey); return; }
  if (state.project === null) return;
  try {
    const location = await api(`/api/navigation/functions/${enc(entityKey)}?project=${enc(state.project.id)}`);
    if (state.project.id !== location.projectId) await loadProject(location.projectId);
    if (state.unit?.id !== location.unitId) await selectUnit(location.unitId);
    const position = state.tree?.files.findIndex((item) => item.id === location.file.id) ?? -1;
    if (position >= 0) state.tree.files[position] = location.file;
    setNavigationMode("tree"); selectFunction(location.file, location.function, "source");
  } catch (error) { renderError(`无法打开源码：${error.message}`); }
}

async function handleCodeMappingClick(event) {
  const result = state.viewResult;
  if (result === null || state.project === null || state.unit === null) return;
  const offset = event.offset;
  if (offset === null) return;
  const source = result.mapping?.source;
  const instructions = result.mapping?.instructions ?? [];
  let path = null; let emptyMessage = "该位置没有来源映射";
  if (source?.exact === true && source.contentOffset !== null) {
    const absoluteOffset = source.contentOffset + offset;
    const base = `/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}`;
    path = `${base}/files/${enc(source.fileId)}/origins?offset=${absoluteOffset}${result.sourceId ? `&sourceId=${enc(result.sourceId)}` : ""}`;
  } else if (instructions.length > 0 && state.selectedFunction !== null) {
    const instruction = instructions.find((item) => item.start <= offset && offset <= item.end);
    if (instruction === undefined) return;
    const base = `/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}`;
    path = `${base}/functions/${enc(state.selectedFunction.id)}/generated?pc=${enc(instruction.pc)}`;
    emptyMessage = `PC ${instruction.pc} 没有生成源码范围`;
  }
  if (path === null) return;
  state.mappingRequest?.abort(); state.mappingRequest = new AbortController();
  state.mappingMessage = "正在查询来源映射…"; renderMappingPanel();
  try {
    const response = await api(path, state.mappingRequest.signal);
    const items = response.origins ?? response.ranges ?? [];
    state.mappingItems = items; state.mappingIndex = 0;
    state.mappingMessage = items.length === 0 ? emptyMessage : "";
    renderView();
  } catch (error) {
    if (error.name === "AbortError") return;
    state.mappingItems = []; state.mappingIndex = 0;
    state.mappingMessage = error.code === "SOURCE_MAPPING_NOT_FOUND" ? "当前产物没有保留该来源映射" :
      `来源映射读取失败：${error.message}`;
    renderView();
  }
}

function moveMapping(delta) {
  if (state.mappingItems.length < 2) return;
  state.mappingIndex = (state.mappingIndex + delta + state.mappingItems.length) % state.mappingItems.length;
  renderView();
}

function clearMapping(render) {
  state.mappingRequest?.abort(); state.mappingRequest = null; state.mappingItems = [];
  state.mappingIndex = 0; state.mappingMessage = "";
  if (render && state.viewResult !== null) renderView(); else renderMappingPanel();
}

function currentMapping() { return state.mappingItems[state.mappingIndex] ?? null; }

async function openMappingSource() {
  if (state.selectedFunction === null && state.selectedFile === null) return;
  state.view = "runtime"; updateTabs();
  if (state.selectedFunction !== null) await loadFunctionView(); else await loadFileView();
}

async function openAssetEvidence(target) {
  try {
    const { projectId, ready, analysisKey } = await api("/api/api-assets/status");
    if (!ready || projectId !== target.projectId || analysisKey !== target.analysisKey || state.project?.id !== projectId)
      throw new Error("项目索引已变化，请在当前结果中重新选择调用点");
    if (target.kind === "configuration") {
      await packageBrowser.openEvidence(target.fileId, target.pointer);
      return;
    }
    if (target.view === "source") {
      await workflow.navigateEntity(target.entityKey);
      return;
    }
    const location = await api(`/api/navigation/functions/${enc(target.entityKey)}?project=${enc(projectId)}`);
    if (state.unit?.id !== location.unitId) await selectUnit(location.unitId);
    setNavigationMode("tree");
    await selectFunction(location.file, location.function, "bytecode", false, target.pc);
    const instruction = state.viewResult?.mapping?.instructions?.find(item => Number(item.pc) === target.pc);
    if (instruction) sourceEditor.reveal(instruction.start, instruction.end);
  } catch (error) {
    document.getElementById("source-command-status").textContent = error.message;
  }
}

async function openMappingBytecode() {
  const mapping = currentMapping();
  if (mapping === null || state.project === null || !state.unit?.availableViews.includes("bytecode")) return;
  if (state.selectedFunction?.id === mapping.functionKey && state.selectedFile !== null) {
    selectFunction(state.selectedFile, state.selectedFunction, "bytecode", true); return;
  }
  const saved = { items: state.mappingItems, index: state.mappingIndex, message: state.mappingMessage };
  try {
    const location = await api(`/api/navigation/functions/${enc(mapping.functionKey)}?project=${enc(state.project.id)}`);
    if (state.project.id !== location.projectId) await loadProject(location.projectId);
    if (state.unit?.id !== location.unitId) await selectUnit(location.unitId);
    const position = state.tree?.files.findIndex((item) => item.id === location.file.id) ?? -1;
    if (position >= 0) state.tree.files[position] = location.file;
    state.mappingItems = saved.items; state.mappingIndex = saved.index; state.mappingMessage = saved.message;
    setNavigationMode("tree"); selectFunction(location.file, location.function, "bytecode", true);
  } catch (error) {
    state.mappingItems = saved.items; state.mappingIndex = saved.index; state.mappingMessage = saved.message;
    state.mappingMessage = `无法打开字节码：${error.message}`; renderMappingPanel();
  }
}

function detailRow(label, value) {
  const row = document.createElement("div"); const key = document.createElement("span"); const text = document.createElement("code");
  key.textContent = label; text.textContent = value; row.append(key, text); return row;
}
function badge(text, kind) { const node = document.createElement("span"); node.className = `xref-badge ${kind}`; node.textContent = text; return node; }
function messageNode(text) { const node = document.createElement("div"); node.className = "list-empty"; node.textContent = text; return node; }
function diagnosticTitle(code) { return ({ UNDECODED_CODE_TAIL: "函数末尾仍有未解码字节",
  INVALID_INSTRUCTION_STREAM: "指令流无法完整解码", INVALID_BRANCH_TARGET: "跳转目标无效",
  INVALID_TRY_RANGE: "异常处理范围无效", INVALID_HANDLER_RANGE: "异常处理入口无效",
  FUNCTION_BUILD_FAILED: "函数控制流构建失败", RAW_GRAPH_BINDING_AMBIGUOUS: "原始指令与控制流绑定不唯一",
  RAW_GRAPH_BINDING_UNAVAILABLE: "缺少原始指令与控制流绑定", PRINT_UNREPRESENTABLE: "部分结构无法表示为可读源码",
  NO_BODY: "函数没有可分析的函数体", OPAQUE_OPERATION: "存在尚未支持的操作",
  DEGRADED_REGION: "局部结构已降级输出", UNCLASSIFIED_TRANSFER: "存在未分类的控制流转移",
  UNRESOLVED_PHI: "分支合并值未能消除" })[code] ?? "分析诊断"; }
function severityName(value) { return value === "error" ? "错误" : value === "warning" ? "警告" : "信息"; }
function stageName(value) { return ({ import: "导入", decode: "解码", semantics: "语义", structure: "结构",
  print: "源码输出", validation: "验证", export: "导出", inspect: "检查", profile: "版本识别",
  raw: "原始字节码", "raw-graph": "原始字节码", cfg: "控制流", "application-cfg": "全应用控制流", sir: "中间表示",
  "module-bindings": "模块绑定", "recovery-context": "恢复上下文", source: "源码生成", catalog: "源码目录",
  ready: "目录可用", complete: "完成", index: "索引", link: "跨包链接", process: "分析进程", preparation: "准备" })[value] ?? value; }
function pipelineStateName(value) { return ({ pending: "等待中", running: "分析中", cancelling: "取消中",
  completed: "已完成", failed: "失败", cancelled: "已取消" })[value] ?? value; }
function taskStateName(task) {
  if (task.failure?.code === "ABC_ENCRYPTED") return "检测到加密";
  return task.active && task.state === "pending" ? "启动中" : pipelineStateName(task.state);
}
function formatTime(value) { const date = new Date(value); return Number.isNaN(date.valueOf()) ? value : date.toLocaleString(); }
function kindName(kind) { return ({ function: "函数", class: "类", field: "字段", string: "字符串", module: "模块",
  "module-record": "模块记录", "literal-array": "常量数组" })[kind] ?? kind; }
function certaintyName(value) { return value === "exact" ? "确定" : value === "candidate" ? "候选" : "未解析"; }
function relationName(value) { return ({ call: "调用", construct: "构造", function: "函数", read: "读取",
  write: "写入", string: "字符串", class: "类", extends: "继承", field: "字段", module: "模块",
  import: "导入", export: "导出", "system-api": "系统接口", unknown: "未知" })[value] ?? value; }

async function loadProjects(refresh) {
  if (refresh) viewCache.clear();
  setTopBusy(true);
  try {
    const response = await api(`/api/projects${refresh ? "?refresh=1" : ""}`);
    state.projects = response.projects;
    if (state.projects.length === 0) {
      state.project = null; state.unit = null; state.tree = null; renderNoProjects(); return;
    }
    const preferred = state.project && state.projects.some((project) => project.id === state.project.id)
      ? state.project.id : state.projects[0].id;
    await loadProject(preferred);
  } catch (error) { showGlobalError(error); }
  finally { setTopBusy(false); }
}

async function loadProject(projectId) {
  if (state.project?.id !== projectId) viewCache.clear();
  setTopBusy(true);
  try {
    state.project = await api(`/api/projects/${enc(projectId)}`); updateProjectDeleteButton();
    const preferred = state.unit && state.project.units.some((unit) => unit.id === state.unit.id)
      ? state.unit.id : state.project.units[0]?.id;
    if (preferred) await selectUnit(preferred);
  } catch (error) { showGlobalError(error); }
  finally { setTopBusy(false); }
}

async function deleteSelectedProject(desktop) {
  const selected = state.project; if (selected === null) return;
  const button = elements["desktop-delete-project-button"]; button.disabled = true;
  try {
    const result = await desktop.deleteProject(selected.id);
    if (!result.deleted) { elements["connection-status"].textContent = "已取消删除"; return; }
    elements["connection-status"].textContent = result.scope === "analysis" ? `“${result.name}”的历史结果已按计划清理` : `“${result.name}”已移到废纸篓`;
    if (result.scope === "analysis") {
      viewCache.clear();
      state.project = null; state.unit = null; state.tree = null;
      await loadProjects(true);
    }
  } catch (error) { elements["connection-status"].textContent = `删除失败：${error.message}`; }
  finally { updateProjectDeleteButton(); }
}

function updateProjectDeleteButton() {
  const button = elements["desktop-delete-project-button"];
  if (button !== null) button.disabled = state.project === null;
}

async function selectUnit(unitId) {
  state.unit = state.project.units.find((unit) => unit.id === unitId) ?? null;
  state.tree = null; state.selectedFile = null; state.selectedFunction = null; state.viewResult = null;
  state.indexedEntity = null; state.functionDetail = null; state.xrefPage = null; state.callGraph = null;
  state.searchPage = null;
  state.functionDiagnostics = []; state.diagnosticPage = null; state.history = null;
  clearMapping(false);
  elements["function-search"].value = ""; state.query = ""; elements["view-tabs"].hidden = false;
  renderSummary(); renderSelectionHeader(); renderTreeLoading(); renderEmpty(); updateTabs();
  await loadSourceTree();
}

async function loadSourceTree() {
  if (state.project === null || state.unit === null) return;
  state.treeRequest?.abort(); state.treeRequest = new AbortController();
  try {
    state.tree = await api(`/api/projects/${enc(state.project.id)}/units/${enc(state.unit.id)}/tree`, state.treeRequest.signal);
    renderSourceTree();
    if (state.tree.files.length > 0) selectFile(state.tree.files[0]);
    else renderEmpty();
  } catch (error) {
    if (error.name !== "AbortError") showGlobalError(error);
  }
}

function renderTreeLoading() {
  elements["function-list"].replaceChildren();
  const loading = document.createElement("div"); loading.className = "tree-loading"; loading.textContent = "正在整理源码目录…";
  elements["function-list"].append(loading); elements["function-count"].textContent = "…";
}

function renderSourceTree() {
  if (state.navMode === "package") return;
  if (state.navMode !== "tree") return renderSearchResults();
  const container = elements["function-list"]; container.replaceChildren(); state.visibleFunctions = [];
  if (state.tree === null) { elements["function-count"].textContent = "0"; return; }
  const packages = Array.isArray(state.tree.packages) ? state.tree.packages : [];
  const multiPackage = packages.length >= 2;
  elements["function-count"].textContent = multiPackage
    ? `${packages.length} 包 · ${state.tree.files.length} 文件`
    : state.tree.lazyFiles
      ? `${state.tree.files.length} 文件 · 类和方法按需加载`
      : `${state.tree.files.length} 文件 · ${state.tree.classCount} 类`;
  const singleMissing = packages.length === 1 ? (packages[0].missingDependencies ?? []) : [];
  elements["function-count"].title = singleMissing.length > 0
    ? `当前包的 module.json 声明了未导入依赖：${singleMissing.map(d => d.moduleName).join(", ")}`
    : "";
  const filteredFiles = state.tree.files.filter(fileMatchesQuery);
  if (filteredFiles.length === 0) {
    const empty = document.createElement("div"); empty.className = "list-empty";
    empty.textContent = state.query ? "没有匹配的文件、类或方法" : "该单元没有可归属的源码";
    container.append(empty); return;
  }
  if (!multiPackage) {
    const root = buildDirectoryTree(filteredFiles);
    renderDirectoryChildren(container, root, 0, "");
    return;
  }
  const filesByPkg = new Map();
  for (const file of filteredFiles) {
    const key = file.packageId ?? "__other__";
    const list = filesByPkg.get(key);
    if (list) list.push(file);
    else filesByPkg.set(key, [file]);
  }
  for (const [pkgIndex, pkg] of packages.entries()) {
    const pkgFiles = filesByPkg.get(pkg.id) ?? [];
    if (state.query && pkgFiles.length === 0) continue;
    const containsSelected = state.selectedFile?.packageId === pkg.id;
    const details = document.createElement("details");
    details.className = `tree-group package-root${containsSelected ? " selected-branch" : ""}`;
    details.open = state.query.length > 0 || containsSelected || (state.selectedFile === null && pkgIndex === 0);
    const summary = document.createElement("summary");
    summary.className = "tree-row package-summary";
    const kindBadge = document.createElement("span");
    kindBadge.className = `pkg-badge pkg-kind-${pkg.kind}`;
    kindBadge.textContent = String(pkg.kind || "pkg").toUpperCase();
    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = pkg.name;
    const metaParts = [pkg.bundleName, pkg.moduleName && pkg.name !== `${pkg.moduleName}.${pkg.kind}` ? `模块 ${pkg.moduleName}` : null, `${pkg.fileCount} 文件`]
      .filter(Boolean);
    summary.title = metaParts.join(" · ");
    const trailing = document.createElement("span");
    trailing.className = "pkg-trailing";
    if (pkg.missingDependencies?.length > 0) {
      const miss = document.createElement("span");
      miss.className = "pkg-missing-badge";
      miss.textContent = `缺 ${pkg.missingDependencies.length}`;
      miss.title = `未导入的依赖模块：${pkg.missingDependencies.map(d => d.bundleName ? `${d.bundleName}/${d.moduleName}` : d.moduleName).join(", ")}`;
      trailing.append(miss);
    }
    const count = document.createElement("span");
    count.className = "tree-count";
    count.textContent = String(pkgFiles.length);
    trailing.append(count);
    if (state.capabilities.taskControl && packages.length > 1) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "pkg-remove-button";
      removeBtn.textContent = "×";
      removeBtn.title = `从项目移除 ${pkg.name}`;
      removeBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void removePackageFromProject(pkg);
      });
      trailing.append(removeBtn);
    }
    summary.append(kindBadge, label, trailing);
    details.append(summary);
    const body = document.createElement("div");
    body.className = "tree-children";
    const pkgRoot = buildDirectoryTree(pkgFiles);
    renderDirectoryChildren(body, pkgRoot, 1, "");
    details.append(body);
    container.append(details);
  }
}

function buildDirectoryTree(files) {
  const root = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/"); parts.pop(); let current = root;
    for (const part of parts) {
      if (!current.dirs.has(part)) current.dirs.set(part, { dirs: new Map(), files: [] });
      current = current.dirs.get(part);
    }
    current.files.push(file);
  }
  return root;
}

function renderDirectoryChildren(parent, node, depth, prefix) {
  for (const [name, child] of [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const path = prefix.length === 0 ? name : `${prefix}/${name}`;
    const details = document.createElement("details"); details.className = "tree-group directory";
    details.open = state.query.length > 0 || state.selectedFile?.path.startsWith(`${path}/`) === true;
    details.append(treeSummary("folder", name, countFiles(child), depth));
    const body = document.createElement("div"); body.className = "tree-children";
    renderDirectoryChildren(body, child, depth + 1, path); details.append(body); parent.append(details);
  }
  for (const file of node.files.sort((a, b) => a.name.localeCompare(b.name))) parent.append(renderFileNode(file, depth));
}

function renderFileNode(file, depth) {
  const details = document.createElement("details"), containsSelection = state.selectedFile?.id === file.id;
  details.className = `tree-group source-file${containsSelection ? " selected-branch" : ""}`;
  details.open = containsSelection || state.query.length > 0;
  const summary = treeSummary("file", file.name, file.functionCount, depth);
  summary.classList.toggle("selected", containsSelection && state.selectedFunction === null);
  summary.title = file.path; summary.addEventListener("click", () => selectFile(file)); details.append(summary);
  const body = document.createElement("div"); body.className = "tree-children";
  if (file.lazy) {
    const loading = document.createElement("div"); loading.className = "tree-loading";
    loading.textContent = containsSelection ? "正在读取类和方法…" : "打开后读取类和方法";
    body.append(loading);
  }
  const filePathMatched = state.query.length > 0 && file.path.toLocaleLowerCase().includes(state.query);
  for (const sourceClass of file.classes) {
    if (!filePathMatched && state.query && !classMatches(sourceClass, state.query) && !classPublicNames(file,sourceClass).some(name=>name.toLocaleLowerCase().includes(state.query)) &&
        ![sourceClass.constructor,...sourceClass.methods].some(fn=>functionScopeMatches(file,fn,state.query))) continue;
    const classNameMatched = state.query.length > 0 && [sourceClass.name,...classPublicNames(file,sourceClass)].some(name=>name.toLocaleLowerCase().includes(state.query));
    body.append(renderClassNode(file, sourceClass, depth + 1, filePathMatched || classNameMatched));
  }
  appendFunctionGroup(body, file, "顶层函数", file.functions, depth + 1, filePathMatched);
  const independent=independentFunctions(file);
  appendFunctionGroup(body, file, file.functionScopes?"独立与未确认归属函数":"内部函数", independent, depth + 1, filePathMatched);
  details.append(body); return details;
}

function renderClassNode(file, sourceClass, depth, showAll) {
  const functions = [sourceClass.constructor, ...sourceClass.methods].filter((fn) => showAll || functionScopeMatches(file,fn,state.query));
  state.visibleFunctions.push(...functions);
  const details = document.createElement("details"); details.className = "tree-group source-class";
  details.open = state.query.length > 0 || functions.some((fn) => ownsFunction(file,fn.id,state.selectedFunction?.id));
  const inheritance = classInheritanceLabel(sourceClass);
  const publicNames=classPublicNames(file,sourceClass);
  const summary = treeSummary("class", `${sourceClass.name}${inheritance}${publicNames.length?' · 导出 '+publicNames.join(', '):''}`, functions.length, depth);
  if (sourceClass.baseClass !== null) summary.title = sourceClass.baseClass.certainty === "exact" ?
    "父类已解析到精确实体" : sourceClass.baseClass.certainty === "candidate" ?
    "父类名来自字节码，实体尚未解析" : "字节码存在父类，但当前无法可靠解析";
  if(publicNames.length)summary.title=`${summary.title??''}\n公开名称来自模块槽绑定；原始类名：${sourceClass.originalName??sourceClass.name}`.trim();
  details.append(summary);
  const body = document.createElement("div"); body.className = "tree-children";
  for (const fn of functions) appendScopedFunction(body,file,fn,depth+1,showAll);
  details.append(body); return details;
}

function classInheritanceLabel(sourceClass) {
  const base = sourceClass.baseClass;
  if (base === null) return "";
  if (base.kind === "null") return " extends null";
  return ` extends ${base.displayName ?? "?"}`;
}

function appendFunctionGroup(parent, file, label, functions, depth, showAll) {
  const matches = functions.filter((fn) => showAll || functionScopeMatches(file,fn,state.query));
  if (matches.length === 0) return;
  state.visibleFunctions.push(...matches);
  const details = document.createElement("details"); details.className = "tree-group function-group";
  details.open = (!showAll && state.query.length > 0) || matches.some((fn) => ownsFunction(file,fn.id,state.selectedFunction?.id));
  details.append(treeSummary("group", label, matches.length, depth));
  const body = document.createElement("div"); body.className = "tree-children";
  for (const fn of matches) appendScopedFunction(body,file,fn,depth+1,showAll);
  details.append(body); parent.append(details);
}

function functionScopeMatches(file,fn,query,seen=new Set()){
  if(seen.has(fn.id))return false;seen.add(fn.id);
  return functionMatches(fn,query)||scopedChildren(file,fn).some(child=>functionScopeMatches(file,child,query,seen));
}
function appendScopedFunction(parent,file,fn,depth,showAll,seen=new Set()){
  if(seen.has(fn.id))return;seen.add(fn.id);parent.append(functionButton(file,fn,depth));
  const children=scopedChildren(file,fn).filter(child=>showAll||functionScopeMatches(file,child,state.query));if(!children.length)return;
  state.visibleFunctions.push(...children);
  const details=document.createElement('details');details.className='tree-group function-group';
  details.open=Boolean(state.query)||children.some(child=>ownsFunction(file,child.id,state.selectedFunction?.id));
  details.append(treeSummary('group','回调与内部函数',children.length,depth+1));
  const body=document.createElement('div');body.className='tree-children';
  for(const child of children)appendScopedFunction(body,file,child,depth+2,showAll,seen);
  details.append(body);parent.append(details);
}

function applyFunctionScopes(){
  const file=state.selectedFile,functions=state.viewResult?.navigation?.functions;if(!file||!functions||state.view!=='source')return;
  const facts=Object.fromEntries(functions.filter(fn=>fn.scope).map(fn=>[fn.entityKey,fn.scope]));if(!Object.keys(facts).length)return;
  const classNames=state.viewResult.navigation.classNames??[];
  const unchanged=file.functionScopes&&JSON.stringify(file.functionScopes)===JSON.stringify(facts)&&
    JSON.stringify(file.classNames??[])===JSON.stringify(classNames);
  if(unchanged)return;
  file.functionScopes=facts;file.classNames=classNames;
  const treeFile=state.tree?.files.find(item=>item.id===file.id);if(treeFile){treeFile.functionScopes=facts;treeFile.classNames=file.classNames;}
  renderSourceTree();
}

function functionButton(file, fn, depth) {
  const button = document.createElement("button"); button.type = "button";
  button.className = `tree-function${state.selectedFunction?.id === fn.id ? " selected" : ""}`;
  button.style.setProperty("--tree-depth", depth); button.dataset.functionId = fn.id;
  button.title = `${memberKindName(fn.memberKind)} · ${fn.qualifiedName}${fn.sourceLine === null ? "" : ` · 第 ${fn.sourceLine} 行`}`;
  const scope=file.functionScopes?.[fn.id];if(scope?.reasons.length)button.title+=`\n${scope.reasons.join('；')}`;
  const icon = document.createElement("span"); icon.className = `tree-icon member ${fn.memberKind}`; icon.textContent = memberIcon(fn.memberKind);
  const name = document.createElement("span"); name.className = "tree-label"; name.textContent = fn.symbolName;
  button.append(icon, name); button.addEventListener("click", () => selectFunction(file, fn)); return button;
}

function treeSummary(kind, label, count, depth) {
  const summary = document.createElement("summary"); summary.style.setProperty("--tree-depth", depth);
  const icon = document.createElement("span"); icon.className = `tree-icon ${kind}`;
  const text = document.createElement("span"); text.className = "tree-label"; text.textContent = label;
  const badge = document.createElement("span"); badge.className = "tree-count"; badge.textContent = String(count);
  summary.append(icon, text, badge); return summary;
}

function selectFile(file, preserveMapping = false, view = "source") {
  workflow.beforeSelect();
  if (!preserveMapping) clearMapping(false);
  state.indexedEntity = null; state.functionDetail = null; state.xrefPage = null; state.callGraph = null;
  state.functionDiagnostics = [];
  elements["view-tabs"].hidden = false;
  state.selectedFile = file; state.selectedFunction = null; state.view = view; state.viewResult = null;
  renderSourceTree(); renderSelectionHeader(); updateTabs();
  if (file.lazy) void loadFileDetails(file);
  return loadFileView();
}

async function loadFileDetails(file) {
  if (state.project === null || state.unit === null || state.tree === null) return;
  const projectId = state.project.id, unitId = state.unit.id;
  try {
    const detail = await api(`/api/projects/${enc(projectId)}/units/${enc(unitId)}/files/${enc(file.id)}`);
    if (state.project?.id !== projectId || state.unit?.id !== unitId || state.tree === null) return;
    const existingFile = state.tree.files.find(item => item.id === detail.id);
    detail.functionScopes ??= existingFile?.functionScopes;
    detail.classNames ??= existingFile?.classNames;
    detail.packageId ??= existingFile?.packageId;
    detail.packageName ??= existingFile?.packageName;
    const index = state.tree.files.findIndex((item) => item.id === detail.id);
    if (index >= 0) state.tree.files[index] = detail;
    if (state.selectedFile?.id === detail.id) state.selectedFile = detail;
    renderSourceTree(); renderSelectionHeader();
  } catch (error) {
    if (state.selectedFile?.id === file.id) renderError(`类和方法读取失败：${error.message}`);
  }
}

function selectFunction(file, fn, view = state.view, preserveMapping = false, pc) {
  workflow.beforeSelect();
  if (!preserveMapping) clearMapping(false);
  state.indexedEntity = null; state.functionDetail = null; state.xrefPage = null; state.callGraph = null;
  state.functionDiagnostics = [];
  elements["view-tabs"].hidden = false;
  state.selectedFile = file; state.selectedFunction = fn; state.view = view; state.viewResult = null;
  renderSourceTree(); renderSelectionHeader(); updateTabs(); return loadFunctionView(pc);
}

async function loadFileView({ bypassCache = false } = {}) {
  if (state.project === null || state.unit === null || state.selectedFile === null) return;
  const projectId = state.project.id, unitId = state.unit.id, fileId = state.selectedFile.id, view = state.view;
  const key = viewCacheKey({ projectId, unitId, scope: "file", targetId: fileId, view });
  if (!bypassCache) {
    const cached = viewCache.get(key);
    if (cached !== undefined) {
      state.viewRequest?.abort(); state.viewRequest = null;
      state.viewResult = cached; applyFunctionScopes(); renderView({ fromCache: true });
      return;
    }
  }
  state.viewRequest?.abort(); state.viewRequest = new AbortController(); showLoading();
  try {
    const base = `/api/projects/${enc(projectId)}/units/${enc(unitId)}/files/${enc(fileId)}`;
    const result = await api(`${base}/view/${view}`, state.viewRequest.signal);
    viewCache.set(key, result, projectId);
    state.viewResult = result; applyFunctionScopes(); renderView({ fromCache: false });
  } catch (error) { if (error.name !== "AbortError") renderError(error.message); }
}

async function loadFunctionView(requestedPc, { bypassCache = false } = {}) {
  if (state.project === null || state.unit === null || state.selectedFunction === null) return;
  const projectId = state.project.id, unitId = state.unit.id, fnId = state.selectedFunction.id, view = state.view;
  const mapping = currentMapping();
  const pc = requestedPc ?? (view === "bytecode" && mapping?.functionKey === fnId
    ? mapping.pcRanges[0]?.startPc : undefined);
  const key = viewCacheKey({ projectId, unitId, scope: "function", targetId: fnId, view, pc: pc ?? null });
  if (!bypassCache) {
    const cached = viewCache.get(key);
    if (cached !== undefined) {
      state.viewRequest?.abort(); state.viewRequest = null;
      state.viewResult = cached; applyFunctionScopes(); renderView({ fromCache: true });
      return;
    }
  }
  state.viewRequest?.abort(); state.viewRequest = new AbortController(); showLoading();
  try {
    const base = `/api/projects/${enc(projectId)}/units/${enc(unitId)}/functions/${enc(fnId)}`;
    const result = await api(`${base}/view/${view}${pc === undefined ? "" : `?pc=${enc(pc)}`}`, state.viewRequest.signal);
    viewCache.set(key, result, projectId);
    state.viewResult = result; applyFunctionScopes(); renderView({ fromCache: false });
  } catch (error) { if (error.name !== "AbortError") renderError(error.message); }
}

function renderSummary() {
  if (state.unit === null) return;
  const coverage = state.unit.coverage;
  const represented = coverage.operations === 0 ? 0 : Math.round(coverage.representedOperations / coverage.operations * 100);
  elements["summary-title"].textContent = state.project.name; elements["summary-subtitle"].textContent = state.unit.name;
  const recoveryWarnings = (state.project.recoveryEvidence ?? []).reduce((sum, item) =>
    sum + (item.summary?.deferredOrFailedRecoveries ?? 0), 0);
  if (recoveryWarnings > 0) elements["summary-subtitle"].textContent += ` · ${recoveryWarnings} 项恢复信息延迟或失败`;
  elements["summary-status"].className = `status-dot ${state.unit.status === "complete" ? "complete" : "partial"}`;
  const metrics = [[coverage.functions.toLocaleString(), "函数"], [coverage.unsupportedFunctions.toLocaleString(), "未输出"],
    [`${represented}%`, "操作还原"], [state.unit.syntaxStatus === "valid" ? "通过" : state.unit.syntaxStatus, "语法检查"]];
  if (state.unit.sourceCoverage) {
    const counts = state.unit.sourceCoverage.counts;
    metrics.splice(0, metrics.length, [String(coverage.functions), "函数"], [String(counts.generated), "已生成"],
      [String(counts["not-generated"]), "尚未生成"], [String(counts.unsupported), "未支持"], [String(counts.failed), "失败"]);
  }
  elements["summary-metrics"].replaceChildren(...metrics.map(([value, label]) => {
    const item = document.createElement("span"); item.className = "metric";
    const strong = document.createElement("strong"); strong.textContent = value;
    const text = document.createElement("span"); text.className = "muted"; text.textContent = label;
    item.append(strong, text); return item;
  }));
}

function renderSelectionHeader() {
  const file = state.selectedFile, fn = state.selectedFunction; elements["function-meta"].replaceChildren();
  if (fn !== null) {
    elements["function-title"].textContent = fn.qualifiedName;
    appendMeta(...(state.tree?.packages?.length > 1 && file?.packageName ? [`包 ${file.packageName}`] : []),
      `${fn.sourcePath}${fn.sourceLine === null ? "" : `:${fn.sourceLine}`}`, `${fn.blocks ?? "?"} 个块`,
      `${fn.instructions ?? "?"} 条指令`, `${fn.operations ?? "?"} 个操作`,
      fn.opaqueOperations ? `${fn.opaqueOperations} 个未知操作` : "按需生成，以源码结果为准");
  } else if (file !== null) {
    elements["function-title"].textContent = file.path;
    appendMeta(...(state.tree?.packages?.length > 1 && file.packageName ? [`包 ${file.packageName}`] : []),
      `${file.functionCount} 个函数`, `${file.classes.length} 个类`,
      file.pathEvidence === "debug" ? "路径来自调试信息" : file.pathEvidence === "module" ? "路径来自模块记录" : "临时归属路径");
  } else elements["function-title"].textContent = "选择源码文件或函数";
  elements["xref-button"].disabled = fn === null || !state.capabilities.projectQueries;
  elements["copy-button"].disabled = file === null; elements["download-button"].disabled = file === null;
}

function appendMeta(...values) {
  for (const value of values) { const span = document.createElement("span"); span.textContent = value; elements["function-meta"].append(span); }
}

function updateTabs() {
  const views = new Set(state.selectedFunction === null ?
    ["source", ...(state.unit?.availableViews.includes("runtime") ? ["runtime"] : [])] :
    state.unit?.availableViews ?? []);
  if (!views.has(state.view)) state.view = "source";
  for (const button of elements["view-tabs"].querySelectorAll("button[data-view]")) {
    button.hidden = !views.has(button.dataset.view); button.classList.toggle("active", button.dataset.view === state.view);
  }
}

function renderView({ fromCache = false } = {}) {
  hideContentStates(); const result = state.viewResult; renderMappingPanel(); renderCodeWithMapping(result);
  const lineCount = result.content.length === 0 ? 0 : result.content.split("\n").length - (result.content.endsWith("\n") ? 1 : 0);
  elements["code-panel"].hidden = false;
  workflow.render();
  if (result.graph) { elements["graph-panel"].hidden = false; prepareCfgGraph(result.graph); renderCfgGraph(result.graph); }
  elements["view-status"].textContent = `${result.language} · ${lineCount.toLocaleString()} 行 · ${formatBytes(new Blob([result.content]).size)}`;
  elements["content-area"].scrollTo({ top: 0, left: 0 });
  if (!fromCache && state.unit?.id === "on-demand" && state.project !== null) {
    const projectId = state.project.id;
    void api(`/api/projects/${enc(projectId)}`).then(project => {
      if (state.project?.id !== projectId) return;
      state.project = project; state.unit = project.units.find(unit => unit.id === state.unit?.id) ?? state.unit;
      renderSummary();
    }).catch(() => {});
  }
  const active = mappingIntervals(result).find(item => item.active);
  if (active) sourceEditor.reveal(active.start, active.end);
}

function renderMappingPanel() {
  const panel = elements["mapping-panel"], result = state.viewResult;
  const relevant = result !== null && ["source", "runtime", "bytecode"].includes(result.view) &&
    (result.mapping !== undefined || state.mappingItems.length > 0 || state.mappingMessage.length > 0);
  panel.hidden = !relevant; if (!relevant) return;
  const current = currentMapping(); const total = state.mappingItems.length;
  const precision = current?.precision ?? "";
  elements["mapping-precision"].className = `mapping-precision${precision ? ` ${precision}` : ""}`;
  elements["mapping-precision"].textContent = current === null ? "来源映射" : precisionName(precision);
  if (current !== null) {
    const pcs = current.pcRanges.map((item) => `${item.startPc}–${item.endPcExclusive}`).join(", ") || "无 PC";
    elements["mapping-status"].textContent = `${current.sourceStart}–${current.sourceEnd} 字符`;
    elements["mapping-detail"].textContent = `${stripSourcePrefix(current.sourcePath)} · PC ${pcs}`;
  } else if (state.mappingMessage) {
    elements["mapping-status"].textContent = state.mappingMessage; elements["mapping-detail"].textContent = "";
  } else if (result.mapping?.source?.exact === false) {
    elements["mapping-status"].textContent = "可读源码已经重排";
    elements["mapping-detail"].textContent = "为避免错误定位，请在底层实现视图选择精确字符范围";
  } else if (result.mapping?.source?.exact === true) {
    elements["mapping-status"].textContent = "点击源码定位指令";
    elements["mapping-detail"].textContent = "字符位置按生产来源映射精确查询";
  } else if ((result.mapping?.instructions?.length ?? 0) > 0) {
    elements["mapping-status"].textContent = "点击指令定位源码";
    elements["mapping-detail"].textContent = "指令 PC 将反查一个或多个生成范围";
  } else {
    elements["mapping-status"].textContent = "当前视图没有可用来源映射";
    elements["mapping-detail"].textContent = "可能未生成映射，或清理策略移除了原始指令";
  }
  elements["mapping-position"].textContent = total > 0 ? `${state.mappingIndex + 1} / ${total}` : "";
  elements["mapping-prev-button"].hidden = total < 2; elements["mapping-next-button"].hidden = total < 2;
  elements["mapping-source-button"].hidden = result.mapping?.source?.exact === true ||
    (result.view !== "source" && current === null);
  elements["mapping-source-button"].disabled = state.selectedFile === null;
  elements["mapping-bytecode-button"].hidden = current === null || !state.unit?.availableViews.includes("bytecode") ||
    result.view === "bytecode";
  elements["mapping-clear-button"].hidden = total === 0 && state.mappingMessage.length === 0;
}

function renderCodeWithMapping(result) {
  sourceEditor.set(result.content, result.language, mappingIntervals(result));
}

function mappingIntervals(result) {
  if (state.mappingItems.length === 0) return [];
  const active = currentMapping(); const intervals = [];
  const source = result.mapping?.source;
  if (source?.exact === true && source.contentOffset !== null) {
    for (const item of state.mappingItems) intervals.push({
      start: item.sourceStart - source.contentOffset, end: item.sourceEnd - source.contentOffset, active: item === active,
    });
  }
  for (const instruction of result.mapping?.instructions ?? []) {
    const matches = state.mappingItems.filter((item) => item.pcRanges.some((range) => pcInside(instruction.pc, range)));
    if (matches.length > 0) intervals.push({ start: instruction.start, end: instruction.end,
      active: active !== null && matches.includes(active) });
  }
  return intervals.filter((item) => item.start < item.end && item.end > 0 && item.start < result.content.length)
    .map((item) => ({ ...item, start: Math.max(0, item.start), end: Math.min(result.content.length, item.end) }));
}

function pcInside(pc, range) {
  try { const value = BigInt(pc); return BigInt(range.startPc) <= value && value < BigInt(range.endPcExclusive); }
  catch { return false; }
}

function precisionName(value) {
  return value === "instruction_exact" ? "精确指令" : value === "region" ? "代码区域" :
    value === "function" ? "整个函数" : "未知精度";
}

function stripSourcePrefix(path) { return path.startsWith("source/") ? path.slice(7) : path; }

async function drawCallGraph(graph, version) {
  const svg = elements["callgraph-svg"]; svg.replaceChildren();
  if (graph.nodes.length === 0) {
    const text = svgElement("text", { x: "18", y: "32", class: "callgraph-empty" });
    text.textContent = "没有符合条件的调用关系"; svg.append(text); svg.setAttribute("viewBox", "0 0 720 60");
    svg.style.height = "60px"; return;
  }
  const viewportWidth = Math.max(720, svg.parentElement?.clientWidth ?? 720);
  const layout = await callGraphLayout(graph, viewportWidth);
  if (version !== callGraphRenderVersion || state.callGraph !== graph) return;
  svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  svg.style.width = `${layout.width}px`; svg.style.height = `${layout.height}px`;
  const positions = new Map(layout.positions.map((item) => [item.nodeId, item]));
  const defs = svgElement("defs");
  const marker = svgElement("marker", { id: "call-arrow", viewBox: "0 0 10 10", refX: "9", refY: "5",
    markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" });
  marker.append(svgElement("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "var(--border-strong)" }));
  defs.append(marker); svg.append(defs);
  for (const edge of graph.edges) {
    const from = positions.get(edge.sourceNodeId), to = positions.get(edge.targetNodeId); if (!from || !to) continue;
    let pathData;
    if (edge.sourceNodeId === edge.targetNodeId) {
      pathData = `M ${from.x + 150} ${from.y + 10} C ${from.x + 210} ${from.y - 24}, ${from.x + 210} ${from.y + 74}, ${from.x + 150} ${from.y + 40}`;
    } else {
      const x1 = from.x + 88, y1 = from.y + 50, x2 = to.x + 88, y2 = to.y;
      const middle = (y1 + y2) / 2; pathData = `M ${x1} ${y1} C ${x1} ${middle}, ${x2} ${middle}, ${x2} ${y2}`;
    }
    svg.append(svgElement("path", { d: pathData, class: `callgraph-edge ${edge.certainty}`,
      "marker-end": "url(#call-arrow)" }));
    if (edge.callsites > 1 && edge.sourceNodeId !== edge.targetNodeId) {
      const label = svgElement("text", { x: String((from.x + to.x) / 2 + 88),
        y: String((from.y + to.y) / 2 + 25), class: "callgraph-edge-label" });
      label.textContent = `×${edge.callsites}`; svg.append(label);
    }
  }
  for (const node of graph.nodes) {
    const position = positions.get(node.nodeId); if (!position) continue;
    const clickable = node.entityKey !== null && node.status !== "external";
    const group = svgElement("g", { class: `callgraph-node ${node.root ? "root" : ""} ${node.status}${clickable ? " clickable" : ""}`,
      transform: `translate(${position.x} ${position.y})`, role: clickable ? "button" : "img",
      "aria-label": node.displayName, tabindex: clickable ? "0" : "-1" });
    group.append(svgElement("rect", { width: "176", height: "50", rx: "7" }));
    const title = svgElement("text", { x: "10", y: "20" }); title.textContent = shortGraphLabel(node.displayName, 25);
    const detail = svgElement("text", { x: "10", y: "38", class: "detail" });
    detail.textContent = node.root ? "当前函数" : node.status === "unresolved" ? "目标尚未解析" :
      shortGraphLabel(node.sourcePath?.split("/").at(-1) ?? node.status, 29);
    group.append(title, detail);
    if (clickable) {
      const open = () => { void openIndexedEntity(node.entityKey); };
      group.addEventListener("click", open); group.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
      });
    }
    svg.append(group);
  }
}

function callGraphLayout(graph, width) {
  return new Promise((resolve) => {
    let settled = false; let worker;
    const finish = (value) => { if (settled) return; settled = true; worker?.terminate(); resolve(value); };
    try {
      worker = new Worker("/callgraph-layout-worker.js");
      worker.addEventListener("message", (event) => finish(event.data), { once: true });
      worker.addEventListener("error", () => finish(fallbackCallGraphLayout(graph.nodes, width)), { once: true });
      worker.postMessage({ nodes: graph.nodes, width });
      setTimeout(() => finish(fallbackCallGraphLayout(graph.nodes, width)), 2_000);
    } catch { finish(fallbackCallGraphLayout(graph.nodes, width)); }
  });
}

function fallbackCallGraphLayout(nodes, width) {
  const nodeWidth = 176, nodeHeight = 50, gapX = 28, gapY = 34, padding = 18;
  const columns = Math.max(1, Math.floor((width - padding * 2 + gapX) / (nodeWidth + gapX)));
  const groups = new Map();
  for (const node of nodes) { if (!groups.has(node.distance)) groups.set(node.distance, []); groups.get(node.distance).push(node); }
  const positions = []; let y = padding;
  for (const [, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    group.sort((a, b) => a.displayName.localeCompare(b.displayName));
    for (let start = 0; start < group.length; start += columns) {
      const row = group.slice(start, start + columns); const rowWidth = row.length * nodeWidth + (row.length - 1) * gapX;
      const x = Math.max(padding, (width - rowWidth) / 2);
      row.forEach((node, index) => positions.push({ nodeId: node.nodeId, x: x + index * (nodeWidth + gapX), y }));
      y += nodeHeight + gapY;
    }
  }
  return { width, height: Math.max(84, y - gapY + padding), positions };
}

function shortGraphLabel(value, length) { return value.length <= length ? value : `${value.slice(0, length - 1)}…`; }

let cfgGraphRenderVersion = 0;

function prepareCfgGraph(graph) {
  const key = [state.project?.id, state.unit?.id, state.selectedFunction?.id, graph.nodes.length,
    graph.edges.length, (graph.regions ?? []).map((region) => region.id).join(",")].join("|");
  if (state.cfgGraphKey === key) return;
  state.cfgGraphKey = key; state.cfgCollapsedRegions = new Set((graph.regions ?? [])
    .filter((region) => region.collapsedByDefault).map((region) => region.id));
}

function renderCfgGraph(graph) {
  if (graph === null) return;
  const regions = graph.regions ?? []; const folded = foldCfgGraph(graph, state.cfgCollapsedRegions);
  elements["cfg-graph-summary"].textContent = `${graph.nodes.length.toLocaleString()} 个基本块 · ${regions.length.toLocaleString()} 个可折叠区域 · 当前 ${folded.nodes.length.toLocaleString()} 个节点`;
  elements["cfg-fold-button"].hidden = regions.length === 0;
  elements["cfg-fold-button"].textContent = state.cfgCollapsedRegions.size > 0 ? "展开全部" : "折叠区域";
  const displayOnly = regions.filter((region) => region.kind === "chunk").length;
  elements["cfg-graph-note"].textContent = regions.length === 0 ? "当前函数没有可安全聚合的控制流区域。" :
    `折叠只改变图形显示，文本中的全部基本块和边仍然保留。${displayOnly > 0 ? `其中 ${displayOnly} 个区域只是大图显示分组，不表示恢复出的源码结构。` : ""}`;
  const version = ++cfgGraphRenderVersion; void drawCfgGraph(folded, version);
}

function foldCfgGraph(graph, collapsed) {
  const nodeToVisible = new Map(); const visibleNodes = []; const regionById = new Map((graph.regions ?? [])
    .map((region) => [region.id, region]));
  for (const regionId of collapsed) {
    const region = regionById.get(regionId); if (!region) continue;
    const id = `region:${region.id}`; const members = graph.nodes.filter((node) => region.nodeIds.includes(node.id));
    for (const node of members) nodeToVisible.set(node.id, id);
    visibleNodes.push({ id, label: region.label, detail: region.detail,
      reachable: members.some((node) => node.reachable), regionId: region.id, regionKind: region.kind });
  }
  for (const node of graph.nodes) if (!nodeToVisible.has(node.id)) {
    nodeToVisible.set(node.id, node.id); visibleNodes.push(node);
  }
  const aggregate = new Map();
  for (const edge of graph.edges) {
    const from = nodeToVisible.get(edge.from), to = nodeToVisible.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = [from, to, edge.kind].join("\0"), previous = aggregate.get(key);
    if (previous === undefined) aggregate.set(key, { ...edge, id: key, from, to, count: 1 });
    else previous.count += 1;
  }
  const visibleEdges = [...aggregate.values()].map((edge) => ({ ...edge,
    label: edge.count > 1 ? `${edge.count} 条 ${edge.kind}` : edge.label }));
  return { entryNodeId: graph.entryNodeId === null ? null : nodeToVisible.get(graph.entryNodeId) ?? null,
    nodes: visibleNodes, edges: visibleEdges };
}

async function drawCfgGraph(graph, version) {
  const svg = elements["cfg-graph"]; svg.replaceChildren();
  const width = Math.max(700, svg.parentElement?.clientWidth ?? 700), nodeWidth = 170, nodeHeight = 48;
  const layout = await cfgGraphLayout(graph, width, nodeWidth, nodeHeight);
  if (version !== cfgGraphRenderVersion) return;
  const positions = new Map(layout.positions.map((position) => [position.nodeId, position]));
  svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
  svg.style.width = `${layout.width}px`; svg.style.height = `${layout.height}px`;
  const defs = svgElement("defs");
  const marker = svgElement("marker", { id: "arrow", viewBox: "0 0 10 10", refX: "9", refY: "5",
    markerWidth: "6", markerHeight: "6", orient: "auto-start-reverse" });
  marker.append(svgElement("path", { d: "M 0 0 L 10 5 L 0 10 z", fill: "var(--border-strong)" }));
  defs.append(marker); svg.append(defs);
  for (const edge of graph.edges) {
    const from = positions.get(edge.from), to = positions.get(edge.to); if (!from || !to) continue;
    const x1 = from.x + nodeWidth / 2, y1 = from.y + nodeHeight, x2 = to.x + nodeWidth / 2, y2 = to.y;
    const middle = (y1 + y2) / 2;
    svg.append(svgElement("path", { d: `M ${x1} ${y1} C ${x1} ${middle}, ${x2} ${middle}, ${x2} ${y2}`,
      class: `graph-edge ${edge.kind.toLowerCase().includes("exception") ? "exception" : ""}`,
      "marker-end": "url(#arrow)" }));
    if (edge.count > 1) {
      const label = svgElement("text", { x: String((x1 + x2) / 2), y: String((y1 + y2) / 2),
        class: "graph-edge-label" }); label.textContent = `×${edge.count}`; svg.append(label);
    }
  }
  for (const node of graph.nodes) {
    const pos = positions.get(node.id); if (!pos) continue;
    const isRegion = node.regionId !== undefined;
    const group = svgElement("g", { class: `graph-node${node.id === graph.entryNodeId ? " entry" : ""}${node.reachable ? "" : " unreachable"}${isRegion ? ` region ${node.regionKind}` : ""}`,
      transform: `translate(${pos.x} ${pos.y})`, role: isRegion ? "button" : "img", tabindex: isRegion ? "0" : "-1",
      "aria-label": node.label });
    group.append(svgElement("rect", { width: String(nodeWidth), height: String(nodeHeight) }));
    const label = svgElement("text", { x: "10", y: "19" }); label.textContent = node.label;
    const detail = svgElement("text", { x: "10", y: "36", class: "detail" }); detail.textContent = node.detail;
    group.append(label, detail);
    if (isRegion) {
      const expand = () => {
        state.cfgCollapsedRegions.delete(node.regionId);
        const currentGraph = state.viewResult?.graph;
        if (currentGraph !== undefined) renderCfgGraph(currentGraph);
      };
      group.addEventListener("click", expand); group.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); expand(); }
      });
    }
    svg.append(group);
  }
}

function cfgGraphLayout(graph, width, nodeWidth, nodeHeight) {
  return new Promise((resolve) => {
    let settled = false; let worker;
    const fallback = () => fallbackCfgLayout(graph, nodeWidth, nodeHeight, 38, 34, width);
    const finish = (value) => { if (settled) return; settled = true; worker?.terminate(); resolve(value); };
    try {
      worker = new Worker("/cfg-layout-worker.js");
      worker.addEventListener("message", (event) => finish(event.data), { once: true });
      worker.addEventListener("error", () => finish(fallback()), { once: true });
      worker.postMessage({ graph, width, nodeWidth, nodeHeight, gapX: 38, gapY: 34 });
      setTimeout(() => finish(fallback()), 2_000);
    } catch { finish(fallback()); }
  });
}

function fallbackCfgLayout(graph, nodeWidth, nodeHeight, gapX, gapY, width) {
  const outgoing = new Map(graph.nodes.map((node) => [node.id, []]));
  for (const edge of graph.edges) outgoing.get(edge.from)?.push(edge.to);
  const level = new Map(), queue = [];
  if (graph.entryNodeId && outgoing.has(graph.entryNodeId)) { level.set(graph.entryNodeId, 0); queue.push(graph.entryNodeId); }
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index], nextLevel = level.get(current) + 1;
    for (const next of outgoing.get(current) ?? []) if (!level.has(next)) { level.set(next, nextLevel); queue.push(next); }
  }
  let fallback = Math.max(0, ...level.values()) + 1;
  for (const node of graph.nodes) if (!level.has(node.id)) level.set(node.id, fallback++);
  const groups = new Map();
  for (const node of graph.nodes) { const value = level.get(node.id); if (!groups.has(value)) groups.set(value, []); groups.get(value).push(node.id); }
  const positions = []; const columns = Math.max(1, Math.floor((width - 24 + gapX) / (nodeWidth + gapX)));
  let nextRow = 0;
  for (const [depth, ids] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    for (let start = 0; start < ids.length; start += columns) {
      const row = ids.slice(start, start + columns);
      const rowWidth = row.length * nodeWidth + Math.max(0, row.length - 1) * gapX;
      const startX = Math.max(12, (width - rowWidth) / 2);
      row.forEach((id, index) => positions.push({ nodeId: id, x: startX + index * (nodeWidth + gapX),
        y: 12 + nextRow * (nodeHeight + gapY) }));
      nextRow += 1;
    }
  }
  return { width, height: Math.max(100, 12 + nextRow * (nodeHeight + gapY)), positions };
}

function fileMatchesQuery(file) {
  if (!state.query) return true;
  return file.path.toLocaleLowerCase().includes(state.query) || file.classes.some((item) => classMatches(item, state.query)||classPublicNames(file,item).some(name=>name.toLocaleLowerCase().includes(state.query))) ||
    [...file.functions, ...file.internalFunctions].some((fn) => functionMatches(fn, state.query));
}
function classMatches(sourceClass, query) {
  return sourceClass.name.toLocaleLowerCase().includes(query) ||
    (sourceClass.baseClass?.displayName ?? "").toLocaleLowerCase().includes(query) ||
    [sourceClass.constructor, ...sourceClass.methods].some((fn) => functionMatches(fn, query));
}
function functionMatches(fn, query) {
  return [fn.symbolName, fn.qualifiedName, fn.displayName, fn.emittedName, fn.sourcePath]
    .some((value) => value.toLocaleLowerCase().includes(query));
}
function countFiles(node) { return node.files.length + [...node.dirs.values()].reduce((sum, item) => sum + countFiles(item), 0); }
function memberIcon(kind) { return kind === "constructor" ? "C" : kind === "static-method" ? "S" : kind === "getter" ? "G" : kind === "setter" ? "W" : kind === "method" ? "M" : kind === "top-level" ? "F" : "·"; }
function memberKindName(kind) {
  return kind === "constructor" ? "构造函数" : kind === "static-method" ? "静态方法" : kind === "getter" ? "读取器" :
    kind === "setter" ? "设置器" : kind === "method" ? "方法" : kind === "top-level" ? "顶层函数" :
      kind === "anonymous" ? "匿名函数" : "内部函数";
}

function renderNoProjects() {
  updateProjectDeleteButton();
  const opened = state.capabilities.taskControl;
  elements["summary-title"].textContent = opened ? "项目已打开，正在等待分析结果" : "请打开 HAP / APP 开始分析";
  elements["summary-subtitle"].textContent = opened ? "可在“分析任务”中查看实时进度和失败原因" : "桌面版会自动创建分析项目";
  elements["summary-metrics"].replaceChildren(); renderSourceTree(); renderSelectionHeader(); renderEmpty();
}
function renderEmpty() { hideContentStates(); elements["empty-state"].hidden = false; elements["view-status"].textContent = ""; }
function showLoading() { hideContentStates(); elements["loading-state"].hidden = false; }
function renderError(message) { hideContentStates(); elements["error-state"].hidden = false; elements["error-message"].textContent = message; elements["view-status"].textContent = "读取失败"; }
function hideContentStates() { for (const id of ["package-switcher", "task-switcher", "empty-state", "loading-state", "graph-panel", "code-panel", "query-panel",
  "diagnostics-panel", "tasks-panel", "export-panel", "package-panel", "error-state", "mapping-panel"]) elements[id].hidden = true; }
function setTopBusy(busy) { elements["refresh-button"].disabled = busy; elements["refresh-button"].textContent = busy ? "…" : "↻"; }
function showGlobalError(error) { renderError(error.message); elements["connection-status"].textContent = "本地服务读取失败"; }

async function api(path, signal) {
  const response = await fetch(path, { signal }); const value = await response.json();
  if (!response.ok) { const error = new Error(value.error?.message ?? `请求失败 (${response.status})`); error.code = value.error?.code; throw error; }
  return value;
}
async function mutationApi(path, body) {
  const token = state.capabilities.mutationToken;
  if (!token) throw new Error("任务操作令牌不可用，请刷新页面");
  const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json",
    "x-arkreverse-token": token }, body: JSON.stringify(body) });
  const value = await response.json();
  if (!response.ok) { const error = new Error(value.error?.message ?? `请求失败 (${response.status})`);
    error.code = value.error?.code; throw error; }
  return value;
}
function enc(value) { return encodeURIComponent(value); }
function debounce(fn, delay) { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), delay); }; }
function formatBytes(size) { return size < 1024 ? `${size} B` : size < 1024 ** 2 ? `${(size / 1024).toFixed(1)} KB` :
  size < 1024 ** 3 ? `${(size / 1024 ** 2).toFixed(1)} MB` : `${(size / 1024 ** 3).toFixed(2)} GB`; }
function svgElement(name, attrs = {}) { const element = document.createElementNS("http://www.w3.org/2000/svg", name); for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value); return element; }

function downloadView() {
  if (state.viewResult === null) return;
  const url = URL.createObjectURL(new Blob([state.viewResult.content], { type: "text/plain;charset=utf-8" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = state.viewResult.filename; anchor.click(); URL.revokeObjectURL(url);
}
function selectAdjacent(delta) {
  if (state.visibleFunctions.length === 0) return;
  const current = state.selectedFunction === null ? -1 : state.visibleFunctions.findIndex((fn) => fn.id === state.selectedFunction.id);
  const index = Math.max(0, Math.min(state.visibleFunctions.length - 1, current + delta)), fn = state.visibleFunctions[index];
  const file = state.tree.files.find((item) => item.path === fn.sourcePath);
  if (file) selectFunction(file, fn);
  elements["function-list"].querySelector(`[data-function-id="${CSS.escape(fn.id)}"]`)?.scrollIntoView({ block: "nearest" });
}
function initializeTheme() {
  const saved = localStorage.getItem("arkreverse-theme");
  const theme = saved ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = theme;
  void window.arkreverseDesktop?.setTheme?.(theme);
}
function toggleTheme() {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme; localStorage.setItem("arkreverse-theme", theme);
  void window.arkreverseDesktop?.setTheme?.(theme);
}
