import { basename, dirname } from "node:path";
import { app, Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";

export interface MenuActions {
  readonly window: () => BrowserWindow | null;
  readonly recentProjects: readonly string[];
  readonly newProject: () => void;
  readonly openProject: () => void;
  readonly openRecentProject: (path: string) => void;
  readonly chooseImport: () => void;
  readonly clearRecentProjects: () => void;
}

export function installApplicationMenu(actions: MenuActions): void {
  const recentSubmenu: MenuItemConstructorOptions[] = actions.recentProjects.length === 0
    ? [{ label: "没有最近项目", enabled: false }]
    : [
        ...actions.recentProjects.map((path) => ({
          label: `${basename(path)} — ${dirname(path)}`,
          click: () => actions.openRecentProject(path),
        })),
        { type: "separator" as const },
        { label: "清除菜单", click: actions.clearRecentProjects },
      ];
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "文件",
      submenu: [
        { label: "新建项目…", accelerator: "CmdOrCtrl+N", click: actions.newProject },
        { label: "打开项目…", accelerator: "CmdOrCtrl+O", click: actions.openProject },
        { label: "最近项目", submenu: recentSubmenu },
        { type: "separator" },
        { label: "导入并分析应用或 ABC…", accelerator: "CmdOrCtrl+I", click: actions.chooseImport },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { label: "编辑", submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" },
      { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
    { label: "显示", submenu: [{ role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" },
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      { type: "separator" }, { role: "togglefullscreen" }] },
    { label: "窗口", submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
