export const SOURCE_COMMANDS = [
  { id: "definition", label: "跳转定义", key: "F12" },
  { id: "references", label: "查找引用", key: "Shift+F12" },
  { id: "rename", label: "重命名", key: "F2" },
  { id: "comment", label: "添加分析批注" },
  { id: "undo-annotation", label: "撤销该实体批注" },
  { id: "back", label: "返回", key: "Ctrl+-" },
  { id: "forward", label: "前进", key: "Ctrl+Shift+-" },
  { id: "find", label: "文件内查找", key: "Cmd+F" },
  { id: "files", label: "快速打开文件", key: "Cmd+P" },
  { id: "symbols", label: "文件符号", key: "Cmd+Shift+O" },
  { id: "line", label: "跳到行", key: "Ctrl+G" },
  { id: "close-tab", label: "关闭源码标签", key: "Cmd+W" },
  { id: "reopen-tab", label: "重开源码标签", key: "Cmd+Shift+T" },
];
export function sourceCommand(event) {
  const mod = event.metaKey || event.ctrlKey,
    k = event.key.toLowerCase();
  if (k === "f12") return event.shiftKey ? "references" : "definition";
  if (k === "f2") return "rename";
  if (event.ctrlKey && k === "-") return event.shiftKey ? "forward" : "back";
  if (event.ctrlKey && k === "g") return "line";
  if (mod && k === "f") return "find";
  if (mod && k === "p") return "files";
  if (mod && event.shiftKey && k === "o") return "symbols";
  if (mod && event.shiftKey && k === "t") return "reopen-tab";
  if (mod && k === "w") return "close-tab";
  return null;
}
