import { app, session } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.ARKREVERSE_SECURITY_SMOKE_ROOT;
if (!root) throw new Error("This launcher is only for the isolated security UI smoke test");
app.setPath("userData", join(root, "user-data"));
app.commandLine.appendSwitch("remote-debugging-port", process.env.ARKREVERSE_SECURITY_SMOKE_PORT);
app.whenReady().then(() => session.defaultSession.on("will-download", (_event, item) => item.setSavePath(join(root, "downloads", item.getFilename()))));
process.argv = [process.execPath, fileURLToPath(new URL("../dist/src/main/main.js", import.meta.url)), "--project", join(root, "smoke.arkr")];
await import("../dist/src/main/main.js");
