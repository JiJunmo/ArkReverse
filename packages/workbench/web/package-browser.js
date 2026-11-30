import { renderModuleManifest } from "./module-manifest.js";
import { button, metadata, node, note, section } from "./package-elements.js";

const enc = encodeURIComponent;
const kindNames = { directory: "目录", container: "嵌套包", configuration: "配置", "resource-index": "资源表",
  "native-library": "本地库", abc: "字节码", image: "图片", text: "文本", binary: "二进制" };
const resolutionNames = { exact: "已匹配", candidate: "候选", unresolved: "未解析", external: "系统资源" };

/** Owns package navigation independently of source generation and its selected function. */
export function createPackageBrowser({ api, panel, sidebar, count, enter, resetSearch, openSource, sourceContext }) {
  const state = { roots: [], root: null, container: null, trail: [], prefix: "", query: "", kind: "", page: null,
    mode: "files", active: false, request: 0, fileRequest: 0, resourceQuery: "", type: "", qualifier: "", index: "" };
  const controls = node("div", "package-toolbar"), body = node("div", "package-body");
  function fail(error) { body.replaceChildren(note(error.message, "package-error")); }
  function activate(mode) { state.active = true; state.mode = mode; enter(mode); }
  function resetPanel() { panel.replaceChildren(controls, body); controls.replaceChildren(); body.replaceChildren(note("正在读取…")); }
  function rootSelect() {
    return select(state.roots.map(root => [root.rootId, root.name]), state.root?.rootId ?? "", async value => {
      state.root = state.roots.find(root => root.rootId === value); state.container = null; state.trail = [];
      state.prefix = ""; state.page = null; state.index = ""; await open(state.mode);
    }, "选择原包");
  }
  async function open(mode = "files") {
    resetSearch(state.query);
    activate(mode); resetPanel(); const request = ++state.request;
    try {
      const result = await api("/api/package/roots"); if (!state.active || request !== state.request) return;
      state.roots = result.roots; state.root = state.roots.find(root => root.rootId === state.root?.rootId) ?? state.roots[0] ?? null;
      if (state.root === null) {
        sidebar.replaceChildren(note("项目没有保存 HAP / APP / HSP 原包。独立 ABC 仅有源码目录。"));
        count.textContent = "0"; body.replaceChildren(note("没有可浏览的原包")); return;
      }
      await files(false);
      if (!state.active || request !== state.request) return;
      if (mode === "app") await appInfo();
      else if (mode === "resources") await resources(false);
      else body.replaceChildren(note("选择左侧包文件预览；目录搜索仅覆盖当前容器。"));
    } catch (error) { if (state.active && request === state.request) fail(error); }
  }
  async function files(append) {
    const request = ++state.fileRequest;
    const query = new URLSearchParams({ limit: "200", prefix: state.prefix });
    query.set(state.container ? "container" : "root", state.container ?? state.root.rootId);
    if (state.query) query.set("q", state.query); if (state.kind) query.set("kind", state.kind);
    if (append && state.page?.nextCursor) query.set("cursor", state.page.nextCursor);
    try {
      const page = await api(`/api/package/files?${query}`);
      if (!state.active || request !== state.fileRequest) return;
      state.container = page.container.containerId;
      state.page = append ? { ...page, items: [...state.page.items, ...page.items] } : page;
      renderFiles();
    } catch (error) { if (state.active && request === state.fileRequest) sidebar.replaceChildren(note(error.message, "package-error")); }
  }
  function renderFiles() {
    const page = state.page; sidebar.replaceChildren(); count.textContent = String(page.total);
    const tools = node("div", "package-tree-tools"); tools.append(rootSelect());
    tools.append(select([["", "全部文件"], ...Object.entries(kindNames).filter(([key]) => key !== "directory")], state.kind,
      value => { state.kind = value; void files(false); }, "文件类型"));
    tools.append(note(page.container.name, "package-container-name"));
    if (state.prefix || state.trail.length) tools.append(button("↑ 上一级", () => {
      if (state.prefix) state.prefix = state.prefix.replace(/[^/]+\/$/, "");
      else { const parent = state.trail.pop(); state.container = parent.container; state.prefix = parent.prefix; }
      void files(false);
    }));
    if (state.prefix) tools.append(note(state.prefix));
    sidebar.append(tools);
    for (const file of page.items) {
      const row = button(`${file.directory ? "▸" : "·"} ${state.query || state.kind ? file.path : file.name}`, () => {
        if (file.directory) { state.prefix = file.path; void files(false); }
        else if (file.childContainerId) {
          state.trail.push({ container: state.container, prefix: state.prefix }); state.container = file.childContainerId;
          state.prefix = ""; void files(false);
        } else void preview(file.fileId);
      });
      row.className = "package-file-row"; row.title = `${file.path} · ${kindNames[file.kind]} · ${size(file.size)}`;
      sidebar.append(row);
      if (file.childContainerId) sidebar.append(button(`包文件详情 / 导出：${file.name}`, () => preview(file.fileId)));
    }
    if (page.hasMore) sidebar.append(button(`加载更多（${page.items.length}/${page.total}）`, () => files(true)));
    if (!page.items.length) sidebar.append(note("当前目录没有匹配的文件"));
  }
  async function preview(fileId, jsonPointer) {
    activate("files"); resetPanel(); const request = ++state.request;
    try {
      const result = await api(`/api/package/files/${enc(fileId)}/preview`);
      if (!state.active || request !== state.request) return;
      const file = result.file; controls.append(node("strong", "", file.path));
      if (file.readable && file.size <= 64 * 1024 * 1024 && file.compressedSize <= 64 * 1024 * 1024)
        controls.append(link("导出原文件", `/api/package/files/${enc(fileId)}/content`, true));
      const fileMetadata = metadata({ 类型: kindNames[file.kind], 字节数: file.size, 压缩字节数: file.compressedSize,
        CRC32: file.crc32, 内容摘要: file.contentHash ?? "未读取", 路径架构: file.architecture ?? "—" });
      body.replaceChildren(fileMetadata);
      const manifest = result.manifest;
      let manifestView;
      let structuredButton, rawButton;
      if (manifest?.module) {
        structuredButton = button("结构视图", showStructure);
        rawButton = button("JSON 原文", () => showJson());
        const views = node("div", "segmented module-views");
        views.setAttribute("role", "group");
        views.setAttribute("aria-label", "模块配置视图");
        views.append(structuredButton, rawButton);
        controls.append(views, button("组件与权限", () => open("app")));
        if (jsonPointer === undefined) showStructure();
        else await showJson(jsonPointer);
        return;
      }
      if (manifest?.message) body.append(note(manifest.message, "package-error"));
      if (file.architecture) body.append(note("架构来自包内目录名，尚未核验库文件头。"));
      if (result.message) body.append(note(result.message));
      if (result.status === "image") {
        const image = node("img", "package-image"); image.alt = file.path;
        image.src = `/api/package/files/${enc(fileId)}/image`; body.append(image);
      } else if (result.text !== null) {
        const raw = node("pre", result.language === "json" ? "package-text module-json" : "package-text", result.text);
        if (jsonPointer !== undefined) {
          const location = note(`配置位置 ${jsonPointer || "/"}`);
          body.append(location, raw);
          await highlightJson(raw, location, jsonPointer);
        } else body.append(raw);
      }
      if (file.kind === "resource-index") body.append(button("打开资源表", async () => { state.index = fileId; await open("resources"); }));

      function showStructure() {
        manifestView ??= renderModuleManifest(manifest.module, JSON.parse(result.text), {
          showJson,
          openSource: openPackageSource,
          async resolveResource(pointer, output) {
            output.replaceChildren(note("正在查找资源…"));
            try {
              const resolution = await api(`/api/package/files/${enc(fileId)}/resource-reference?pointer=${enc(pointer)}`);
              if (!state.active || request !== state.request) return;
              output.replaceChildren();
              renderResolution(output, resolution);
              for (const target of resolution.targets) {
                if (target.type !== "profile") continue;
                const resource = await api(`/api/resources/${enc(target.resourceKey)}`);
                if (!state.active || request !== state.request) return;
                const profiles = new Map(resource.values.flatMap(value => value.mediaFiles).map(item => [item.fileId, item]));
                for (const item of profiles.values()) output.append(button(`打开 ${item.path}`, () => preview(item.fileId)));
              }
            } catch (error) {
              if (state.active && request === state.request) output.append(note(error.message, "package-error"));
            }
          },
        });
        setModuleView(true);
        body.replaceChildren(manifestView);
      }

      async function showJson(pointer) {
        setModuleView(false);
        const raw = node("pre", "package-text module-json", result.text);
        body.replaceChildren(fileMetadata);
        const location = note(`配置位置 ${pointer || "/"}`);
        if (pointer !== undefined) body.append(location);
        body.append(raw);
        if (pointer !== undefined) await highlightJson(raw, location, pointer);
      }

      function setModuleView(structured) {
        for (const [toggle, active] of [[structuredButton, structured], [rawButton, !structured]]) {
          toggle.classList.toggle("active", active);
          toggle.setAttribute("aria-pressed", String(active));
        }
        panel.scrollTop = 0;
      }

      async function highlightJson(raw, location, pointer) {
        try {
          const { range } = await api(`/api/package/files/${enc(fileId)}/json-location?pointer=${enc(pointer)}`);
          if (!raw.isConnected) return;
          if (range === null) { location.append(" · 未能定位到原文"); return; }
          const mark = node("mark", "package-json-selection", result.text.slice(range.start, range.end));
          raw.replaceChildren(result.text.slice(0, range.start), mark, result.text.slice(range.end));
          location.append(` · 第 ${range.line} 行`);
          mark.scrollIntoView({ block: "nearest" });
        } catch {
          if (raw.isConnected) location.append(" · 未能定位到原文");
        }
      }
    } catch (error) { if (state.active && request === state.request) fail(error); }
  }
  function openPackageSource(sourceUnitKey) {
    const mode = state.mode;
    try { suspend(); openSource(sourceUnitKey); }
    catch (error) { activate(mode); fail(error); }
  }
  async function appInfo() {
    resetPanel(); const request = ++state.request;
    try {
      const info = await api(`/api/app-info?root=${enc(state.root.rootId)}`);
      if (!state.active || request !== state.request) return;
      controls.append(rootSelect(), note(info.scopeComplete ? "配置摘要" : "摘要范围不完整，见诊断")); body.replaceChildren();
      for (const message of info.diagnostics) body.append(note(message, "package-error"));
      for (const module of info.modules) {
        const card = section(`模块 ${module.name ?? "未声明"}`);
        card.append(metadata({ 包名: module.app.bundleName, 版本名: module.app.versionName, 版本号: module.app.versionCode,
          模块类型: module.type, 主组件: module.mainElement, 页面声明: module.pages }));
        card.append(button("查看模块配置", () => preview(module.fileId)));
        card.append(node("h3", "", "权限"), node("pre", "package-text", JSON.stringify(module.permissions, null, 2)),
          node("h3", "", "定义的权限"), node("pre", "package-text", JSON.stringify(module.definedPermissions, null, 2)));
        for (const component of module.components) {
          const item = section(`${component.name}${component.main ? " · 主组件" : ""}`);
          item.append(metadata({ 类型: component.type, 导出: component.exported, 源入口: component.srcEntry,
            配置位置: component.evidence.jsonPointer, 入口关联: resolutionNames[component.source.status] }));
          item.append(note(component.source.reason));
          for (const target of component.source.candidates) item.append(button(`打开源码 ${target.logicalPath}`, () => openPackageSource(target.sourceUnitKey)));
          item.append(button("查看组件配置", () => preview(component.evidence.fileId, component.evidence.jsonPointer)));
          const raw = node("details", "package-raw-fields"); raw.append(node("summary", "", "原始字段与 skills"),
            node("pre", "package-text", JSON.stringify(component.evidence.value, null, 2))); item.append(raw); card.append(item);
        }
        body.append(card);
      }
      const versions = section("字节码版本");
      for (const abc of info.abcProfiles) versions.append(metadata({ 文件: abc.path, 版本: abc.version, 配置: abc.profileId, 诊断: abc.diagnostic }));
      if (!info.abcProfiles.length) versions.append(note("当前项目没有已提取的 ABC 版本信息")); body.append(versions);
      const routes = section("页面路由配置");
      for (const route of info.routes) {
        const row = node("div", "package-reference"); row.append(node("code", "", route.path),
          button(`配置 ${route.evidence.jsonPointer}`, () => preview(route.evidence.fileId, route.evidence.jsonPointer)), note(route.source.reason));
        for (const target of route.source.candidates) row.append(button(`打开源码 ${target.logicalPath}`, () => {
          try { suspend(); openSource(target.sourceUnitKey); } catch (error) { activate("app"); fail(error); }
        })); routes.append(row);
      }
      if (!info.routes.length) routes.append(note("没有已解析的 profile 页面清单；原始路由声明见模块配置。")); body.append(routes);
      const configs = section("配置文件与页面声明");
      for (const config of info.configurations) configs.append(button(`${config.path} · ${config.status}${config.message ? ` · ${config.message}` : ""}`, () => preview(config.fileId)));
      body.append(configs); await configurationReferences(request);
    } catch (error) { if (state.active && request === state.request) fail(error); }
  }
  async function configurationReferences(request) {
    const refs = await api(`/api/resources/references?root=${enc(state.root.rootId)}`);
    if (!state.active || request !== state.request) return;
    const card = section("配置中的资源引用");
    card.append(note(`${refs.returned} 条${refs.scopeComplete ? "" : " · 范围不完整或存在不支持的资源类型"}`));
    for (const ref of refs.items) {
      const row = node("div", "package-reference"); row.append(button(ref.jsonPointer || "/", () => preview(ref.fileId, ref.jsonPointer)), note(ref.declaration));
      renderResolution(row, ref.resolution); card.append(row);
    }
    body.append(card);
  }
  async function resources(append) {
    const request = ++state.request;
    const params = new URLSearchParams({ root: state.root.rootId, limit: "100" });
    for (const [key, value] of [["q", state.resourceQuery], ["type", state.type], ["qualifier", state.qualifier], ["index", state.index]])
      if (value) params.set(key, value);
    if (append && state.resourcePage?.nextCursor) params.set("cursor", state.resourcePage.nextCursor);
    try {
      const page = await api(`/api/resources?${params}`); if (!state.active || request !== state.request) return;
      state.resourcePage = append ? { ...page, items: [...state.resourcePage.items, ...page.items] } : page;
      controls.replaceChildren(rootSelect());
      const input = node("input"); input.type = "search"; input.placeholder = "名称 / ID / 值，回车筛选"; input.value = state.resourceQuery;
      input.setAttribute("aria-label", "筛选资源"); input.addEventListener("keydown", event => {
        if (event.key === "Enter") { state.resourceQuery = input.value.trim(); void resources(false); }
      }); controls.append(input, button("筛选", () => { state.resourceQuery = input.value.trim(); void resources(false); }));
      controls.append(select([["", "所有类型"], ...["string", "integer", "boolean", "color", "float", "media", "profile", "svg", "strarray", "intarray", "plural", "theme", "pattern", "symbol"].map(type => [type, type])], state.type,
        value => { state.type = value; void resources(false); }, "资源类型"));
      controls.append(select([["", "所有配置"], ...page.qualifiers.map(value => [value, value])], state.qualifier,
        value => { state.qualifier = value; void resources(false); }, "资源配置"));
      controls.append(select([["", "全部资源表"], ...page.indexes.map(index => [index.file.fileId, `${index.containerName}/${index.file.path}`])], state.index,
        value => { state.index = value; void resources(false); }, "资源表"));
      body.replaceChildren(note(`${page.total} 个资源值，已显示 ${state.resourcePage.items.length}${page.scopeComplete ? "" : " · 范围不完整"}`));
      for (const message of page.diagnostics) body.append(note(message, "package-error"));
      for (const index of page.indexes) {
        const line = node("div", "package-reference"); line.append(button(index.file.path, () => preview(index.file.fileId)),
          note(`${index.format} · ${index.version} · ${index.status} · ${index.resourceCount} 项`));
        for (const message of index.diagnostics) line.append(note(message, "package-error")); body.append(line);
      }
      const table = node("table", "package-table"), head = node("thead"), header = node("tr");
      for (const label of ["ID", "类型", "名称", "配置", "值 / 状态"]) header.append(node("th", "", label)); head.append(header); table.append(head);
      const rows = node("tbody");
      for (const resource of state.resourcePage.items) {
        const row = node("tr"), name = node("td"); name.append(button(resource.name, () => resourceDetail(resource.resourceKey)));
        row.append(node("td", "", resource.hexId), node("td", "", resource.type), name,
          node("td", "", qualifiers(resource)), node("td", "package-resource-value", resource.value ?? resource.status)); rows.append(row);
      }
      table.append(rows); const scroll = node("div", "package-table-scroll"); scroll.append(table); body.append(scroll);
      if (page.hasMore) body.append(button("加载更多资源", () => resources(true)));
      if (!page.indexes.length) body.append(note("当前原包未找到 resources.index；仍可从左侧浏览资源文件。"));
      body.append(button("查看当前已打开源码的资源引用", sourceReferences));
      body.append(note("资源引用仅来自明确的资源调用、资源对象和配置声明；普通数字不作为引用。"));
    } catch (error) { if (state.active && request === state.request) fail(error); }
  }
  async function resourceDetail(key) {
    activate("resources"); resetPanel(); const request = ++state.request;
    try {
      const resource = await api(`/api/resources/${enc(key)}`); if (!state.active || request !== state.request) return;
      controls.append(button("← 返回资源列表", () => resources(false)), node("strong", "", resource.name));
      body.replaceChildren(metadata({ ID: `${resource.hexId} (${resource.id})`, 类型: `${resource.type} (${resource.typeCode})` }));
      for (const value of resource.values) {
        const card = section(qualifiers(value)); card.append(metadata({ 状态: value.status, 值: value.value,
          原表偏移: value.rawOffset, 原始字节数: value.byteLength }));
        for (const file of value.mediaFiles) card.append(button(`查看文件 ${file.path}`, () => preview(file.fileId)));
        body.append(card);
      }
      body.append(button("查看原始资源表", () => preview(resource.indexFileId)));
    } catch (error) { if (state.active && request === state.request) fail(error); }
  }
  async function sourceReferences() {
    const context = sourceContext();
    if (!context) { body.prepend(note("请先打开一个完整源码文件，再从资源页查看引用。函数片段和底层实现暂不支持此入口。")); return; }
    const request = ++state.request;
    try {
      const refs = await api(`/api/resources/source-references?${new URLSearchParams(context)}`);
      if (!state.active || request !== state.request) return;
      const card = section("当前源码中的资源引用"); card.append(note(refs.note));
      for (const ref of refs.items) {
        const row = node("div", "package-reference"); row.append(node("code", "", ref.expression), note(`字符 ${ref.start}–${ref.end} · ${ref.certainty}`));
        renderResolution(row, ref.resolution);
        for (const file of ref.resolution.files ?? []) row.append(button(file.path, () => preview(file.fileId))); card.append(row);
      }
      if (!refs.items.length) card.append(note("没有发现明确资源声明。此结果不代表字节码中不存在资源引用。")); body.prepend(card);
    } catch (error) { if (state.active && request === state.request) body.prepend(note(error.message, "package-error")); }
  }
  function renderResolution(row, resolution) {
    row.append(note(`${resolutionNames[resolution.status] ?? resolution.status} · ${resolution.reason}`));
    for (const target of resolution.targets) row.append(button(`${target.type}.${target.name}`, () => resourceDetail(target.resourceKey)));
  }
  function suspend() { state.active = false; state.request++; state.fileRequest++; }
  return { open, reopen: () => open(state.mode), suspend,
    async openEvidence(fileId, pointer) {
      await open("files");
      if (state.active) await preview(fileId, pointer);
    }, async search(query) { state.query = query; if (state.root) await files(false); } };
}

function link(text, href, download = false) { const value = node("a", "package-link", text); value.href = href;
  if (download) value.download = ""; return value; }
function select(options, selected, action, label) { const value = node("select"); value.setAttribute("aria-label", label);
  for (const [key, text] of options) { const option = node("option", "", text); option.value = key; value.append(option); }
  value.value = selected; value.addEventListener("change", () => { void action(value.value); }); return value; }
function size(value) { return value === null ? "—" : value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} MiB` : `${value} B`; }
function qualifiers(value) { return value.qualifiers.map(qualifier => qualifier.label).join(" · ") || "base"; }
