const workspaces = [
  { id: "security", title: "安全分析 Agent", load: () => import("/plugins/security-agent/entry.js") },
  { id: "api-assets", title: "API 资产", load: () => import("/plugins/api-assets/entry.js") },
];

export function installSecurityWorkspace({ desktop, api, mutationApi, openSource }) {
  const button = document.getElementById("security-agent-button");
  const available = workspaces.filter(item => item.id !== "security" || desktop?.securityRequest);
  let selected = available.find(item => item.id === localStorage.getItem("arkreverse.analysis.workspace")) ?? available[0];
  let current = null;
  button.addEventListener("click", () => {
    if (current?.open) return;
    const dialog = document.createElement("dialog");
    current = dialog;
    dialog.className = "security-workspace-dialog";
    dialog.setAttribute("aria-label", "分析工作区");
    button.setAttribute("aria-expanded", "true");
    const header = document.createElement("header");
    header.className = "security-workspace-header";
    const tabs = document.createElement("div");
    tabs.className = "segmented";
    tabs.setAttribute("aria-label", "分析工具");
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "关闭";
    close.autofocus = true;
    close.addEventListener("click", () => dialog.close());
    header.append(tabs, close);
    const status = document.createElement("p");
    status.className = "security-workspace-status";
    status.setAttribute("role", "status");
    dialog.append(header, status);
    document.body.append(dialog);
    const mounted = new Map();
    let loadingHint;
    const isCurrent = item => current === dialog && dialog.open && selected === item;

    async function show(item) {
      selected = item;
      localStorage.setItem("arkreverse.analysis.workspace", item.id);
      for (const tab of tabs.children) tab.setAttribute("aria-pressed", String(tab.dataset.workspace === item.id));
      for (const [id, entry] of mounted) entry.container.hidden = id !== item.id;
      clearTimeout(loadingHint);
      if (mounted.has(item.id)) { status.hidden = true; return; }
      status.hidden = false;
      status.textContent = `正在加载${item.title}…`;
      loadingHint = setTimeout(() => {
        if (isCurrent(item)) status.textContent = "仍在加载。可以关闭此窗口，稍后再打开。";
      }, 5000);
      try {
        const module = await item.load();
        if (!isCurrent(item) || mounted.has(item.id)) return;
        const container = document.createElement("div");
        container.className = "security-workspace-content";
        dialog.append(container);
        let handle;
        try {
          handle = module.mount(container, {
            theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
            api: item.id === "security" ? {
              request: (method, payload) => desktop.securityRequest(method, payload),
              subscribe: () => () => {},
              getStatus: () => desktop.securityRequest("runtime.status"),
            } : { get: api, post: mutationApi },
            openSource: async target => {
              if (item.id === "security") {
                const { attachment } = await desktop.securityRequest("runtime.status");
                if (attachment?.projectHandle !== target.projectId || attachment?.snapshotId !== target.snapshotId)
                  throw new Error("项目快照已变化，请重新分析后定位当前源码。");
              }
              if (!isCurrent(item)) return;
              dialog.close();
              await openSource(target, item.id);
            },
          });
        } catch (error) {
          container.remove();
          throw error;
        }
        mounted.set(item.id, { container, handle });
        status.hidden = true;
      } catch (error) {
        if (isCurrent(item)) status.textContent = `${item.title}加载失败：${error.message}`;
      } finally {
        if (isCurrent(item)) clearTimeout(loadingHint);
      }
    }

    for (const item of available) {
      const tab = document.createElement("button");
      tab.type = "button";
      tab.textContent = item.title;
      tab.dataset.workspace = item.id;
      tab.addEventListener("click", () => { void show(item); });
      tabs.append(tab);
    }
    dialog.addEventListener("close", () => {
      clearTimeout(loadingHint);
      dialog.remove();
      if (current === dialog) {
        current = null;
        button.setAttribute("aria-expanded", "false");
      }
      for (const { handle } of mounted.values()) handle?.dispose();
    }, { once: true });
    dialog.showModal();
    void show(selected);
  });
}
