export function installMcpPanel(desktop) {
  if (!desktop?.mcpSetup) return;
  const dialog = document.createElement("dialog"); dialog.className = "source-command-dialog service-dialog";
  dialog.innerHTML = `<form method="dialog"><button aria-label="关闭 MCP 设置">关闭</button></form>
    <h2>AI / MCP 设置</h2><p>本地 stdio 或常驻 HTTP 服务，共用逆向能力。共享服务不区分用户归属。</p>
    <label>项目目录限制（选填）<input data-root aria-label="MCP 项目目录限制" placeholder="留空时，本地按项目绝对路径打开"></label>
    <label>服务访问级别<select data-access aria-label="MCP 访问级别"><option value="read-only">只读调查</option>
    <option value="analysis-write">分析与批注</option><option value="manage">分析、导出与项目管理</option></select></label>
    <pre data-config tabindex="0" aria-label="MCP 客户端配置"></pre>
    <div class="dialog-actions"><button data-copy>复制客户端配置</button><button data-server>复制 HTTP 启动命令</button>
    <button data-check>运行自检</button></div><p data-note></p><pre data-status role="status"></pre>`;
  document.body.append(dialog);
  const root = dialog.querySelector("[data-root]"), access = dialog.querySelector("[data-access]");
  const config = dialog.querySelector("[data-config]"), status = dialog.querySelector("[data-status]");
  const copy = dialog.querySelector("[data-copy]");
  let setup;
  const update = async (initial = false) => {
    setup = await desktop.mcpSetup(initial ? undefined : { root: root.value, permission: access.value });
    root.value = setup.root; access.value = setup.permission;
    copy.disabled = setup.permission === "manage" && !setup.root;
    config.textContent = JSON.stringify(setup.config, null, 2); dialog.querySelector("[data-note]").textContent = setup.note;
  };
  const attempt = action => void Promise.resolve().then(action).catch(error => { status.textContent = error.message; });
  const show = () => attempt(async () => { await update(true); status.textContent = ""; if (!dialog.open) dialog.showModal(); });
  desktop.onSourceCommand?.(command => { if (command === "mcp-settings") show(); });
  root.addEventListener("change", () => attempt(() => update())); access.addEventListener("change", () => attempt(() => update()));
  copy.addEventListener("click", () => attempt(async () => {
    await update();
    if (copy.disabled) return;
    await navigator.clipboard.writeText(JSON.stringify(setup.config, null, 2)); status.textContent = "客户端配置已复制。";
  }));
  dialog.querySelector("[data-server]").addEventListener("click", () => attempt(async () => {
    await update(); const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    const env = Object.entries(setup.env).map(([key, value]) => `${key}=${quote(value)}`);
    await navigator.clipboard.writeText([...env, ...setup.sharedCommand.map(quote)].join(" "));
    status.textContent = "HTTP 启动命令已复制。默认监听本机；远程共享时修改 --listen 地址。";
  }));
  dialog.querySelector("[data-check]").addEventListener("click", () => attempt(async () => {
    status.textContent = "正在检查包内运行时、原生程序、版本配置与 MCP 依赖…";
    status.textContent = JSON.stringify(await desktop.mcpSelfCheck(), null, 2);
  }));
}
