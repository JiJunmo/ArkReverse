import { createConversation } from "./conversation.js";

const labels = { preparing: "准备中", analyzing: "分析中", discovering: "寻找风险", tracing: "追踪链路", queued: "等待", converged: "已完成",
  stalled: "无新进展收尾", "max-rounds": "达到安全上限", partial: "未完成", paused: "已暂停", failed: "失败", completed: "已完成", cancelled: "已取消", interrupted: "已中断",
  correlating: "整理与合并", verifying: "独立验证", reporting: "生成报告", candidate: "候选", "needs-evidence": "待补证据", "supported-static": "静态支持", "confirmed-dynamic": "动态确认", rejected: "已排除" };
const requestLabels = { prepared: "准备发送", pending: "等待模型响应", complete: "模型已返回", failed: "请求失败", cancelled: "请求已取消", skipped: "正在重建上下文", interrupted: "请求已中断" };

export function mount(container, host) {
  const root = container.attachShadow({ mode: "open" });
  root.innerHTML = `<link rel="stylesheet" href="/plugins/security-agent/styles.css">
  <div class="shell" data-theme="${host.theme === "dark" ? "dark" : "light"}">
    <nav aria-label="安全分析导航"><button data-tab="analysis" aria-selected="true">新建分析</button><button data-tab="runs">分析记录</button><button data-tab="models">模型配置</button><span data-runtime class="muted">正在连接插件…</span></nav>
    <div class="message" data-message role="status" aria-live="polite"></div>
    <main>
      <section data-view="analysis"><div class="section-heading"><div><h2>从暴露组件开始</h2><p>每个组件从暴露入口出发，自动完成入口、共享守卫与可达路径判定后收敛，再对候选漏洞进行独立静态复核并生成报告。</p></div><button data-refresh-entries>刷新组件</button></div>
        <form data-start-form><div class="run-options"><label>分析模型<select name="runModel" required></select></label><label>组件并行数<input name="concurrency" type="number" min="1" max="8" value="2" aria-describedby="component-concurrency-limit" required><small id="component-concurrency-limit" class="muted"></small></label></div>
        <div data-entry-note class="note">打开 HAP 并完成导入后，刷新暴露组件。</div><div data-entries class="entry-list"></div>
        <div class="footer-actions"><span class="muted">应用代码与分析证据将发送给所选模型服务；当前版本执行静态分析。</span><button class="primary" type="submit" data-start>开始分析</button></div></form>
      </section>
      <section data-view="runs" hidden><div class="section-heading"><div><h2>分析记录</h2><p>查看审计结论、完整报告与执行过程。已中断任务可在原快照上继续。</p></div><div class="form-actions"><button data-refresh-runs>刷新记录</button></div></div>
        <div class="runs-layout"><aside data-runs aria-label="分析记录列表"></aside><article data-run-detail><div class="empty">选择一条分析记录</div></article></div>
      </section>
      <section data-view="models" hidden><div class="section-heading"><div><h2>连接模型服务</h2><p>Provider 连接与模型参数分别保存。API Key 明文保存在本机配置文件中，不使用系统钥匙串。</p></div><button data-new-model>新增模型</button></div>
        <div class="models-layout"><aside data-models aria-label="模型配置列表"></aside><form data-model-form>
          <h3>Provider 连接</h3><div class="form-grid"><label>已有 Provider<select name="existingProvider"><option value="">新增 Provider</option></select></label><label>Provider ID<input name="providerId" required pattern="[A-Za-z0-9_.-]{1,80}" placeholder="例如 custom-openai"></label>
          <label>连接名称<input name="providerName" required placeholder="例如 我的模型服务"></label><label>API 类型<select name="providerType"><option value="openai-compatible">OpenAI 兼容接口</option><option value="anthropic">Anthropic 接口</option></select></label>
          <label class="wide">Base URL<input name="baseUrl" type="url" placeholder="https://api.openai.com/v1"></label><label class="wide">API Key<input name="apiKey" type="password" autocomplete="new-password" placeholder="首次配置必填；编辑时留空保留原 Key"></label><label>请求超时（秒）<input name="timeout" type="number" min="5" max="300" value="60" required></label></div>
          <h3>模型参数</h3><div class="form-grid"><label>配置名称<input name="modelName" required placeholder="例如 主分析模型"></label><label>Model ID<input name="modelId" required placeholder="服务提供的完整模型 ID"></label>
          <label>上下文窗口（每个 Agent）<input name="contextWindow" type="number" min="1024" max="4000000" value="128000" required></label><label>输出 Token 上限（可选）<input name="maxOutputTokens" type="number" min="1" placeholder="留空：使用模型服务默认值"></label>
          <label>Temperature<input name="temperature" type="number" min="0" max="2" step="0.1" value="0.2" required></label><label>最大组件并发<input name="modelConcurrency" type="number" min="1" max="8" value="2" required></label></div>
          <label class="check"><input name="makeDefault" type="checkbox" checked>设为默认分析模型</label><div data-secret-note class="note"></div>
          <div class="form-actions"><button type="submit" class="primary">保存配置</button><button type="button" data-test-model>测试连接与工具调用</button><button type="button" data-delete-model>删除配置</button></div><p class="muted">默认不另设输出上限；模型服务仍有自身限制。旧版强制设置的上限已移除，新建分析使用新配置；已有任务保留启动参数。测试会发送一次工具调用请求。</p>
        </form></div>
      </section>
    </main>
    <dialog data-evidence-dialog aria-label="原始证据"><div class="section-heading"><h2>原始证据</h2><button data-close-evidence>关闭</button></div><pre data-evidence-content></pre><button data-evidence-more hidden>继续读取</button><button data-inspection-peer hidden>查看对应请求</button></dialog>
    <dialog data-metrics-dialog aria-label="请求用量诊断"><div class="section-heading"><h2>请求用量诊断</h2><button data-close-metrics>关闭</button></div><div data-metrics-content></div></dialog>
  </div>`;
  const $ = selector => root.querySelector(selector);
  const modelForm = $("[data-model-form]"), startForm = $("[data-start-form]");
  const field = name => modelForm.elements.namedItem(name);
  let settings = { models: [], providers: [], defaultModelId: null }, entries = [], currentModel = null, selectedRun = null;
  let disposed = false, polling = null, busy = false, loadingRun = false, reloadRun = false, evidenceOffset = null, evidenceId = null, modelDirty = false;
  let inspection = null;
  let conversation = null, renderedRun = null, runHeader = null, summaryPane = null, fullReportPane = null, processPane = null, diagBody = null, subTabsBar = null;
  let currentTab = "analysis", detailSubTab = "summary", manualSubTab = false, lastRunActive = null;
  let cachedReportKey = null, cachedReportMarkdown = null;
  function clearConversation() { conversation?.dispose(); conversation = null; renderedRun = null; cachedReportKey = null; cachedReportMarkdown = null; }
  let deletingRun = null;
  let runsListEpoch = 0;
  const request = (method, payload = {}) => host.api.request(method, payload);
  const message = (text, error = false) => { if (disposed) return; $("[data-message]").textContent = text; $("[data-message]").classList.toggle("error", error); };
  const attempt = async action => { try { await action(); } catch (error) { message(error.message ?? String(error), true); } };
  const button = (text, action, className = "") => { const node = document.createElement("button"); node.textContent = text; node.className = className; node.type = "button"; node.addEventListener("click", () => void attempt(action)); return node; };
  const text = (tag, value, className = "") => { const node = document.createElement(tag); node.textContent = value; node.className = className; return node; };
  function tab(name) {
    currentTab = name; conversation?.setVisible(name === "runs" && detailSubTab === "process");
    for (const section of root.querySelectorAll("[data-view]")) section.hidden = section.dataset.view !== name;
    for (const button of root.querySelectorAll("[data-tab]")) button.setAttribute("aria-selected", String(button.dataset.tab === name));
    if (name === "runs") void attempt(loadRuns);
  }
  for (const node of root.querySelectorAll("[data-tab]")) node.addEventListener("click", () => tab(node.dataset.tab));
  function syncConcurrencyLimit() {
    const { runModel, concurrency } = startForm.elements;
    const model = settings.models.find(model => model.id === runModel.value);
    const limit = model?.concurrency ?? 8;
    concurrency.max = String(limit);
    if (concurrency.valueAsNumber > limit) concurrency.valueAsNumber = limit;
    $("#component-concurrency-limit").textContent = model ? `当前模型最多并行 ${limit} 个组件` : "";
  }
  startForm.elements.runModel.addEventListener("change", syncConcurrencyLimit);
  function renderSettings() {
    const list = $("[data-models]"), select = startForm.elements.runModel, providers = field("existingProvider");
    list.replaceChildren(); select.replaceChildren(); providers.replaceChildren(new Option("新增 Provider", ""));
    for (const provider of settings.providers) providers.add(new Option(`${provider.name} · ${provider.id}`, provider.id));
    for (const model of settings.models) {
      const row = button(`${model.name}${model.id === settings.defaultModelId ? " · 默认" : ""}`, () => editModel(model), "list-row");
      row.append(text("small", `${model.providerId} / ${model.modelId}${settings.providers.find(provider => provider.id === model.providerId)?.hasApiKey ? "" : " · 待补 API Key"}`)); list.append(row);
      select.add(new Option(`${model.name} · ${model.modelId}`, model.id));
    }
    if (!settings.models.length) { list.append(text("p", "还没有模型配置", "empty")); select.add(new Option("请先配置模型", "")); }
    else select.value = settings.defaultModelId ?? settings.models[0].id;
    syncConcurrencyLimit();
    if (currentModel) providers.value = field("providerId").value;
    $("[data-secret-note]").textContent = "API Key 以明文写入本机 security-agent/models.json。请勿分享该文件。编辑已有 Provider 时，API Key 留空可保留；复制配置文件即可迁移到其他平台。";
    $("[data-start]").disabled = !settings.models.length;
  }
  async function loadSettings() { settings = await request("models.list"); if (!disposed) renderSettings(); }
  function fillProvider(provider) {
    field("existingProvider").value = provider?.id ?? ""; field("providerId").value = provider?.id ?? "";
    field("providerName").value = provider?.name ?? ""; field("providerType").value = provider?.type ?? "openai-compatible";
    field("baseUrl").value = provider?.baseUrl ?? ""; field("timeout").value = String((provider?.timeoutMs ?? 60_000) / 1000);
    field("apiKey").value = ""; field("apiKey").placeholder = provider?.hasApiKey ? "Key 已保存；留空保留，填写则替换" : "首次配置需要填写 API Key";
  }
  function editModel(model) {
    currentModel = model.id; modelForm.reset(); fillProvider(settings.providers.find(provider => provider.id === model.providerId));
    for (const [name, value] of Object.entries({ modelName: model.name, modelId: model.modelId, contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens, temperature: model.temperature, modelConcurrency: model.concurrency })) field(name).value = value == null ? "" : String(value);
    field("makeDefault").checked = model.id === settings.defaultModelId; modelDirty = false; tab("models");
  }
  $("[data-new-model]").addEventListener("click", () => { currentModel = null; modelForm.reset(); fillProvider(null); field("modelId").focus(); });
  field("existingProvider").addEventListener("change", () => fillProvider(settings.providers.find(provider => provider.id === field("existingProvider").value)));
  field("providerType").addEventListener("change", () => { field("baseUrl").placeholder = field("providerType").value === "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1"; });
  modelForm.addEventListener("input", () => { modelDirty = true; });
  modelForm.addEventListener("submit", event => { event.preventDefault(); if (busy) return; void attempt(async () => {
    busy = true; message("正在保存模型配置…");
    try {
      const id = currentModel ?? crypto.randomUUID();
      settings = await request("models.save", { provider: { id: field("providerId").value.trim(), name: field("providerName").value.trim(),
        type: field("providerType").value, baseUrl: field("baseUrl").value.trim(), apiKey: field("apiKey").value || undefined, timeoutMs: Number(field("timeout").value) * 1000 },
      model: { id, providerId: field("providerId").value.trim(), name: field("modelName").value.trim(), modelId: field("modelId").value.trim(),
        contextWindow: Number(field("contextWindow").value), ...(field("maxOutputTokens").value.trim() ? { maxOutputTokens: Number(field("maxOutputTokens").value) } : {}), temperature: Number(field("temperature").value), concurrency: Number(field("modelConcurrency").value) }, makeDefault: field("makeDefault").checked });
      currentModel = id; modelDirty = false; field("apiKey").value = ""; renderSettings(); message("模型配置已保存，可以测试连接或开始分析。");
    } finally { busy = false; }
  }); });
  $("[data-test-model]").addEventListener("click", () => void attempt(async () => {
    if (!currentModel) throw new Error("请先保存模型配置，再测试连接。");
    if (modelDirty) throw new Error("配置已修改，请先保存，再测试新的连接参数。");
    if (busy) return; busy = true; $("[data-test-model]").disabled = true; message("正在测试模型连接与工具调用…");
    try { const result = await request("models.test", { modelId: currentModel }); message(`连接成功 · ${result.modelId} · ${result.latencyMs} ms · 工具调用正常`); }
    finally { busy = false; $("[data-test-model]").disabled = false; }
  }));
  $("[data-delete-model]").addEventListener("click", () => void attempt(async () => {
    if (!currentModel) throw new Error("请选择要删除的配置。");
    if (!window.confirm("删除该模型配置？正在运行的任务仍保留启动参数；删除其最后一个模型也会移除 Provider 凭据。")) return;
    settings = await request("models.remove", { modelId: currentModel }); currentModel = null; modelForm.reset(); fillProvider(null); renderSettings(); message("模型配置已删除。");
  }));
  async function loadEntries() {
    message("正在枚举暴露的 Ability 和 ExtensionAbility…");
    const result = await request("entries.list"); entries = result.components;
    const list = $("[data-entries]"); list.replaceChildren();
    let toolbar = root.querySelector(".entry-toolbar");
    if (!toolbar) {
      toolbar = document.createElement("div"); toolbar.className = "entry-toolbar";
      const countText = text("span", "", "muted"); countText.dataset.entryCount = "";
      const actions = document.createElement("div"); actions.className = "form-actions";
      const setAll = predicate => {
        for (const input of list.querySelectorAll("input[type=checkbox]")) {
          const entry = entries.find(e => e.componentId === input.value);
          input.checked = Boolean(entry && predicate(entry));
        }
        updateEntryCount();
      };
      actions.append(
        button("全选", () => setAll(() => true)),
        button("仅选公开", () => setAll(e => e.effectiveExposure === "public")),
        button("清空", () => setAll(() => false)),
      );
      toolbar.append(countText, actions);
      list.before(toolbar);
    }
    const updateEntryCount = () => {
      const checked = list.querySelectorAll("input[type=checkbox]:checked").length;
      const el = toolbar.querySelector("[data-entry-count]");
      if (el) el.textContent = `已选 ${checked} / ${entries.length} 个暴露组件`;
    };
    for (const entry of entries) {
      const row = document.createElement("label"); row.className = "entry-row";
      const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.value = entry.componentId;
      checkbox.checked = entry.effectiveExposure !== "unknown";
      checkbox.addEventListener("change", updateEntryCount);
      const main = document.createElement("span"); main.className = "entry-main";
      const head = document.createElement("span"); head.className = "entry-head";
      const nameEl = text("strong", entry.name); nameEl.title = entry.name;
      const exposure = { public: "公开入口", restricted: "受权限限制", unknown: "待确认" }[entry.effectiveExposure] ?? entry.effectiveExposure;
      head.append(nameEl, text("span", exposure, "badge"));
      const metaText = `${entry.moduleName} · ${entry.kind === "extension" ? "Extension" : "Ability"} · ${entry.srcEntry ?? "入口源码待定位"}`;
      const metaEl = text("small", metaText, "entry-meta"); metaEl.title = metaText;
      main.append(head, metaEl);
      row.append(checkbox, main); list.append(row);
    }
    if (!entries.length) list.append(text("p", "未枚举到可分析的暴露组件。请确认当前项目包含 HAP 配置；入口覆盖不完整时不能据此判断应用没有暴露入口。", "empty"));
    toolbar.hidden = !entries.length;
    updateEntryCount();
    $("[data-entry-note]").textContent = `${result.scopeComplete ? "配置枚举已完成。" : "入口枚举不完整：" + result.gaps.join("；")} 暴露状态待确认的组件需手动勾选。`;
    message("组件列表已更新。");
  }
  $("[data-refresh-entries]").addEventListener("click", () => void attempt(loadEntries));
  startForm.addEventListener("submit", event => { event.preventDefault(); if (busy) return; void attempt(async () => {
    const componentIds = [...root.querySelectorAll("[data-entries] input:checked")].map(input => input.value);
    if (!componentIds.length) throw new Error("请至少选择一个组件。");
    busy = true; $("[data-start]").disabled = true; message("正在创建安全分析任务…");
    try {
      const result = await request("runs.start", { modelId: startForm.elements.runModel.value, componentIds,
        concurrency: Number(startForm.elements.concurrency.value) });
      selectedRun = result.runId; tab("runs"); await loadRun(); message("分析已启动，可在执行过程中查看实时进展。");
    } finally { busy = false; $("[data-start]").disabled = !settings.models.length; }
  }); });
  async function loadRuns() {
    const epoch = ++runsListEpoch;
    const result = await request("runs.list"); if (disposed || epoch !== runsListEpoch) return;
    if (selectedRun && !result.runs.some(run => run.runId === selectedRun)) { selectedRun = null; clearTimeout(polling); clearConversation(); }
    const list = $("[data-runs]"); list.replaceChildren();
    for (const run of result.runs) {
      const row = button(`${labels[run.state] ?? run.state} · ${new Date(run.createdAt).toLocaleString()}`, async () => { if (deletingRun === run.runId) return; selectedRun = run.runId; await loadRun(); }, "list-row");
      row.append(text("small", `${run.model ?? "未知模型"} · ${run.runId.slice(0, 8)}`));
      row.setAttribute("aria-current", String(run.runId === selectedRun)); list.append(row);
    }
    if (!result.runs.length) list.append(text("p", "还没有分析记录", "empty"));
    if (!result.runs.length && !selectedRun) $("[data-run-detail]").replaceChildren(text("p", "还没有分析记录", "empty"));
    if (!selectedRun && result.runs[0]) { selectedRun = result.runs[0].runId; await loadRun(); }
  }
  $("[data-refresh-runs]").addEventListener("click", () => void attempt(async () => { await loadRuns(); if (selectedRun) await loadRun(); }));
  async function loadRun() {
    if (!selectedRun || disposed) return;
    if (loadingRun) { reloadRun = true; return; }
    const requestedRun = selectedRun;
    loadingRun = true;
    try {
      const run = await request("runs.get", { runId: requestedRun }); if (disposed || requestedRun !== selectedRun) return;
      renderRun(run);
      clearTimeout(polling);
      if (["preparing", "analyzing", "correlating", "verifying", "reporting"].includes(run.state)) polling = setTimeout(() => void attempt(loadRun), 1500);
      else await loadRuns();
    } catch (error) {
      if (!disposed && requestedRun === selectedRun) throw error;
    } finally {
      loadingRun = false;
      if ((reloadRun || requestedRun !== selectedRun) && !disposed) { reloadRun = false; void attempt(loadRun); }
    }
  }
  async function deleteRun(run, active) {
    if (busy || deletingRun) return;
    const prompt = active ? "停止并删除这条分析记录？该次分析的结果、证据和会话记录将被删除，无法恢复。"
      : "删除这条分析记录？该次分析的结果、证据和会话记录将被删除，无法恢复。";
    if (!window.confirm(prompt)) return;
    busy = true; deletingRun = run.runId; runsListEpoch++;
    if (selectedRun === run.runId) {
      selectedRun = null; clearTimeout(polling); clearConversation();
      $("[data-run-detail]").replaceChildren(text("p", active ? "正在停止并删除分析记录…" : "正在删除分析记录…", "empty"));
    }
    message(active ? "正在停止并删除分析记录…" : "正在删除分析记录…");
    try {
      await request("runs.delete", { runId: run.runId });
      await loadRuns(); message("分析记录已删除。");
    } catch (error) {
      if (!selectedRun) selectedRun = run.runId;
      await loadRuns(); if (selectedRun) await loadRun(); throw error;
    } finally { busy = false; deletingRun = null; }
  }
  function setDetailSubTab(name, byUser = false) {
    detailSubTab = name;
    if (byUser) manualSubTab = true;
    if (subTabsBar) {
      for (const btn of subTabsBar.querySelectorAll("button[data-subtab]")) {
        btn.setAttribute("aria-selected", String(btn.dataset.subtab === name));
      }
    }
    if (summaryPane) summaryPane.hidden = name !== "summary";
    if (fullReportPane) fullReportPane.hidden = name !== "report";
    if (processPane) processPane.hidden = name !== "process";
    conversation?.setVisible(currentTab === "runs" && name === "process");
  }
  async function loadInlineReport(run) {
    if (!fullReportPane) return;
    if (!run.reportReady) {
      fullReportPane.replaceChildren(text("p", "报告将在本次分析完成后自动生成并展示在此处。", "empty"));
      return;
    }
    const key = `${run.runId}:${run.state}:${run.components.length}:${run.contracts?.length ?? 0}:${run.verification?.length ?? 0}`;
    if (cachedReportKey === key && cachedReportMarkdown !== null) {
      renderInlineReport(run, cachedReportMarkdown);
      return;
    }
    fullReportPane.replaceChildren(text("p", "正在加载完整报告…", "muted"));
    const result = await request("runs.report", { runId: run.runId, format: "markdown" });
    if (disposed || selectedRun !== run.runId) return;
    cachedReportKey = key;
    cachedReportMarkdown = result.content;
    renderInlineReport(run, result.content);
  }
  function renderInlineReport(run, markdown) {
    if (!fullReportPane) return;
    const toolbar = document.createElement("div"); toolbar.className = "report-toolbar";
    toolbar.append(text("span", "最终安全分析报告（Markdown）", "muted"));
    const actions = document.createElement("div"); actions.className = "form-actions";
    actions.append(
      button("复制 Markdown", async () => {
        await navigator.clipboard.writeText(markdown);
        message("报告 Markdown 已复制到剪贴板。");
      }),
      button("导出 Markdown", () => download(`${run.runId}.md`, markdown)),
      button("导出 JSON", async () => {
        const result = await request("runs.report", { runId: run.runId, format: "json" });
        download(`${run.runId}.json`, result.content);
      }),
    );
    toolbar.append(actions);
    const doc = document.createElement("div"); doc.className = "report-doc";
    renderMarkdownInto(doc, markdown);
    fullReportPane.replaceChildren(toolbar, doc);
  }
  function renderRun(run) {
    const outer = $("[data-run-detail]");
    const active = ["preparing", "analyzing", "correlating", "verifying", "reporting"].includes(run.state);
    if (renderedRun !== run.runId) {
      clearConversation(); renderedRun = run.runId; manualSubTab = false; lastRunActive = active;
      runHeader = document.createElement("div");
      subTabsBar = document.createElement("div"); subTabsBar.className = "sub-tabs"; subTabsBar.setAttribute("role", "tablist");
      for (const [id, labelText] of [["summary", "审计结论"], ["report", "完整报告"], ["process", "执行过程与诊断"]]) {
        const btn = button(labelText, () => {
          setDetailSubTab(id, true);
          if (id === "report") void attempt(() => loadInlineReport(run));
        });
        btn.dataset.subtab = id;
        btn.setAttribute("role", "tab");
        subTabsBar.append(btn);
      }
      summaryPane = document.createElement("div");
      fullReportPane = document.createElement("div");
      processPane = document.createElement("div");
      conversation = createConversation({ runId: run.runId, request, inspect: (taskId, ref) => showInspection(run.runId, taskId, "request", false, ref) });
      const diag = document.createElement("details"); diag.className = "diag-details";
      diag.append(text("summary", "底层运行诊断（Token、上下文压缩与原始请求）"));
      diagBody = document.createElement("div"); diag.append(diagBody);
      processPane.append(conversation.root, diag);
      outer.replaceChildren(runHeader, subTabsBar, summaryPane, fullReportPane, processPane);
      setDetailSubTab(active ? "process" : "summary", false);
    } else if (lastRunActive && !active && !manualSubTab) {
      lastRunActive = false;
      setDetailSubTab("summary", false);
    } else {
      lastRunActive = active;
    }
    conversation.update(run);
    runHeader.replaceChildren(); summaryPane.replaceChildren(); diagBody.replaceChildren();

    const heading = document.createElement("div"); heading.className = "section-heading";
    const title = document.createElement("div");
    title.append(text("h2", labels[run.state] ?? run.state), text("p", `${run.metadata.profile.modelId} · ${run.runId.slice(0, 8)}`));
    const actions = document.createElement("div"); actions.className = "form-actions";
    if (active) actions.append(button("取消分析", async () => { message("正在停止模型请求…"); await request("runs.cancel", { runId: run.runId }); await loadRun(); await loadRuns(); message("分析已停止，结果已保存。"); }));
    else if (run.state !== "completed" && run.canResume !== false) actions.append(button("继续分析", async () => { await request("runs.resume", { runId: run.runId }); message("已从持久化记录继续分析。"); await loadRun(); await loadRuns(); }));
    if (run.reportReady) {
      actions.append(button("查看完整报告", () => { setDetailSubTab("report", true); void attempt(() => loadInlineReport(run)); }));
      actions.append(button("导出 Markdown", async () => {
        const result = await request("runs.report", { runId: run.runId, format: "markdown" }); download(`${run.runId}.md`, result.content);
      }));
    }
    actions.append(button(active ? "停止并删除" : "删除记录", () => deleteRun(run, active)));
    heading.append(title, actions); runHeader.append(heading);

    if (active || run.state === "paused") {
      for (const component of run.components) {
        const step = component.phaseProgress;
        if (!step || (active ? step.outcome !== "running" : run.state !== "paused")) continue;
        const stage = { audit: "安全审计", "shared-handler": "共享处理器审计", "chain-correlation": "跨组件链验证", discover: "发现", trace: "追踪", verify: "验证" }[step.phase] ?? step.phase;
        const seconds = step.elapsedMs === null ? undefined : Math.floor(step.elapsedMs / 1000);
        const elapsed = seconds === undefined ? "" : ` · 已用 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
        runHeader.append(text("p", `${component.name} · ${stage} · 模型调用 ${step.modelCalls} 次${elapsed}`, "muted"));
      }
    }
    if (run.error) runHeader.append(text("p", run.error, "note error"));
    if (run.resumeBlockedReason && run.state !== "completed") runHeader.append(text("p", run.resumeBlockedReason, "note"));

    const findings = run.components.flatMap(component => component.findings);
    const allTraces = run.components.flatMap(component => component.traces);
    const doneComponents = run.components.filter(component => component.state === "converged").length;
    const stats = document.createElement("div"); stats.className = "metrics";
    for (const [value, labelText] of [
      [run.groups?.length ?? findings.length, "发现漏洞"],
      [allTraces.length, "路径结论"],
      [run.contracts?.length ?? 0, "安全合约"],
      [`${doneComponents} / ${run.components.length}`, "组件完成"],
    ]) {
      const stat = document.createElement("div"); stat.append(text("strong", String(value)), text("span", labelText)); stats.append(stat);
    }
    runHeader.append(stats);

    // Tab 1: 审计结论（只保留高价值安全结论）
    const verdictLabels = { exploitable: "可利用", guarded: "强守卫阻断", "expected-behavior": "预期行为", "external-gap": "外部缺口" };
    const trustLabels = { "blocks-untrusted": "阻断不可信输入", "safe-normal-sink": "安全常规操作", "privileged-sink": "高危特权落点", conditional: "条件放行" };

    summaryPane.append(text("h3", "漏洞结论"));
    if (!findings.length) {
      const emptyMsg = active
        ? "正在审计暴露组件与可达路径…"
        : allTraces.length
          ? `未发现高危可利用漏洞；已完成 ${allTraces.length} 条攻击路径判定与 ${run.contracts?.length ?? 0} 条安全合约沉淀。`
          : "未发现漏洞候选，请结合下方组件总结与覆盖说明评估结果。";
      summaryPane.append(text("p", emptyMsg, "note"));
    }
    for (const finding of findings) {
      const review = run.verification?.find(item => item.findingId === finding.findingId) ?? finding;
      const section = document.createElement("details"); section.className = "finding"; section.open = true;
      section.append(
        text("summary", `${finding.title} · ${labels[review.status] ?? review.status}`),
        text("p", "根因：" + finding.rootCause),
        text("p", "影响：" + finding.impact),
        text("p", "前提：" + (finding.preconditions.join("；") || "未声明")),
      );
      if (finding.exploitScenario) section.append(text("p", "利用场景：" + finding.exploitScenario));
      for (const trace of allTraces.filter(trace => finding.traceIds.includes(trace.traceId))) {
        section.append(text("h4", "调用链：" + trace.conclusion));
        for (const step of trace.steps) {
          const row = document.createElement("div"); row.className = "risk-row";
          if (step.artifactId && step.pc != null) {
            row.append(button(`${step.functionEntityKey} @ ${step.pc}`, () => host.openSource({
              projectId: run.projectId, snapshotId: run.snapshotId, artifactId: step.artifactId, entityKey: step.functionEntityKey, pc: step.pc,
            }), "source-link"));
          }
          row.append(text("span", step.description, "muted"));
          section.append(row);
        }
      }
      const evBar = document.createElement("div"); evBar.className = "inline-actions";
      for (const ref of finding.evidence ?? []) evBar.append(button(`查看证据 ${ref.evidenceId.slice(-12)}`, () => showEvidence(run.runId, ref.evidenceId)));
      if (evBar.childNodes.length) section.append(evBar);
      if (review.counterEvidence?.length) section.append(text("p", "独立复核：" + review.counterEvidence.join("；"), "note"));
      summaryPane.append(section);
    }

    summaryPane.append(text("h3", "组件与续追任务总结"));
    const taskKindLabels = { shared_handler: "共享处理器", chain_correlation: "跨组件链" };
    for (const component of run.components) {
      const card = document.createElement("div"); card.className = "component-result";
      const queuedLabel = component.phaseProgress?.outcome === "paused" ? "已暂停"
        : component.phaseProgress || component.turnsUsed > 0 ? "待继续" : "等待开始";
      const label = component.state === "queued" && !active ? queuedLabel : labels[component.state] ?? component.state;
      const kindBadge = taskKindLabels[component.taskKind];
      card.append(text("strong", component.name));
      if (kindBadge) card.append(text("span", kindBadge, "badge"));
      card.append(text("span", label, "badge"));
      if (component.summary) card.append(text("p", component.summary));
      else card.append(text("p", active ? "审计进行中…" : `已判定路径 ${component.traces.length} 条，发现漏洞 ${component.findings.length} 条。`, "muted"));
      if (component.error) card.append(text("p", component.error, "note error"));
      summaryPane.append(card);
    }

    if (allTraces.length) {
      summaryPane.append(text("h3", `路径处置结论（${allTraces.length} 条）`));
      for (const trace of allTraces) {
        const item = document.createElement("div"); item.className = "component-result";
        const badge = verdictLabels[trace.verdict] ?? trace.verdict ?? "已分析";
        item.append(text("strong", trace.riskIds?.[0] ?? trace.traceId), text("span", badge, "badge"), text("p", trace.conclusion));
        if (trace.counterEvidence?.length) item.append(text("p", "依据 / 反证：" + trace.counterEvidence.join("；"), "muted"));
        if (trace.evidence?.length) {
          const evBar = document.createElement("div"); evBar.className = "inline-actions";
          for (const ref of trace.evidence) evBar.append(button(`查看证据 ${ref.evidenceId.slice(-12)}`, () => showEvidence(run.runId, ref.evidenceId)));
          item.append(evBar);
        }
        summaryPane.append(item);
      }
    }

    if (run.contracts?.length) {
      const contractsBox = document.createElement("details"); contractsBox.open = findings.length === 0;
      contractsBox.append(text("summary", `复用安全合约（${run.contracts.length} 条）`));
      for (const contract of run.contracts) {
        const card = document.createElement("div"); card.className = "component-result";
        card.append(
          text("strong", contract.symbolName),
          text("span", `${contract.contractKind} · ${trustLabels[contract.trustVerdict] ?? contract.trustVerdict}`, "badge"),
          text("p", contract.taintSummary),
        );
        if (contract.enforcedChecks?.length) card.append(text("p", "校验点：" + contract.enforcedChecks.join("；"), "muted"));
        contractsBox.append(card);
      }
      summaryPane.append(contractsBox);
    }

    const gaps = [...new Set([...(run.metadata.entryGaps ?? []), ...run.evidence.flatMap(item => item.coverage?.gaps ?? [])])];
    if (run.components.some(component => component.state !== "converged")) gaps.push("部分组件尚未完全收敛");
    summaryPane.append(text("p", `覆盖说明 · 快照 ${run.snapshotId.slice(0, 12)} · ${gaps.length ? gaps.join("；") : "无额外覆盖缺口"}。静态分析仅基于当前反编译证据，不构成绝对安全证明。`, "note"));

    // Tab 2: 完整报告（如果当前在完整报告页，同步刷新）
    if (detailSubTab === "report") void attempt(() => loadInlineReport(run));

    // Tab 3 底部折叠诊断区：Token、压缩、原始请求/响应（按需查看，不干扰主结论）
    diagBody.append(button("查看请求用量诊断", () => showMetrics(run.runId)));
    if (run.usage) {
      const total = run.usage.total;
      diagBody.append(text("p", `累计 Token ${total.settledTokens.toLocaleString()}（输入 ${(total.inputTokens ?? 0).toLocaleString()} / 输出 ${(total.outputTokens ?? 0).toLocaleString()}）· 模型请求 ${total.modelCalls ?? 0} 次`, "muted"));
    }
    for (const component of run.components) {
      const row = document.createElement("div"); row.className = "component-result";
      row.append(
        text("strong", component.name),
        text("p", `执行 ${component.turnsUsed ?? 0} 步 · 工具调用 ${component.progress?.toolCalls ?? 0} 次 · 上下文压缩 ${component.context?.compactions ?? 0} 次 · 当前输入约 ${component.context?.estimatedInputTokens ?? 0} Token`, "muted"),
      );
      if (component.context?.contextId) {
        const bar = document.createElement("div"); bar.className = "inline-actions";
        bar.append(button("查看模型输入", () => showInspection(run.runId, component.taskId, "request")));
        const responseButton = button(component.context.responseReady ? "查看模型响应" : (requestLabels[component.context.requestState] ?? "暂无完整响应"),
          () => showInspection(run.runId, component.taskId, "response"));
        responseButton.disabled = !component.context.responseReady;
        bar.append(responseButton);
        if (component.context.activeSummaryId) bar.append(button("查看压缩摘要", () => showInspection(run.runId, component.taskId, "summary")));
        row.append(bar);
      }
      diagBody.append(row);
    }
  }
  async function showMetrics(runId) {
    const result = await request("runs.metrics", { runId });
    if (disposed || runId !== selectedRun) return;
    const table = document.createElement("table");
    const header = table.createTHead().insertRow();
    for (const label of ["指标", "分析请求", "摘要请求"]) header.append(text("th", label));
    const body = table.createTBody();
    const number = value => value.toLocaleString(undefined, { maximumFractionDigits: 1 });
    const describe = (value, format = number) => value.count
      ? `${format(value.median)} / ${format(value.p95)}（${number(value.count)} 个样本）` : "无可用样本";
    for (const [label, cell] of [
      ["已发出 / 已存档响应", row => `${number(row.sent)} / ${number(row.complete)}`],
      ["已跳过、未发出", row => number(row.skipped)],
      ["请求存档大小（中位数 / P95）", row => describe(row.auditBytes, formatBytes)],
      ["输入 Token，模型报告（中位数 / P95）", row => describe(row.providerTokens)],
      ["输入 Token，模型报告合计", row => row.providerTokens.total === null ? "无可用样本" : number(row.providerTokens.total)],
      ["输入 Token，本地估算（中位数 / P95）", row => describe(row.estimatedTokens)],
      ["请求耗时（中位数 / P95）", row => describe(row.elapsedMs, ms => `${number(ms / 1000)} 秒`)],
      ["已结束请求累计耗时", row => row.elapsedMs.total === null ? "无可用样本" : `${number(row.elapsedMs.total / 1000)} 秒`],
    ]) {
      const line = body.insertRow();
      line.append(text("th", label), ...result.requests.map(row => text("td", cell(row))));
    }
    const dialog = $("[data-metrics-dialog]");
    $("[data-metrics-content]").replaceChildren(text("p", `已记录上下文压缩 ${number(result.compactions)} 次。`),
      table, text("p", "累计耗时按请求相加。存档体积来自本地记录。旧记录可能缺少部分指标。", "muted"));
    if (!dialog.open) dialog.showModal();
  }
  $("[data-close-metrics]").addEventListener("click", () => $("[data-metrics-dialog]").close());
  async function showEvidence(runId, id, more = false) {
    const result = await request("runs.evidence", { runId, evidenceId: id, offset: more ? evidenceOffset : 0 });
    evidenceId = id; evidenceOffset = result.nextOffset;
    inspection = null;
    $("[data-inspection-peer]").hidden = true;
    $("[data-evidence-dialog] h2").textContent = "原始证据";
    $("[data-evidence-dialog]").setAttribute("aria-label", "原始证据");
    const pre = $("[data-evidence-content]"); pre.textContent = more ? pre.textContent + result.content : `${result.tool}\n${result.hash}\n\n${result.content}`;
    $("[data-evidence-more]").hidden = evidenceOffset === null;
    if (!$("[data-evidence-dialog]").open) $("[data-evidence-dialog]").showModal();
  }
  async function showInspection(runId, taskId, kind, more = false, pinnedRef) {
    const ref = more ? inspection.ref : pinnedRef;
    const result = await request("runs.context", { runId, taskId, kind, ...(ref ? { ref } : {}), offset: more ? evidenceOffset : 0 });
    inspection = { runId, taskId, kind, ref: result.ref }; evidenceOffset = result.nextOffset;
    $("[data-evidence-dialog] h2").textContent = result.tool;
    $("[data-evidence-dialog]").setAttribute("aria-label", result.tool);
    const header = [result.tool, result.ref, result.hash,
      kind === "response" && result.ready !== false && result.isLatestRequest === false ? "这是最近已完成请求的响应；对应输入可在下方查看。" : null].filter(Boolean).join("\n");
    const pre = $("[data-evidence-content]"); pre.textContent = more ? pre.textContent + result.content : `${header}\n\n${result.content}`;
    $("[data-inspection-peer]").hidden = kind === "summary";
    $("[data-inspection-peer]").textContent = kind === "response" ? "查看对应输入" : "查看对应响应";
    $("[data-evidence-more]").hidden = evidenceOffset === null;
    if (!$("[data-evidence-dialog]").open) $("[data-evidence-dialog]").showModal();
  }
  $("[data-close-evidence]").addEventListener("click", () => $("[data-evidence-dialog]").close());
  $("[data-inspection-peer]").addEventListener("click", () => void attempt(() => showInspection(inspection.runId, inspection.taskId,
    inspection.kind === "response" ? "request" : "response", false, inspection.ref)));
  $("[data-evidence-more]").addEventListener("click", () => void attempt(() => inspection
    ? showInspection(inspection.runId, inspection.taskId, inspection.kind, true) : showEvidence(selectedRun, evidenceId, true)));
  async function initialize() {
    await loadSettings();
    if (disposed) return;
    if (settings.models[0]) editModel(settings.models.find(model => model.id === settings.defaultModelId) ?? settings.models[0]);
    const status = await request("runtime.status");
    if (disposed) return;
    $("[data-runtime]").textContent = status.state === "ready" ? "插件就绪" : `插件${labels[status.state] ?? status.state}`;
    if (status.state !== "ready") {
      message(status.lastError ?? "插件尚未就绪，请检查桌面运行时。", true);
      if (!settings.models.length) tab("models");
      return;
    }
    if (!settings.models.length) { tab("models"); message("先添加 Provider 与模型配置，再测试连接。"); }
    else if (settings.providers.some(provider => !provider.hasApiKey)) {
      const missing = settings.models.find(model => !settings.providers.find(provider => provider.id === model.providerId)?.hasApiKey);
      if (missing) editModel(missing);
      tab("models"); message("模型参数已保留，请重新填写 API Key 并保存。旧版系统加密凭据不再自动读取。");
    }
    else { tab("analysis"); if (status.attachment) await loadEntries(); else message("请先在主程序打开 HAP 或已有项目。"); }
  }
  void attempt(async () => {
    try { await initialize(); }
    catch (error) {
      if (!disposed && $("[data-runtime]").textContent === "正在连接插件…") $("[data-runtime]").textContent = "插件连接失败";
      throw error;
    }
  });
  return { dispose() { disposed = true; clearTimeout(polling); clearConversation(); root.replaceChildren(); } };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB"];
  const unit = Math.min(units.length, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toFixed(1)} ${units[unit - 1]}`;
}

function download(name, content) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" }), url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Safe, zero-dependency monochrome Markdown renderer using DOM APIs only. */
function renderMarkdownInto(container, markdown) {
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const appendInline = (parent, text) => {
    const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let last = 0;
    for (const match of text.matchAll(tokenRe)) {
      if (match.index > last) parent.append(document.createTextNode(text.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith("`")) {
        const code = document.createElement("code"); code.textContent = token.slice(1, -1); parent.append(code);
      } else {
        const strong = document.createElement("strong"); strong.textContent = token.slice(2, -2); parent.append(strong);
      }
      last = match.index + token.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  };
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith("```")) {
      const codeLines = []; i++;
      while (i < lines.length && !lines[i].startsWith("```")) { codeLines.push(lines[i]); i++; }
      i++;
      const pre = document.createElement("pre"); pre.textContent = codeLines.join("\n"); container.append(pre);
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const el = document.createElement(`h${heading[1].length}`); appendInline(el, heading[2]); container.append(el); i++; continue;
    }
    if (line.startsWith("|") && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())) {
      const parseCells = row => row.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, "|").trim());
      const table = document.createElement("table");
      const headRow = table.createTHead().insertRow();
      for (const cell of parseCells(line)) { const th = document.createElement("th"); appendInline(th, cell); headRow.append(th); }
      i += 2;
      const body = table.createTBody();
      while (i < lines.length && lines[i].startsWith("|")) {
        const tr = body.insertRow();
        for (const cell of parseCells(lines[i])) { const td = document.createElement("td"); appendInline(td, cell); tr.append(td); }
        i++;
      }
      container.append(table); continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const ul = document.createElement("ul");
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        const li = document.createElement("li"); appendInline(li, lines[i].replace(/^\s*[-*]\s+/, "")); ul.append(li); i++;
      }
      container.append(ul); continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement("ol");
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement("li"); appendInline(li, lines[i].replace(/^\s*\d+\.\s+/, "")); ol.append(li); i++;
      }
      container.append(ol); continue;
    }
    const p = document.createElement("p"); appendInline(p, line); container.append(p); i++;
  }
}
