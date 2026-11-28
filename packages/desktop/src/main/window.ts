import { BrowserWindow, nativeTheme, shell } from "electron";
import { DESKTOP_CHANNELS } from "../shared/protocol.js";

export function applyWindowTitleBarTheme(window: BrowserWindow, theme: "light" | "dark"): void {
  if (process.platform !== "win32" || typeof window.setTitleBarOverlay !== "function") return;
  window.setTitleBarOverlay({
    color: theme === "dark" ? "#181818" : "#eeeeee",
    symbolColor: theme === "dark" ? "#cccccc" : "#242424",
    height: 39,
  });
}

export function createMainWindow(preloadPath: string, allowedOrigin: () => string | null): BrowserWindow {
  const isWindows = process.platform === "win32";
  const isMac = process.platform === "darwin";
  const initialDark = nativeTheme.shouldUseDarkColors;
  const window = new BrowserWindow({
    title: "ArkReverse",
    width: 1440,
    height: 940,
    minWidth: 980,
    minHeight: 680,
    show: false,
    backgroundColor: initialDark ? "#181818" : "#f4f4f2",
    ...(isWindows
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: initialDark ? "#181818" : "#eeeeee",
            symbolColor: initialDark ? "#cccccc" : "#242424",
            height: 39,
          },
          autoHideMenuBar: true,
        }
      : isMac
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 14, y: 14 },
          }
        : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  if (!isMac) {
    // On Windows/Linux, intercept Alt+Left/Right before Chromium or the native menu bar steals focus.
    window.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.isAutoRepeat || !input.alt || input.control || input.meta || input.shift) return;
      if (input.key === "ArrowLeft" || input.key === "ArrowRight") {
        event.preventDefault();
        window.webContents.send(DESKTOP_CHANNELS.sourceCommand, input.key === "ArrowLeft" ? "back" : "forward");
      }
    });
  }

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
