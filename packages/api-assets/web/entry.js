const base = "/api/api-assets";
const states = { running: "扫描中", paused: "已暂停", complete: "扫描完成", partial: "部分完成", failed: "扫描失败" };
const fieldStates = { resolved: "已解析", partial: "部分解析", unknown: "未知" };

export function mount(container, { api, openSource }) {
  const root = container.attachShadow({ mode: "open" });
  root.innerHTML = `<link rel="stylesheet" href="/plugins/api-assets/styles.css">
    <main>
      <header>
        <div class="segments" aria-label="资产类型">
          <button data-kind="request" aria-pressed="true">请求</button>
          <button data-kind="configuration" aria-pressed="false">配置地址</button>
        </div>
        <input type="search" aria-label="筛选资产" placeholder="地址、方法、模块或文件">
        <select aria-label="分析记录" hidden><option value="">当前索引</option></select>
        <div class="actions">
          <button data-action="start">扫描</button>
          <button data-action="pause" hidden>暂停</button>
          <button data-action="resume" hidden>继续</button>
          <button data-export disabled>导出 JSON</button>
        </div>
      </header>
      <p class="status" role="status"></p>
      <div class="body">
        <section class="results" aria-label="资产列表">
          <div class="rows"></div>
          <button data-more hidden>加载更多</button>
        </section>
        <aside aria-label="资产证据"></aside>
      </div>
    </main>`;
  const find = selector => root.querySelector(selector);
  const status = find(".status"), search = find("input"), rows = find(".rows"), details = find("aside"), more = find("[data-more]");
  const start = find('[data-action="start"]'), pause = find('[data-action="pause"]'), resume = find('[data-action="resume"]');
  const download = find("[data-export]"), history = find("select");
  let disposed = false, timer, searchTimer, pending = false, request = 0, statusRequest = 0, cursor = null, scope = null, progress = "", historyKey = "", historyRevision;
  let kind = sessionStorage.getItem("arkreverse.api-assets.kind") === "configuration" ? "configuration" : "request";
  search.value = sessionStorage.getItem("arkreverse.api-assets.query") ?? "";

  function selectKind() {
    for (const tab of root.querySelectorAll("[data-kind]")) tab.setAttribute("aria-pressed", String(tab.dataset.kind === kind));
  }
  function text(tag, value, className = "") {
    const node = document.createElement(tag); node.textContent = value; node.className = className; return node;
  }
  function button(label, press) {
    const element = text("button", label); element.addEventListener("click", press); return element;
  }

  function describe(item, context) {
    details.replaceChildren();
    const current = context.analysisKey === scope?.analysisKey;
    if (item.kind === "configuration") {
      details.append(text("h3", "配置地址"), text("p", item.address), text("p", item.path),
        text("code", item.pointer || "/"), text("p", item.contentHash, "muted"));
      if (current) details.append(button("打开配置条目", () => {
          void openSource({ projectId: context.projectId, analysisKey: context.analysisKey,
            kind: "configuration", fileId: item.fileId, pointer: item.pointer });
        }));
      return;
    }
    details.append(text("h3", item.functionName), text("p", item.logicalPath), text("p", `${item.module} · PC ${item.pc}`, "muted"));
    for (const [label, field] of [["地址", item.address], ["方法", item.method], ["选项字段", item.fields]]) {
      const section = document.createElement("section");
      section.append(text("strong", label), text("span", fieldStates[field.state], "muted"));
      if (field.value !== null) section.append(text("p", field.value || "空对象"));
      if (field.reason) section.append(text("p", field.reason, "muted"));
      if (field.pcs.length) section.append(text("p", `证据 PC ${field.pcs.join("、")}`, "muted"));
      details.append(section);
    }
    const target = { projectId: context.projectId, analysisKey: context.analysisKey, entityKey: item.entityKey, pc: item.pc };
    const links = document.createElement("div"); links.className = "actions";
    links.append(button("定位调用指令", () => { void openSource(target); }),
      button("打开函数源码", () => { void openSource({ ...target, view: "source" }); }));
    if (current) details.append(links);
  }

  async function page(append = false) {
    const generation = ++request, key = historyKey || scope?.analysisKey, before = cursor;
    more.disabled = true;
    if (!append) { cursor = null; more.hidden = true; }
    if (!key || !historyKey && !scope.run) {
      rows.replaceChildren(); details.replaceChildren();
      return;
    }
    const params = new URLSearchParams({ kind, q: search.value.trim() });
    if (historyKey) params.set("run", historyKey);
    if (append && before) params.set("cursor", before);
    try {
      const result = await api.get(`${base}/list?${params}`);
      if (disposed || generation !== request || result.analysisKey !== key) return;
      if (!append) rows.replaceChildren();
      for (const item of result.items) {
        const row = button("", () => {
          rows.querySelector(".selected")?.classList.remove("selected");
          row.classList.add("selected"); describe(item, result);
        });
        row.className = "asset-row";
        if (item.kind === "request") {
          row.append(text("span", item.method.value ?? "—", "method"),
            text("strong", item.address.value ?? "静态地址未知"),
            text("small", `${item.logicalPath} · PC ${item.pc}`, "muted"));
        } else row.append(text("strong", item.address), text("small", item.path, "muted"));
        rows.append(row);
      }
      if (!append && !result.items.length)
        rows.append(text("p", search.value ? "没有匹配项" : "当前范围暂无结果", "empty"));
      cursor = result.nextCursor;
      more.hidden = cursor === null;
    } catch (error) {
      if (!disposed && generation === request) status.textContent = error.message;
    } finally {
      if (!disposed && generation === request) more.disabled = false;
    }
  }

  async function refresh(force = false) {
    clearTimeout(timer);
    const generation = ++statusRequest;
    try {
      const next = await api.get(`${base}/status`);
      if (disposed || generation !== statusRequest) return;
      const changed = scope?.analysisKey !== next.analysisKey;
      if (changed) { details.replaceChildren(); historyKey = ""; }
      scope = next;
      const run = next.run;
      start.disabled = pending || !next.ready || next.busy;
      start.textContent = run ? "重新扫描" : "扫描";
      pause.hidden = !next.busy;
      resume.hidden = next.busy || !run || !["paused", "failed"].includes(run.state);
      download.disabled = !run && !historyKey;
      status.textContent = !next.ready ? "打开应用并等待项目索引完成后即可扫描。"
        : run ? `${states[run.state]} · 已检查 ${run.checked}/${run.total} 个候选函数${run.configFailed + run.failed ? ` · ${run.configFailed + run.failed} 项未完成` : ""}${run.error ? ` · ${run.error}` : ""}`
          : "扫描已打开项目的 HarmonyOS HTTP 调用和配置地址。";
      const version = JSON.stringify([next.analysisKey, run?.checked, run?.configDone, run?.state]);
      if (next.projectId && (force || historyRevision !== next.analysisKey)) {
        const previous = await api.get(`${base}/history`);
        if (disposed || generation !== statusRequest) return;
        historyRevision = next.analysisKey;
        history.replaceChildren(new Option("当前索引", ""));
        for (const entry of previous.runs) {
          if (entry.analysisKey === next.analysisKey) continue;
          history.append(new Option(`${states[entry.state]} · ${entry.analysisKey.slice(0, 8)}`, entry.analysisKey));
        }
        history.hidden = history.options.length <= 1;
        history.value = historyKey;
      }
      if (historyKey) {
        status.textContent = "历史索引结果 · 可查看和导出";
      }
      if (force || progress !== version) {
        progress = version;
        if (force || !historyKey && (!cursor || changed)) await page();
      }
    } catch (error) {
      if (!disposed) status.textContent = error.message;
    } finally {
      if (!disposed && generation === statusRequest) timer = setTimeout(() => { void refresh(); }, scope?.busy ? 700 : 1800);
    }
  }

  async function action(name) {
    if (pending) return;
    pending = true;
    clearTimeout(timer);
    statusRequest++;
    if (name === "start") {
      request++;
      rows.replaceChildren();
      details.replaceChildren();
      cursor = null;
      more.hidden = true;
      historyKey = "";
    }
    start.disabled = pause.disabled = resume.disabled = true;
    try { await api.post(`${base}/${name}`, {}); }
    catch (error) { if (!disposed) status.textContent = error.message; }
    finally {
      pending = false;
      pause.disabled = resume.disabled = false;
      if (!disposed) void refresh(true);
    }
  }
  for (const tab of root.querySelectorAll("[data-kind]")) tab.addEventListener("click", () => {
    kind = tab.dataset.kind; sessionStorage.setItem("arkreverse.api-assets.kind", kind);
    selectKind(); details.replaceChildren(); void page();
  });
  for (const control of root.querySelectorAll("[data-action]"))
    control.addEventListener("click", () => { void action(control.dataset.action); });
  search.addEventListener("input", () => {
    sessionStorage.setItem("arkreverse.api-assets.query", search.value);
    clearTimeout(searchTimer); searchTimer = setTimeout(() => { details.replaceChildren(); void page(); }, 190);
  });
  history.addEventListener("change", () => {
    historyKey = history.value; details.replaceChildren(); void refresh(true);
  });
  more.addEventListener("click", () => { if (cursor) void page(true); });
  download.addEventListener("click", async () => {
    try {
      const report = await api.get(`${base}/report${historyKey ? "?run=" + encodeURIComponent(historyKey) : ""}`);
      if (!report || disposed) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url; link.download = "arkreverse-api-assets.json"; root.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { if (!disposed) status.textContent = error.message; }
  });
  selectKind(); void refresh(true);
  return { dispose() { disposed = true; clearTimeout(timer); clearTimeout(searchTimer); } };
}
