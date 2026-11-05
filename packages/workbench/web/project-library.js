/** Native filesystem operations stay in the main process; the renderer only sends registered project identities. */
export function installProjectLibrary(desktop) {
  if (!desktop?.listProjects) return;
  const location = document.getElementById("desktop-project-location");
  const dialog = document.createElement("dialog"); dialog.className = "source-command-dialog service-dialog project-library-dialog";
  dialog.setAttribute("aria-label", "项目管理");
  const close = document.createElement("button"); close.textContent = "关闭"; close.addEventListener("click", () => dialog.close());
  const title = document.createElement("h2"); title.textContent = "项目管理";
  const note = document.createElement("p"); note.textContent = "列出已登记项目及旧默认目录中的项目。关闭最近项目菜单不会删除这里的记录。";
  const refresh = document.createElement("button"); refresh.textContent = "刷新列表";
  const list = document.createElement("div"), status = document.createElement("p"); status.role = "status";
  dialog.append(close, title, note, refresh, status, list); document.body.append(dialog);
  const attempt = async action => { try { await action(); } catch (error) { status.textContent = error.message; } };
  let current = null;
  void attempt(async () => {
    const state = await desktop.getState(); current = state.projectRoot;
    location.hidden = !current; location.textContent = current ?? ""; location.title = current ? `在 Finder 中显示：${current}` : "";
  });
  location.addEventListener("click", () => { if (current) void attempt(() => desktop.projectAction({ path: current, action: "reveal" })); });
  const load = async () => {
    status.textContent = "正在查找项目…";
    const rows = await desktop.listProjects(); list.replaceChildren(); status.textContent = `${rows.length} 个已登记项目`;
    if (!rows.length) { const empty = document.createElement("p"); empty.textContent = "还没有项目。新分析默认保存在原包旁的 .arkr 目录。"; list.append(empty); }
    for (const item of rows) {
      const row = document.createElement("article"); row.className = "project-library-row";
      const name = document.createElement("strong"); name.textContent = `${item.name}${item.path === current ? " · 当前项目" : ""}`;
      const path = document.createElement("code"); path.textContent = item.path;
      const details = document.createElement("p"); details.textContent = item.available ? "分析数据、索引与批注均保存在此目录" : `不可用：${item.reason}`;
      const actions = document.createElement("div"); actions.className = "dialog-actions";
      const action = (label, kind) => {
        const button = document.createElement("button"); button.textContent = label;
        button.addEventListener("click", () => { void attempt(async () => {
          button.disabled = true;
          try {
            const result = await desktop.projectAction({ path: item.path, action: kind });
            if (kind === "measure") details.textContent = `${result.complete ? "占用" : "已统计至少"} ${(result.bytes / 1024 ** 2).toFixed(1)} MiB`;
            else if (kind === "trash" || kind === "forget") await load();
          } finally { button.disabled = false; }
        }); }); actions.append(button);
      };
      if (item.available) { action("打开", "open"); action("Finder 中显示", "reveal"); action("计算占用", "measure"); action("移到废纸篓…", "trash"); }
      else action("移除失效记录", "forget");
      row.append(name, path, details, actions); list.append(row);
    }
  };
  const show = () => { if (!dialog.open) dialog.showModal(); void attempt(load); };
  refresh.addEventListener("click", () => { void attempt(load); });
  desktop.onSourceCommand(command => {
    if (command === "project-library") show();
    if (command === "project-reused") document.getElementById("connection-status").textContent = "已打开已有项目，复用分析结果";
  });
}
