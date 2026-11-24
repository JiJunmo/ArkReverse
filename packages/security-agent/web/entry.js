import { createConversation } from "./conversation.js";

const labels = { preparing: "准备中", analyzing: "分析中", discovering: "寻找风险", tracing: "追踪链路", queued: "等待", converged: "已收敛",
  "max-rounds": "达到轮次上限", partial: "未完成", failed: "失败", completed: "已完成", cancelled: "已取消", interrupted: "已中断",
  correlating: "整理与合并", verifying: "独立验证", reporting: "生成报告", candidate: "候选", "needs-evidence": "待补证据", "supported-static": "静态支持", rejected: "已排除" };
const requestLabels = { prepared: "准备发送", pending: "等待模型响应", complete: "模型已返回", failed: "请求失败", cancelled: "请求已取消", skipped: "正在重建上下文", interrupted: "请求已中断" };

export function mount(container, host) {
  const root = container.attachShadow({ mode: "open" });
  root.innerHTML = `<link rel="stylesheet" href="/plugins/security-agent/styles.css">
  <div class="shell" data-theme="${host.theme === "dark" ? "dark" : "light"}">
    <header><div><span class="eyebrow">ARKREVERSE · AGENT</span><h1>安全分析</h1></div><div class="header-actions"><span data-runtime class="muted">正在连接插件</span><button data-close aria-label="关闭安全分析">关闭</button></div></header>
    <nav aria-label="安全分析导航"><button data-tab="analysis" aria-selected="true">新建分析</button><button data-tab="runs">分析记录</button><button data-tab="models">模型配置</button></nav>
    <div class="message" data-message role="status" aria-live="polite"></div>
    <main>
      <section data-view="analysis"><div class="section-heading"><div><h2>从暴露组件开始</h2><p>每个组件独立循环：发现风险操作 → 追踪完整链路。连续两轮无新增风险，或达到轮次上限后停止。</p></div><button data-refresh-entries>刷新组件</button></div>
        <form data-start-form><div class="run-options"><label>分析模型<select name="runModel" required></select></label><label>最大轮次<input name="maxRounds" type="number" min="1" max="50" value="12" required></label><label>组件并行数<input name="concurrency" type="number" min="1" max="8" value="2" required></label></div>
        <div data-entry-note class="note">打开 HAP 并完成导入后，刷新暴露组件。</div><div data-entries class="entry-list"></div>
        <div class="footer-actions"><span class="muted">应用代码与分析证据将发送给所选模型服务；当前版本执行静态分析。</span><button class="primary" type="submit" data-start>开始分析</button></div></form>
      </section>
      <section data-view="runs" hidden><div class="section-heading"><div><h2>分析记录</h2><p>查看逐轮新增风险、调用链、证据和覆盖限制。已中断任务可在原快照上继续。</p></div><button data-refresh-runs>刷新记录</button></div>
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
  </div>`;
  const $ = selector => root.querySelector(selector);
  const modelForm = $("[data-model-form]"), startForm = $("[data-start-form]");
  const field = name => modelForm.elements.namedItem(name);
  let settings = { models: [], providers: [], defaultModelId: null }, entries = [], currentModel = null, selectedRun = null;
  let disposed = false, polling = null, busy = false, loadingRun = false, reloadRun = false, evidenceOffset = null, evidenceId = null, modelDirty = false;
  let inspection = null;
  let conversation = null, renderedRun = null, runHeader = null, reportBody = null, currentTab = "analysis";
  function clearConversation() { conversation?.dispose(); conversation = null; renderedRun = null; }
  let deletingRun = null;
  let runsListEpoch = 0;
  const request = (method, payload = {}) => host.api.request(method, payload);
  const message = (text, error = false) => { if (disposed) return; $("[data-message]").textContent = text; $("[data-message]").classList.toggle("error", error); };
  const attempt = async action => { try { await action(); } catch (error) { message(error.message ?? String(error), true); } };
  const button = (text, action, className = "") => { const node = document.createElement("button"); node.textContent = text; node.className = className; node.type = "button"; node.addEventListener("click", () => void attempt(action)); return node; };
  const text = (tag, value, className = "") => { const node = document.createElement(tag); node.textContent = value; node.className = className; return node; };
  function tab(name) {
    currentTab = name; conversation?.setVisible(name === "runs");
    for (const section of root.querySelectorAll("[data-view]")) section.hidden = section.dataset.view !== name;
    for (const button of root.querySelectorAll("[data-tab]")) button.setAttribute("aria-selected", String(button.dataset.tab === name));
    if (name === "runs") void attempt(loadRuns);
  }
  for (const node of root.querySelectorAll("[data-tab]")) node.addEventListener("click", () => tab(node.dataset.tab));
  $("[data-close]").addEventListener("click", () => container.dispatchEvent(new Event("security-close", { bubbles: true, composed: true })));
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
    for (const entry of entries) {
      const row = document.createElement("label"); row.className = "entry-row";
      const checkbox = document.createElement("input"); checkbox.type = "checkbox"; checkbox.value = entry.componentId;
      checkbox.checked = entry.effectiveExposure !== "unknown";
      const description = document.createElement("span"); description.append(text("strong", entry.name), text("small", `${entry.moduleName} · ${entry.kind === "extension" ? "ExtensionAbility" : "Ability"} · ${entry.srcEntry ?? "入口源码待定位"}`));
      const exposure = { public: "公开入口", restricted: "受权限限制", unknown: "暴露状态待确认" }[entry.effectiveExposure] ?? entry.effectiveExposure;
      row.append(checkbox, description, text("span", exposure, "badge")); list.append(row);
    }
    if (!entries.length) list.append(text("p", "未枚举到可分析的暴露组件。请确认当前项目包含 HAP 配置；入口覆盖不完整时不能据此判断应用没有暴露入口。", "empty"));
    $("[data-entry-note]").textContent = `${entries.length} 个可选组件。${result.scopeComplete ? "配置枚举已完成。" : "入口枚举不完整：" + result.gaps.join("；")} 暴露状态待确认的组件需手动勾选。`;
    message("组件列表已更新。");
  }
  $("[data-refresh-entries]").addEventListener("click", () => void attempt(loadEntries));
  startForm.addEventListener("submit", event => { event.preventDefault(); if (busy) return; void attempt(async () => {
    const componentIds = [...root.querySelectorAll("[data-entries] input:checked")].map(input => input.value);
    if (!componentIds.length) throw new Error("请至少选择一个组件。");
    busy = true; $("[data-start]").disabled = true; message("正在创建安全分析任务…");
    try {
      const result = await request("runs.start", { modelId: startForm.elements.runModel.value, componentIds,
        maxRounds: Number(startForm.elements.maxRounds.value), concurrency: Number(startForm.elements.concurrency.value) });
      selectedRun = result.runId; tab("runs"); await loadRun(); message("分析已启动，可查看逐轮进度或随时取消。");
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
  function renderRun(run) {
    const outer = $("[data-run-detail]");
    if (renderedRun !== run.runId) {
      clearConversation(); renderedRun = run.runId;
      runHeader = document.createElement("div");
      conversation = createConversation({ runId: run.runId, request, inspect: (taskId, ref) => showInspection(run.runId, taskId, "request", false, ref) });
      const report = document.createElement("details"); report.dataset.report = ""; report.open = true;
      report.append(text("summary", "分析结果与证据")); reportBody = document.createElement("div"); report.append(reportBody);
      outer.replaceChildren(runHeader, conversation.root, report);
      conversation.setVisible(currentTab === "runs");
    }
    conversation.update(run);
    runHeader.replaceChildren(); reportBody.replaceChildren();
    const detail = reportBody;
    const heading = document.createElement("div"); heading.className = "section-heading";
    const title = document.createElement("div"); title.append(text("h2", labels[run.state] ?? run.state), text("p", `${run.metadata.profile.modelId} · ${run.runId}`));
    const actions = document.createElement("div"); actions.className = "form-actions";
    const active = ["preparing", "analyzing", "correlating", "verifying", "reporting"].includes(run.state);
    if (active) actions.append(button("取消分析", async () => { message("正在停止模型请求…"); await request("runs.cancel", { runId: run.runId }); await loadRun(); await loadRuns(); message("分析已停止，结果已保存。"); }));
    else if (run.state !== "completed" && run.canResume !== false) actions.append(button("继续分析", async () => { await request("runs.resume", { runId: run.runId }); message("已从持久化记录继续分析。"); await loadRun(); await loadRuns(); }));
    if (run.reportReady) for (const [format, name] of [["markdown", "导出 Markdown"], ["json", "导出 JSON"]]) actions.append(button(name, async () => {
      const result = await request("runs.report", { runId: run.runId, format }); download(`${run.runId}.${format === "json" ? "json" : "md"}`, result.content);
    }));
    actions.append(button(active ? "停止并删除" : "删除记录", () => deleteRun(run, active)));
    heading.append(title, actions); runHeader.append(heading);
    if (run.error) runHeader.append(text("p", run.error, "note error"));
    if (run.deletionPending) runHeader.append(text("p", "上次删除尚未完成，可点击删除记录重试。", "note"));
    if (run.resumeBlockedReason && run.state !== "completed") runHeader.append(text("p", run.resumeBlockedReason, "note"));
    const findings = run.components.flatMap(component => component.findings);
    const stats = document.createElement("div"); stats.className = "metrics";
    for (const [value, label] of [[run.components.length, "组件"], [run.components.reduce((sum, component) => sum + component.roundsCompleted, 0), "累计轮次"], [run.risks.length, "风险操作"], [run.groups?.length ?? findings.length, "候选 / 漏洞组"]]) {
      const stat = document.createElement("div"); stat.append(text("strong", String(value)), text("span", label)); stats.append(stat);
    }
    runHeader.append(stats);
    if (run.usage) {
      const total = run.usage.total;
      detail.append(text("p", `累计 Token ${total.settledTokens.toLocaleString()} · 输入 ${(total.inputTokens ?? 0).toLocaleString()} · 输出 ${(total.outputTokens ?? 0).toLocaleString()} · 请求 ${total.modelCalls ?? 0} 次 · 未结算或未知估算 ${(total.reservedTokens + total.unknownTokens).toLocaleString()}。用量仅统计，不按总 Token 中止分析。`, "muted"));
      const usage = document.createElement("details"), table = document.createElement("table"), header = document.createElement("tr");
      usage.append(text("summary", "各 Agent 独立用量"));
      for (const label of ["Agent", "请求次数", "输入 Token", "输出 Token", "未结算或未知估算"]) header.append(text("th", label));
      table.append(header);
      for (const agent of run.usage.agents) {
        const row = document.createElement("tr"), component = run.components.find(component => component.taskId === agent.componentTaskId);
        for (const value of [`${component?.name ?? agent.agentId} · ${agent.role === "verifier" ? "独立验证" : "发现 / 追踪"}`,
          agent.usage.modelCalls ?? 0, agent.usage.inputTokens ?? 0, agent.usage.outputTokens ?? 0, agent.usage.reservedTokens + agent.usage.unknownTokens]) row.append(text("td", String(value)));
        table.append(row);
      }
      usage.append(table); detail.append(usage);
    }
    detail.append(text("h3", "组件与轮次"));
    for (const component of run.components) {
      const section = document.createElement("div"); section.className = "component-result";
      section.append(text("strong", component.name), text("span", component.state === "queued" && !active ? "尚未启动" : labels[component.state] ?? component.state, "badge"),
        text("p", `已完成 ${component.roundsCompleted} 轮 · 连续空轮 ${component.emptyStreak} · 每轮新增 [${component.rounds.map(round => round.newRiskCount).join(", ")}]`, "muted"));
      if (component.progress) section.append(text("p", `工具读取 ${component.progress.toolCalls} 次 · ${component.progress.lastTool} · ${component.progress.status === "reading" ? "正在读取" : component.progress.status === "error" ? "读取失败" : "已返回"}`, "muted"));
      if (component.context) section.append(text("p", `${requestLabels[component.context.requestState] ?? "请求状态未知"} · 当前请求约 ${component.context.estimatedInputTokens ?? 0} 输入 Token · 已压缩 ${component.context.compactions ?? 0} 次${component.context.activeSummaryId ? " · 结构化记忆已保存" : ""}`, "muted"));
      if (component.state === "tracing" && component.context?.batchCount) section.append(text("p", `追踪批次 ${component.context.batchNo} / ${component.context.batchCount}`, "muted"));
      if (component.context?.contextId) {
        section.append(button("查看模型输入", () => showInspection(run.runId, component.taskId, "request")));
        const responseButton = button(component.context.responseReady ? "查看模型响应" : ["prepared", "pending"].includes(component.context.requestState) ? "等待模型响应" : "暂无完整响应",
          () => showInspection(run.runId, component.taskId, "response"));
        responseButton.disabled = !component.context.responseReady; section.append(responseButton);
        if (component.context.activeSummaryId) section.append(button("查看压缩摘要", () => showInspection(run.runId, component.taskId, "summary")));
      }
      if (component.pendingWork.length) section.append(text("p", "待办：" + component.pendingWork.join("；"), "note"));
      if (component.error) section.append(text("p", component.error, "note error"));
      detail.append(section);
    }
    detail.append(text("h3", "风险操作"));
    if (!run.risks.length) detail.append(text("p", active ? "正在寻找风险操作…" : "当前未登记风险操作。请结合覆盖限制评估结果。", "muted"));
    for (const risk of run.risks) {
      const row = document.createElement("div"); row.className = "risk-row";
      row.append(text("span", `${risk.operationKind} · ${risk.dataRole}`), button(`${risk.displayName ?? risk.functionEntityKey} @ ${risk.pc}${risk.logicalPath ? " · " + risk.logicalPath : ""}`, () => host.openSource({
        projectId: run.projectId, snapshotId: run.snapshotId, artifactId: risk.artifactId, entityKey: risk.functionEntityKey, pc: risk.pc }), "source-link"));
      detail.append(row);
    }
    detail.append(text("h3", "链路与漏洞结论"));
    if (!findings.length) detail.append(text("p", "尚无漏洞候选。风险操作数量与漏洞数量分别计算。", "muted"));
    for (const finding of findings) {
      const review = run.verification?.find(item => item.findingId === finding.findingId) ?? finding;
      const section = document.createElement("details"); section.className = "finding";
      section.append(text("summary", `${finding.title} · ${labels[review.status] ?? review.status}`),
        text("p", "根因：" + finding.rootCause), text("p", "影响：" + finding.impact), text("p", "前提：" + (finding.preconditions.join("；") || "未声明")));
      for (const trace of run.components.flatMap(component => component.traces).filter(trace => finding.traceIds.includes(trace.traceId))) {
        section.append(text("h4", "链路：" + trace.conclusion));
        for (const step of trace.steps) section.append(text("p", `${step.functionEntityKey} @ ${step.pc} — ${step.description}`, "mono"));
      }
      for (const ref of finding.evidence ?? []) section.append(button(`查看证据 ${ref.evidenceId.slice(-12)}`, () => showEvidence(run.runId, ref.evidenceId)));
      if (review.counterEvidence?.length) section.append(text("p", "验证 / 反证：" + review.counterEvidence.join("；"), "note"));
      detail.append(section);
    }
    if (run.components.some(component => component.traces.length)) {
      const traces = document.createElement("details"); traces.append(text("summary", "查看所有已分析链路（含无漏洞的链路）"));
      for (const trace of run.components.flatMap(component => component.traces)) {
        traces.append(text("h4", trace.conclusion));
        for (const step of trace.steps) traces.append(text("p", `${step.functionEntityKey} @ ${step.pc} — ${step.description}`, "mono"));
        for (const ref of trace.evidence) traces.append(button("查看链路证据", () => showEvidence(run.runId, ref.evidenceId)));
      }
      detail.append(traces);
    }
    const gaps = [...new Set([...(run.metadata.entryGaps ?? []), ...run.evidence.flatMap(item => item.coverage?.gaps ?? [])])];
    if (run.components.some(component => component.state !== "converged")) gaps.push("部分组件尚未收敛，请检查轮次和待办");
    detail.append(text("h3", "覆盖与限制"), text("p", `快照 ${run.snapshotId.slice(0, 16)} · ${gaps.length ? gaps.join("；") : "未记录额外覆盖缺口"}。收敛仅表示所用搜索策略连续两轮无新增风险，并不构成安全证明。`, "note"));
  }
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
    if (settings.models[0]) editModel(settings.models.find(model => model.id === settings.defaultModelId) ?? settings.models[0]);
    const status = await request("runtime.status");
    $("[data-runtime]").textContent = status.state === "ready" ? "插件就绪" : `插件${labels[status.state] ?? status.state}`;
    if (status.state !== "ready") message(status.lastError ?? "插件尚未就绪，请检查桌面运行时。", true);
    if (!settings.models.length) { tab("models"); message("先添加 Provider 与模型配置，再测试连接。"); }
    else if (settings.providers.some(provider => !provider.hasApiKey)) {
      const missing = settings.models.find(model => !settings.providers.find(provider => provider.id === model.providerId)?.hasApiKey);
      if (missing) editModel(missing);
      tab("models"); message("模型参数已保留，请重新填写 API Key 并保存。旧版系统加密凭据不再自动读取。");
    }
    else { tab("analysis"); if (status.attachment) await loadEntries(); else message("请先在主程序打开 HAP 或已有项目。"); }
  }
  void attempt(initialize);
  return { dispose() { disposed = true; clearTimeout(polling); clearConversation(); root.replaceChildren(); } };
}

function download(name, content) {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" }), url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 5000);
}
