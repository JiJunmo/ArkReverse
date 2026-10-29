import { BrowserWindow, session, shell } from "electron";

export function createMainWindow(preloadPath: string, allowedOrigin: () => string | null): BrowserWindow {
  const window = new BrowserWindow({
    title: "ArkReverse",
    width: 1440,
    height: 940,
    minWidth: 980,
    minHeight: 680,
    show: false,
    backgroundColor: "#f4f4f2",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 14 },
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (!isAllowedUrl(url, allowedOrigin())) event.preventDefault();
  });
  const currentSession = window.webContents.session;
  currentSession.setPermissionCheckHandler(() => false);
  currentSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  return window;
}

export async function loadWorkbench(window: BrowserWindow, url: string): Promise<void> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1")
    throw new Error(`拒绝加载非本地工作台地址：${url}`);
  await window.loadURL(url);
  if (!window.isVisible()) window.show();
}

function isAllowedUrl(value: string, origin: string | null): boolean {
  if (origin === null) return false;
  try { return new URL(value).origin === origin; }
  catch { return false; }
}
