import { basename, dirname } from "node:path";
import {
  app,
  Menu,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from "electron";

export interface MenuActions {
  readonly window: () => BrowserWindow | null;
  readonly recentProjects: readonly string[];
  readonly newProject: () => void;
  readonly openProject: () => void;
  readonly openRecentProject: (path: string) => void;
  readonly chooseImport: () => void;
  readonly clearRecentProjects: () => void;
  readonly closeProject: () => void;
  readonly revealProject: () => void;
}

export function installApplicationMenu(actions: MenuActions): void {
  const command = (id: string) => () =>
    actions.window()?.webContents.send("desktop:source-command", id);
  const recentSubmenu: MenuItemConstructorOptions[] =
    actions.recentProjects.length === 0
      ? [{ label: "没有最近项目", enabled: false }]
      : [
          ...actions.recentProjects.map((path) => ({
            label: `${basename(path)} — ${dirname(path)}`,
            click: () => actions.openRecentProject(path),
          })),
          { type: "separator" as const },
          { label: "清除菜单", click: actions.clearRecentProjects },
        ];
  const isMac = process.platform === "darwin";
  const revealLabel = isMac
    ? "在 Finder 中显示当前项目"
    : process.platform === "win32"
      ? "在资源管理器中显示当前项目"
      : "在文件管理器中显示当前项目";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [{
          label: app.name,
          submenu: [
            { role: "about" as const },
            { label: "AI / MCP 设置…", accelerator: "CmdOrCtrl+,", click: command("mcp-settings") },
            { type: "separator" as const },
            { role: "services" as const },
            { type: "separator" as const },
            { role: "hide" as const },
            { role: "hideOthers" as const },
            { role: "unhide" as const },
            { type: "separator" as const },
            { role: "quit" as const },
          ],
        }]
      : []),
    {
      label: "文件",
      submenu: [
        {
          label: "新建项目…",
          accelerator: "CmdOrCtrl+Shift+N",
          click: actions.newProject,
        },
        {
          label: "打开项目…",
          accelerator: "CmdOrCtrl+Shift+O",
          click: actions.openProject,
        },
        { label: "最近项目", submenu: recentSubmenu },
        { label: "项目管理…", click: command("project-library") },
        { label: "导出项目…", click: command("export-project") },
        { label: "清理项目产物…", click: command("cleanup") },
        ...(!isMac
          ? [{ label: "AI / MCP 设置…", accelerator: "CmdOrCtrl+,", click: command("mcp-settings") }]
          : []),
        { label: revealLabel, click: actions.revealProject },
        { label: "关闭项目", click: actions.closeProject },
        { type: "separator" },
        {
          label: "导入并分析应用或 ABC…",
          accelerator: "CmdOrCtrl+O",
          click: actions.chooseImport,
        },
        { type: "separator" },
        {
          label: "关闭源码标签",
          accelerator: "CmdOrCtrl+W",
          click: command("close-tab"),
        },
        {
          label: "重新打开源码标签",
          accelerator: "CmdOrCtrl+Shift+T",
          click: command("reopen-tab"),
        },
        { role: isMac ? "close" : "quit", accelerator: "CmdOrCtrl+Shift+W" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "源码",
      submenu: [
        // Single-key bindings are dispatched by the renderer only while code
        // is focused, so native menu accelerators cannot consume form input.
        { label: "跳转定义（D）", click: command("definition") },
        {
          label: "查找引用（X）",
          click: command("references"),
        },
        { label: "重命名（N）", click: command("rename") },
        { label: "分析批注（;）", click: command("comment") },
        { label: "切换源码 / 字节码（Tab）", click: command("toggle-code") },
        { label: "撤销该实体批注", click: command("undo-annotation") },
        { type: "separator" },
        { label: "返回（Esc）", click: command("back") },
        {
          label: "前进（Alt+→）",
          click: command("forward"),
        },
        {
          label: "文件内查找",
          accelerator: "CmdOrCtrl+F",
          click: command("find"),
        },
        {
          label: "搜索文件",
          accelerator: "CmdOrCtrl+N",
          click: command("files"),
        },
        {
          label: "文件符号",
          click: command("symbols"),
        },
        { label: "全局文本搜索", accelerator: "CmdOrCtrl+Shift+F", click: command("search") },
        { label: "跳到行", accelerator: "Ctrl+G", click: command("line") },
      ],
    },
    {
      label: "显示",
      submenu: [
        { label: "切换深浅色", click: command("toggle-theme") },
        { type: "separator" },
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: isMac
        ? [
            { role: "minimize" },
            { role: "zoom" },
            { type: "separator" },
            { role: "front" },
          ]
        : [
            { role: "minimize" },
            { role: "close" },
          ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
