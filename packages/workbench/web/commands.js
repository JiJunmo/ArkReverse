export const SOURCE_COMMANDS = [
  { id: "definition", label: "跳转定义", key: "D" },
  { id: "references", label: "查找引用", key: "X" },
  { id: "rename", label: "重命名", key: "N" },
  { id: "comment", label: "添加分析批注", key: ";" },
  { id: "undo-annotation", label: "撤销该实体批注" },
  { id: "back", label: "返回", key: "Esc" },
  { id: "forward", label: "前进", key: "Alt+Right" },
  { id: "toggle-code", label: "切换源码 / 字节码", key: "Tab" },
  { id: "find", label: "文件内查找", key: "Mod+F" },
  { id: "search", label: "全局文本搜索", key: "Mod+Shift+F" },
  { id: "files", label: "搜索文件", key: "Mod+N" },
  { id: "symbols", label: "文件符号" },
  { id: "line", label: "跳到行", key: "Ctrl+G" },
  { id: "close-tab", label: "关闭源码标签", key: "Mod+W" },
  { id: "reopen-tab", label: "重开源码标签", key: "Mod+Shift+T" },
];
export function shortcutLabel(key, platform = globalThis.navigator?.platform ?? "") {
  return (key ?? "").replace("Mod", /Mac|iPhone|iPad/.test(platform) ? "Cmd" : "Ctrl")
    .replace("Right", "→");
}

const CODE_SINGLE_COMMANDS = {
  KeyD: "definition",
  KeyX: "references",
  KeyN: "rename",
  Semicolon: "comment",
  Tab: "toggle-code",
};
const KEY_SINGLE_COMMANDS = {
  d: "definition",
  x: "references",
  n: "rename",
  ";": "comment",
  "；": "comment",
  tab: "toggle-code",
};

// Unmodified keys belong only to the read-only code editor. In particular,
// typing D/X/N or composing Chinese in a form must never run source actions.
export function sourceCommand(event, { sourceFocused = false } = {}) {
  if (event.defaultPrevented || event.repeat) return null;
  const mod = event.metaKey || event.ctrlKey;
  const k = (event.key ?? "").toLowerCase();
  const code = event.code ?? "";
  const ime = event.isComposing || event.keyCode === 229 || k === "process";
  const editing = event.target?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
  if (editing && !sourceFocused) return null;
  // On Windows, active Chinese IME often delivers key="Process" / keyCode=229 even on a
  // read-only textarea; allow physical event.code dispatch only while the read-only editor is focused.
  if (ime) {
    if (!sourceFocused || !code || !(k === "process" || event.keyCode === 229)) return null;
  }
  if (event.altKey) {
    if (!mod && !event.shiftKey && (k === "arrowright" || code === "ArrowRight")) return "forward";
    if (!mod && !event.shiftKey && (k === "arrowleft" || code === "ArrowLeft")) return "back";
    return null;
  }
  if (mod) {
    if (event.shiftKey) {
      if (k === "f" || code === "KeyF") return "search";
      if (k === "t" || code === "KeyT") return "reopen-tab";
    } else {
      if (k === "n" || code === "KeyN") return "files";
      if (k === "f" || code === "KeyF") return "find";
      if (k === "w" || code === "KeyW") return "close-tab";
      if (event.ctrlKey && (k === "g" || code === "KeyG")) return "line";
    }
    return null;
  }
  if (event.shiftKey) return null;
  if (k === "escape" || code === "Escape") return "back";
  if (sourceFocused) return KEY_SINGLE_COMMANDS[k] ?? CODE_SINGLE_COMMANDS[code] ?? null;
  return null;
}
