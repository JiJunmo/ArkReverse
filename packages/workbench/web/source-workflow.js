import { NavigationHistory } from "./navigation-history.js";
import { SOURCE_COMMANDS, sourceCommand, shortcutLabel } from "./commands.js";

export function createSourceWorkflow({
  state,
  editor,
  api,
  mutate,
  open,
  details,
  refresh,
  empty,
  search,
}) {
  const history = new NavigationHistory(),
    tabs = new Map(),
    closed = [],
    key = (p) => JSON.stringify([p.project, p.unit, p.file, p.fn, p.view]);
  const dialog = document.getElementById("source-command-dialog"),
    title = document.getElementById("source-command-title"),
    input = document.getElementById("source-command-input"),
    results = document.getElementById("source-command-results"),
    status = document.getElementById("source-command-status");
  let replay = null,
    activeKey = null,
    project = null,
    searchTask = null,
    searchTimer = null,
    codeReturn = null,
    draft = null;
  const discardDraft = () =>
    draft === null ||
    input.value === draft ||
    confirm("有尚未保存的重命名或批注输入，确定放弃吗？");
  dialog.addEventListener("cancel", (event) => {
    if (!discardDraft()) event.preventDefault();
  });
  dialog.querySelector("form").addEventListener("submit", (event) => {
    if (!discardDraft()) event.preventDefault();
  });
  window.addEventListener("beforeunload", (event) => {
    if (dialog.open && draft !== null && input.value !== draft) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
  const message = (text, isError = false) => {
    status.textContent = text;
    status.classList?.toggle?.("error", Boolean(isError));
  };
  const resetSearch = () => {
    clearTimeout(searchTimer);
    searchTimer = null;
    searchTask = null;
  };
  const position = () => ({
    project: state.project?.id,
    unit: state.unit?.id,
    file: state.selectedFile?.id,
    fn: state.selectedFunction?.id ?? null,
    view: state.view,
    sourceId: state.viewResult?.sourceId,
    label:
      state.selectedFunction?.qualifiedName ??
      state.selectedFile?.path ??
      "源码",
    ...editor.selection(),
  });
  function save() {
    if (!activeKey) return;
    const value = position();
    tabs.set(activeKey, value);
    if (!replay) history.save(value);
  }
  function renderTabs() {
    const root = document.getElementById("source-tabs");
    root.replaceChildren();
    for (const [id, tab] of tabs) {
      const group = document.createElement("div");
      group.className = "source-tab";
      const button = btn(
        tab.label.split("/").at(-1) + (tab.view === "runtime" ? " · 底层" : ""),
        () => restore(tab),
      );
      button.role = "tab";
      button.setAttribute("aria-selected", String(id === activeKey));
      button.title = tab.label;
      group.append(
        button,
        btn("×", () => closeTab(id)),
      );
      group.addEventListener("auxclick", (event) => {
        if (event.button === 1) { event.preventDefault(); closeTab(id); }
      });
      root.append(group);
    }
    document.getElementById("source-back").disabled = history.index <= 0;
    document.getElementById("source-forward").disabled =
      history.index >= history.entries.length - 1;
  }
  async function restore(target) {
    save();
    replay = target;
    try {
      await open(target);
      restoreSelection(target);
    } catch (error) {
      message(error.message, true);
    } finally {
      replay = null;
      renderTabs();
    }
  }
  function restoreSelection(target) {
    if (target.sourceId && target.sourceId !== state.viewResult?.sourceId) {
      editor.restore({ ...target, start: 0, end: 0 });
      message("源码已变化，旧选择范围已清除");
    } else editor.restore(target);
  }
  async function travel(delta) {
    if (
      delta < 0 &&
      document.getElementById("code-panel").hidden &&
      history.index >= 0
    )
      return restore(history.entries[history.index]);
    save();
    const target = history.move(delta);
    if (target) {
      replay = target;
      try {
        await open(target);
        restoreSelection(target);
      } finally {
        replay = null;
        renderTabs();
      }
    }
  }
  function closeTab(id = activeKey) {
    save();
    const value = tabs.get(id);
    if (!value) return;
    closed.push(value);
    if (closed.length > 20) closed.shift();
    tabs.delete(id);
    if (id === activeKey) {
      activeKey = null;
      const last = [...tabs.values()].at(-1);
      if (last) void restore(last);
      else empty();
    }
    renderTabs();
  }
  function popup(label, value = "", options = [], submit) {
    if (dialog.open) {
      if (!discardDraft()) return;
      dialog.close();
    }
    draft = null;
    title.textContent = label;
    input.value = value;
    results.replaceChildren();
    input.hidden = false;
    input.oninput = () => draw();
    input.onkeydown = (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        if (submit) void submit(input.value);
        else results.querySelector("button")?.click();
      }
    };
    const draw = () => {
      results.replaceChildren();
      const needle = input.value.toLocaleLowerCase();
      for (const option of options
        .filter((option) => option.label.toLocaleLowerCase().includes(needle))
        .slice(0, 150))
        results.append(
          btn(option.label, async () => {
            dialog.close();
            await option.run();
          }),
        );
    };
    draw();
    dialog.showModal();
    input.focus();
    input.select();
  }
  async function targetAtCaret(explicitOffset) {
    const view = state.viewResult?.navigation;
    if (!view) throw new Error("当前视图尚无语义位置，先打开源码文件");
    const selection = editor.selection();
    const localOffset = explicitOffset ?? selection.anchor ?? selection.start;
    const offset = view.offset + localOffset;
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("请将光标放到源码标识符上");
    return api(
      `/api/navigation/resolve?${new URLSearchParams({
        file: view.sourceUnitKey,
        sourceId: view.sourceId,
        offset: String(offset),
        mode: view.mode,
      })}`,
    );
  }
  async function chooseTarget(action, exact = false, explicitOffset) {
    const resolved = await targetAtCaret(explicitOffset),
      target = resolved.target;
    if (target.resolution === "unresolved") throw new Error(target.reason);
    if (target.resolution === "exact") return action(target.entityKey);
    if (exact)
      throw new Error(
        "该位置只有动态调用候选，重命名需要确定实体。请到定义处操作。",
      );
    if (target.entityKeys.length === 1) return action(target.entityKeys[0]);
    popup(
      `选择候选：${target.reason}`,
      "",
      target.entityKeys.map((entityKey) => {
        const item = resolved.candidates?.find(
          (item) => item.entityKey === entityKey,
        );
        return {
          label: item ? `${item.displayName} · ${item.logicalPath}` : entityKey,
          run: () => action(entityKey),
        };
      }),
    );
  }
  async function navigateEntity(entityKey, pc) {
    try {
      const mode = pc === undefined ? "readable-js" : "low-level-js";
      const response = await api(
        `/api/navigation/locate?${new URLSearchParams({ entity: entityKey, mode, ...(pc === undefined ? {} : { pc: String(pc) }) })}`,
      );
      const go = async (target) => {
        if (!target.range) {
          await details(entityKey);
          message(target.reason);
          return;
        }
        save();
        const index = history.index;
        await open({
          file: target.sourceUnitKey,
          fn: null,
          view: mode === "readable-js" ? "source" : "runtime",
        });
        if (target.sourceId !== state.viewResult?.sourceId) {
          message("打开期间源码版本发生变化，请重新跳转");
          return;
        }
        editor.reveal(target.range.start, target.range.end);
        recordDestination(index);
        message(
          pc === undefined
            ? "已定位实体定义"
            : target.precision === "instruction"
              ? "已定位原始指令对应的源码片段"
              : target.precision === "region"
                ? "已定位对应代码区域"
                : "该指令尚无精确映射，已定位到函数定义",
        );
      };
      if (response.targets.length === 1) await go(response.targets[0]);
      else
        popup(
          "选择源码位置",
          "",
          response.targets.map((target) => ({
            label: target.logicalPath,
            run: () => go(target),
          })),
        );
    } catch (error) {
      message(error.message, true);
    }
  }
  function recordDestination(previousIndex) {
    const value = position();
    if (history.index === previousIndex) history.push(value, true);
    else history.save(value);
    tabs.set(activeKey, value);
    renderTabs();
  }
  async function annotate(kind, explicitOffset) {
    await chooseTarget(async (entityKey) => {
      const detail = await api(
        `/api/annotations?entity=${encodeURIComponent(entityKey)}`,
      );
      const current =
        detail.current.find((item) => item.kind === kind)?.value ??
        (kind === "rename" ? detail.entity?.displayName : "") ??
        "";
      popup(
        kind === "rename" ? "重命名实体（只修改显示名称）" : "分析批注",
        current,
        [],
        async (value) => {
          try {
            await mutate("/api/annotations", { entityKey, kind, value });
            draft = null;
            dialog.close();
            save();
            await refresh();
            message("已保存，源码身份已更新");
          } catch (error) {
            message(error.message, true);
            results.replaceChildren(note(error.message));
          }
        },
      );
      draft = current;
    }, true, explicitOffset);
  }
  async function run(command, explicitOffset) {
    try {
      if (dialog.open && draft !== null) {
        if (!discardDraft()) return;
        draft = null;
        dialog.close();
      }
      if (command === "definition") return await chooseTarget(navigateEntity, false, explicitOffset);
      if (command === "references") return await chooseTarget(details, false, explicitOffset);
      if (command === "rename" || command === "comment")
        return await annotate(command, explicitOffset);
      if (command === "undo-annotation")
        return await chooseTarget(async (entityKey) => {
          await mutate("/api/annotations/undo", { entityKey });
          await refresh();
          message("已撤销");
        }, true, explicitOffset);
      if (command === "back") return await travel(-1);
      if (command === "forward") return await travel(1);
      if (command === "search") return search();
      if (command === "toggle-code") {
        if (!state.selectedFile || !state.unit?.availableViews.includes("bytecode")) return;
        if (state.view === "bytecode") {
          if (codeReturn?.entityKey === state.selectedFunction?.id && codeReturn.position.project === state.project?.id)
            return await restore(codeReturn.position);
          return await open({ file: state.selectedFile.id, fn: state.selectedFunction?.id ?? null, view: "source" });
        }
        const navigation = state.viewResult?.navigation;
        const caret = (navigation?.offset ?? 0) + editor.selection().start;
        const fn = [...navigation?.functions ?? []].filter(fn => fn.bodyRange && fn.bodyRange.start <= caret && caret < fn.bodyRange.end)
          .sort((a, b) => (a.bodyRange.end - a.bodyRange.start) - (b.bodyRange.end - b.bodyRange.start))[0];
        const entityKey = fn?.entityKey ?? state.selectedFunction?.id;
        if (!entityKey) { message("请将光标放到函数体内，或先选择一个函数"); return; }
        codeReturn = { entityKey, position: position() };
        return await open({ file: state.selectedFile.id, fn: entityKey, view: "bytecode" });
      }
      if (command === "close-tab") return closeTab();
      if (command === "reopen-tab") {
        const tab = closed.pop();
        if (tab) await restore(tab);
        return;
      }
      if (command === "files")
        return popup(
          "搜索文件",
          "",
          (state.tree?.files ?? []).map((file) => ({
            label: file.path,
            run: () => open({ file: file.id, fn: null, view: "source" }),
          })),
        );
      if (command === "symbols")
        return popup(
          "当前文件符号",
          "",
          (state.viewResult?.navigation?.functions ?? []).map((fn) => ({
            label: `${fn.displayName} · ${fn.state}`,
            run: () => navigateEntity(fn.entityKey),
          })),
        );
      if (command === "line")
        return popup("跳到行", "", [], (value) => {
          if (!/^[1-9]\d*$/.test(value)) {
            results.replaceChildren(note("请输入正整数行号"));
            return;
          }
          dialog.close();
          editor.goLine(Number(value));
        });
      if (command === "find")
        return popup("文件内查找（按回车查找下一处）", "", [], (value) => {
          message(
            editor.find(value)
              ? "已定位；继续回车查找下一处"
              : "未找到匹配文字",
          );
        });
    } catch (error) {
      message(error.message, true);
    }
  }
  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    const command = sourceCommand(event, { sourceFocused: event.target === editor.input && !document.getElementById("code-panel").hidden });
    if (command) {
      event.preventDefault();
      void run(command);
    }
  });
  window.arkreverseDesktop?.onSourceCommand?.((command) => {
    if (document.querySelector("dialog[open]")) return;
    if (SOURCE_COMMANDS.some(item => item.id === command)) void run(command);
  });
  document.addEventListener("mouseup", (event) => {
    if (![3, 4].includes(event.button) || document.querySelector("dialog[open]")) return;
    event.preventDefault();
    void run(event.button === 3 ? "back" : "forward");
  });
  for (const [id, command] of [["source-back", "back"], ["source-forward", "forward"], ["source-quick-open", "files"]]) {
    const item = SOURCE_COMMANDS.find(item => item.id === command);
    document.getElementById(id).title = `${item.label} ${shortcutLabel(item.key)}`;
  }
  document.getElementById("source-quick-open").textContent = `搜索文件 ${shortcutLabel("Mod+N")}`;
  for (const [id, command] of [
    ["source-back", "back"],
    ["source-forward", "forward"],
    ["source-quick-open", "files"],
    ["source-symbols", "symbols"],
  ])
    document.getElementById(id).addEventListener("click", () => {
      void run(command);
    });

  async function startSearch(scope, query) {
    if (searchTask && ["running", "cancelling"].includes(searchTask.state)) {
      message("请先取消或等待当前源码搜索");
      return;
    }
    try {
      clearTimeout(searchTimer);
      searchTask = await mutate("/api/source-search/start", { query, scope });
      await pollSearch();
    } catch (error) {
      message(error.message, true);
    }
  }
  async function pollSearch() {
    if (!searchTask) return;
    try {
      searchTask = await api(`/api/source-search/${searchTask.id}`);
      renderSearch();
      if (["running", "cancelling"].includes(searchTask.state))
        searchTimer = setTimeout(() => {
          void pollSearch();
        }, 400);
    } catch (error) {
      message(error.message, true);
    }
  }
  function renderSearch() {
    if (project !== null && project !== state.project?.id) resetSearch();
    if (state.navMode !== "search") return;
    const root = document.getElementById("function-list"),
      task = searchTask;
    root.replaceChildren();
    if (!task) {
      root.append(
        note(
          "输入文字后点击“开始搜索”；全应用源码搜索会按需生成文件，可随时取消。",
        ),
      );
      return;
    }
    const progress = task.progress,
      result = task.result;
    root.append(
      note(
        `${task.scope === "full" ? "全应用源码" : "已生成源码"} · ${task.state}`,
      ),
    );
    if (progress)
      root.append(
        note(
          `${progress.completedSourceUnits}/${progress.totalSourceUnits} 单元 · ${progress.matches} 处 · ${progress.stage}`,
        ),
      );
    if (task.state === "running")
      root.append(
        btn("取消搜索", async () => {
          searchTask = await mutate(`/api/source-search/${task.id}/cancel`, {});
          renderSearch();
        }),
      );
    if (task.error) root.append(note(task.error));
    if (!result) return;
    root.append(
      note(
        `覆盖 ${result.coverage.searchedSourceUnits}/${result.coverage.totalSourceUnits} 单元 · ${result.totalMatches} 处${result.matchesTruncated ? " · 显示已截断" : ""}`,
      ),
    );
    for (const match of result.matches)
      root.append(
        btn(
          `${match.logicalPath}:${match.line} · ${match.preview.slice(0, 160)}`,
          async () => {
            save();
            const index = history.index;
            await open({ file: match.sourceUnitKey, fn: null, view: "source" });
            if (state.viewResult?.sourceId !== match.sourceId) {
              message("搜索结果来自旧版源码，请重新搜索");
              return;
            }
            editor.reveal(match.offset, match.offset + match.length);
            recordDestination(index);
          },
        ),
      );
    for (const failure of result.failures)
      root.append(note(`${failure.logicalPath}: ${failure.message}`));
  }
  return {
    restoreActive() {
      const target = activeKey === null ? undefined : tabs.get(activeKey);
      if (target === undefined) return false;
      void restore(target);
      return true;
    },
    beforeSelect: save,
    run,
    navigateEntity,
    startSearch,
    renderSearch,
    render() {
      const current = position();
      if (!current.file) return;
      if (project !== current.project) {
        project = current.project;
        resetSearch();
        tabs.clear();
        history.entries = [];
        history.index = -1;
        activeKey = null;
      }
      const id = key(current),
        previous = tabs.get(id),
        changed = activeKey !== id;
      tabs.set(id, current);
      activeKey = id;
      if (replay) restoreSelection(replay);
      else if (previous && changed) restoreSelection(previous);
      if (!replay) history.push({ ...current, ...editor.selection() });
      renderTabs();
    },
    pointer({ offset, command, context }) {
      if (command) {
        void run("definition", offset);
        return;
      }
      if (context)
        popup(
          "源码操作",
          "",
          SOURCE_COMMANDS.map((item) => ({
            label: `${item.label}${item.key ? ` · ${shortcutLabel(item.key)}` : ""}`,
            run: () => run(item.id, offset),
          })),
        );
    },
  };
}
function btn(text, action) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.addEventListener("click", () => {
    void Promise.resolve()
      .then(action)
      .catch((error) => {
        document.getElementById("source-command-status").textContent =
          error.message;
      });
  });
  return button;
}
function note(text) {
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = text;
  return p;
}
