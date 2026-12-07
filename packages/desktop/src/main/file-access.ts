import { basename, extname, join } from "node:path";
import { dialog, type BrowserWindow } from "electron";

const APPLICATION_FILTERS = [
  { name: "HarmonyOS 应用与字节码", extensions: ["hap", "app", "hsp", "abc", "zip"] },
  { name: "所有文件", extensions: ["*"] },
];

export async function chooseProject(window: BrowserWindow): Promise<string | null> {
  const result = await dialog.showOpenDialog(window, {
    title: "打开 ArkReverse 项目",
    buttonLabel: "打开项目",
    properties: ["openDirectory"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

export async function chooseNewProject(window: BrowserWindow, defaultRoot: string, defaultName = "Untitled"): Promise<{
  readonly path: string;
  readonly name: string;
} | null> {
  const result = await dialog.showSaveDialog(window, {
    title: "新建 ArkReverse 项目",
    buttonLabel: "创建项目",
    defaultPath: join(defaultRoot, `${defaultName}.arkr`),
    nameFieldLabel: "项目名称：",
    showsTagField: false,
  });
  if (result.canceled || result.filePath === "") return null;
  const path = extname(result.filePath).toLocaleLowerCase() === ".arkr" ? result.filePath : `${result.filePath}.arkr`;
  return { path, name: basename(path, ".arkr") };
}

export async function chooseImportFile(window: BrowserWindow): Promise<string | null> {
  const result = await dialog.showOpenDialog(window, {
    title: "选择要分析的应用或 ABC",
    buttonLabel: "导入并开始",
    filters: APPLICATION_FILTERS,
    properties: ["openFile"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}

export async function chooseImportFiles(window: BrowserWindow): Promise<readonly string[]> {
  const result = await dialog.showOpenDialog(window, {
    title: "选择要添加到当前项目的 HAP / HSP / APP 或 ABC",
    buttonLabel: "添加到项目",
    filters: APPLICATION_FILTERS,
    properties: ["openFile", "multiSelections"],
  });
  return result.canceled ? [] : result.filePaths;
}

export async function chooseExportDirectory(window: BrowserWindow): Promise<string | null> {
  const result = await dialog.showOpenDialog(window, {
    title: "选择导出位置",
    buttonLabel: "选择目录",
    properties: ["openDirectory", "createDirectory", "promptToCreate"],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
}
