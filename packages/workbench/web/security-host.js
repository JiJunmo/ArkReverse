export function installSecurityWorkspace({ desktop, openSource }) {
  const button = document.getElementById("security-agent-button");
  let dialog = null, handle = null;
  button.addEventListener("click", async () => {
    if (dialog?.open) return;
    dialog = document.createElement("dialog");
    dialog.className = "security-workspace-dialog";
    dialog.setAttribute("aria-label", "安全分析工作区");
    const container = document.createElement("div");
    dialog.append(container);
    document.body.append(dialog);
    dialog.addEventListener("security-close", () => dialog.close());
    dialog.addEventListener("close", () => { handle?.dispose(); handle = null; dialog.remove(); dialog = null; });
    dialog.showModal();
    try {
      const module = await import("/plugins/security-agent/entry.js");
      if (!dialog?.open) return;
      handle = module.mount(container, {
        theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
        capabilities: ["project.read", "source.generate", "navigation.open", "models.invoke"],
        api: { request: (method, payload) => {
          if (!desktop?.securityRequest) return Promise.reject(new Error("安全分析需要 ArkReverse 桌面版。请在桌面版中打开项目后配置模型。"));
          return desktop.securityRequest(method, payload);
        }, subscribe: () => () => {}, getStatus: () => desktop.securityRequest("runtime.status") },
        openSource: async target => {
          const status = await desktop.securityRequest("runtime.status");
          if (status.attachment?.projectHandle !== target.projectId || status.attachment?.snapshotId !== target.snapshotId) {
            throw new Error("项目快照已变化，请新建分析以定位当前源码；原报告和证据仍可查看。");
          }
          dialog.close(); await openSource(target);
        },
      });
    } catch (error) {
      container.textContent = `安全分析工作区加载失败：${error.message}`;
      const close = document.createElement("button"); close.textContent = "关闭"; close.addEventListener("click", () => dialog.close()); container.append(close);
    }
  });
}
