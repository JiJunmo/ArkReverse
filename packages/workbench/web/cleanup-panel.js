export function installCleanupPanel({ api, mutationApi, refreshed }) {
  const button = document.getElementById("cleanup-button"); if (!button) return;
  const dialog = document.createElement("dialog"); dialog.className = "source-command-dialog service-dialog";
  dialog.innerHTML = `<form method="dialog"><button aria-label="关闭清理窗口">关闭</button></form><h2>项目产物清理</h2>
    <p>先预览，再执行。保留原始输入、批注，以及仍被当前结果或索引引用的对象。整个项目的删除请使用项目旁的废纸篓按钮。</p>
    <label>清理范围<select data-scope><option value="unreferenced">回收无引用对象</option><option value="analysis">移除一次历史分析结果</option></select></label>
    <label data-history-label hidden>历史记录<select data-history></select></label>
    <div class="dialog-actions"><button data-preview>生成清理预览</button><button data-execute disabled>执行该计划</button></div>
    <pre data-status role="status"></pre>`;
  document.body.append(dialog);
  const scope = dialog.querySelector("[data-scope]"), history = dialog.querySelector("[data-history]");
  const status = dialog.querySelector("[data-status]"), execute = dialog.querySelector("[data-execute]"); let plan = null;
  const invalidate = () => { plan = null; execute.disabled = true; dialog.querySelector("[data-history-label]").hidden = scope.value !== "analysis"; };
  const attempt = action => void Promise.resolve().then(action).catch(error => { status.textContent = error.message; execute.disabled = true; });
  const show = () => attempt(async () => {
    invalidate(); const result = await api("/api/cleanup/history"); history.replaceChildren();
    for (const run of result.items) {
      const option = document.createElement("option"); option.value = run.runId;
      option.textContent = `${new Date(run.createdAt).toLocaleString()} · ${run.status} · ${run.runId.slice(0, 8)}`; history.append(option);
    }
    status.textContent = "当前正在使用的源码结果受到保护。"; if (!dialog.open) dialog.showModal();
  });
  button.addEventListener("click", show);
  window.arkreverseDesktop?.onSourceCommand?.(command => { if (command === "cleanup") show(); });
  scope.addEventListener("change", invalidate); history.addEventListener("change", invalidate);
  dialog.querySelector("[data-preview]").addEventListener("click", () => attempt(async () => {
    invalidate(); status.textContent = "正在检查引用和文件身份…";
    plan = await mutationApi("/api/cleanup/preview", { scope: scope.value,
      ...(scope.value === "analysis" ? { analysisId: history.value } : {}) });
    status.textContent = `可清理 ${plan.files.length} 个文件，${(plan.reclaimableBytes / 1024 ** 2).toFixed(2)} MiB；保留 ${plan.retainedObjects} 个对象。\n\n` +
      plan.files.slice(0, 100).map(file => `${file.path} (${file.size} 字节)`).join("\n") + (plan.files.length > 100 ? "\n其余文件见完整计划。" : "");
    execute.disabled = plan.files.length === 0;
  }));
  execute.addEventListener("click", () => attempt(async () => {
    if (!plan) return; execute.disabled = true;
    const result = await mutationApi("/api/cleanup/execute", { planId: plan.planId, digest: plan.digest }); plan = null;
    status.textContent = `已清理 ${result.removedFiles} 个文件，${(result.reclaimedBytes / 1024 ** 2).toFixed(2)} MiB。`;
    await refreshed();
  }));
}
