import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Exercise a temporary copy of the shipped app. A bootstrap isolates userData before loading
// its unchanged production main, preload, utility process and web files. The original app is untouched.
const workspace = fileURLToPath(new URL("../", import.meta.url));
const childMarker = process.argv.indexOf("--electron-child");
const failed = error => { console.error(error); process.exitCode = 1; };
if (childMarker >= 0) void desktopCheck(JSON.parse(process.argv[childMarker + 1])).catch(failed);
else void main().catch(failed);

async function main() {
  const options = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i];
    if (!["--app", "--input", "--report", "--screenshot", "--scenario"].includes(key) || !process.argv[i + 1])
      throw new Error("usage: validate-packaged-desktop.mjs --input SMALL.hap [--app APP] [--report JSON] [--screenshot PNG]");
    options[key.slice(2)] = key === "--scenario" ? process.argv[i + 1] : resolve(process.argv[i + 1]);
  }
  assert.ok(options.scenario === undefined || options.scenario === "menus", "Unknown acceptance scenario");
  assert.ok(options.input || options.scenario === "menus", "A small controlled HAP is required");
  options.app ??= join(workspace, "packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app");
  const temporary = await mkdtemp(join(tmpdir(), "ArkReverse desktop isolated "));
  const project = join(temporary, "Controlled.arkr"), input = join(temporary, "Controlled.hap");
  const childReport = join(temporary, "desktop.json");
  try {
    if (options.input) await cp(options.input, input);
    await promisify(execFile)(process.execPath, [join(workspace, "packages/cli/dist/src/main.js"), "project", "create", project]);
    const isolatedApp = join(temporary, "ArkReverse.app");
    await cp(options.app, isolatedApp, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    const resources = join(isolatedApp, "Contents/Resources");
    await rename(join(resources, "app.asar"), join(resources, "product.asar"));
    await mkdir(join(resources, "app"));
    const manifest = JSON.parse(await readFile(join(workspace, "packages/desktop/package.json"), "utf8"));
    await writeFile(join(resources, "app/package.json"), JSON.stringify({ name: "arkreverse-acceptance", version: manifest.version, main: "bootstrap.mjs", type: "module" }));
    await writeFile(join(resources, "app/bootstrap.mjs"), `import ${JSON.stringify(import.meta.url)};\n`);
    const { createPackage } = await import("@electron/asar");
    await createPackage(join(resources, "app"), join(resources, "app.asar"));
    await rm(join(resources, "app"), { recursive: true });
    // Only the temporary acceptance bootstrap replaces the signed main archive.
    await promisify(execFile)("/usr/libexec/PlistBuddy", ["-c", "Delete :ElectronAsarIntegrity", join(isolatedApp, "Contents/Info.plist")]);
    await promisify(execFile)("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", isolatedApp]);
    const environment = { ...process.env, PATH: "/usr/bin:/bin" };
    for (const key of Object.keys(environment)) if (key.startsWith("ARKREVERSE_") || key === "ELECTRON_RUN_AS_NODE") delete environment[key];
    const child = spawn(join(isolatedApp, "Contents/MacOS/ArkReverse"), ["--electron-child", JSON.stringify({
      ...options, app: isolatedApp, temporary, project, input, childReport,
    })], { cwd: temporary, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
    const exit = await new Promise((accept, reject) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Desktop acceptance timeout")); }, 180000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", (code, signal) => { clearTimeout(timer); accept({ code, signal }); });
    });
    const record = JSON.parse(await readFile(childReport, "utf8"));
    assert.deepEqual(exit, { code: 0, signal: null }, JSON.stringify(record));
    assert.equal(record.ok, true, JSON.stringify(record));
    if (options.scenario === "menus") {
      record.gracefulExit = true;
      if (options.report) await writeFile(options.report, `${JSON.stringify(record, null, 2)}\n`);
      console.log(JSON.stringify(record, null, 2)); return;
    }
    // CLI reopens the GUI-created project after its writer was released.
    const { stdout } = await promisify(execFile)(process.execPath, [join(workspace, "packages/cli/dist/src/main.js"),
      "source", record.sourceUnitKey, "--project", project], { maxBuffer: 8 * 1024 * 1024 });
    assert.equal(hash(stdout), record.sourceSha256, "CLI and desktop text differ");
    // Only this verifier's disposable project is cleared. Prove equality after
    // final-code cache removal, not just agreement on an existing disk entry.
    await rm(join(project, "code-cache"), { recursive: true, force: true });
    const { stdout: coldCli } = await promisify(execFile)(process.execPath, [join(workspace, "packages/cli/dist/src/main.js"),
      "source", record.sourceUnitKey, "--project", project], { maxBuffer: 8 * 1024 * 1024 });
    assert.equal(hash(coldCli), record.sourceSha256, "Cold CLI and desktop text differ");
    record.coldCacheRemoved = true;
    const { Client } = await import("@modelcontextprotocol/client");
    const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
    const client = new Client({ name: "m5-desktop-cross-entry", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: join(options.app, "Contents/MacOS/arkreverse-mcp"),
        args: ["--stdio"], cwd: temporary, env: environment, stderr: "pipe" }));
      const call = async (name, args) => {
        const result = await client.callTool({ name: `arkreverse_${name}`, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result)); return result.structuredContent;
      };
      await call("project_open", { projectPath: project });
      const source = await call("get_source", { projectId: record.projectId, sourceUnitKey: record.sourceUnitKey });
      const item = (await client.readResource({ uri: source.resourceUri })).contents[0];
      assert.equal(hash(item.text), record.sourceSha256, "MCP and desktop text differ");
    } finally { await client.close(); }
    record.crossEntryTextEqual = ["desktop", "workbench-http", "cli", "packaged-stdio-mcp", "source-export"];
    record.originalTemporaryInputRemoved = true;
    record.gracefulExit = true;
    record.limitations = ["Same development Mac; temporary app copy with an acceptance bootstrap; product modules unchanged",
      "Native system file picker and independent-machine installation require manual verification"];
    if (options.report) await writeFile(options.report, `${JSON.stringify(record, null, 2)}\n`);
    console.log(JSON.stringify(record, null, 2));
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

async function desktopCheck(options) {
  console.log("desktop: acceptance bootstrap started");
  const { app, Menu, dialog, shell } = await import("electron");
  const resources = await realpath(join(options.app, "Contents/Resources"));
  const record = { kind: "m5-packaged-desktop-validation", date: new Date().toISOString(), ok: false,
    node: process.version, electron: process.versions.electron, cwdOutsideRepository: true,
    productionMainPreloadUtilityWeb: true, consoleErrors: [], checks: [] };
  let window;
  const started = Date.now();
  const wait = async (predicate, label, timeout = 60000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (await predicate()) { console.log(`desktop: ${label}`); return; } await new Promise(resolve => setTimeout(resolve, 50)); }
    const state = window ? await window.webContents.executeJavaScript(`({status:document.getElementById('source-command-status')?.textContent,
      dialog:document.getElementById('source-command-title')?.textContent,error:document.getElementById('error-message')?.textContent})`).catch(() => null) : null;
    throw new Error(`Timed out: ${label}; ${JSON.stringify(state)}`);
  };
  try {
    await mkdir(join(options.temporary, "userData"));
    await mkdir(join(options.temporary, "userData", "Shared Dictionary/cache"), { recursive: true });
    await mkdir(join(options.temporary, "userData", "Cache/Cache_Data"), { recursive: true });
    app.setPath("userData", join(options.temporary, "userData"));
    assert.equal(process.resourcesPath, resources);
    assert.equal(app.isPackaged, true);
    process.argv = [process.execPath, "--project", options.project];
    app.on("browser-window-created", (_event, created) => {
      window = created;
      window.webContents.on("console-message", event => {
        if (event.level === "error") record.consoleErrors.push(event.message);
      });
    });
    await import(pathToFileURL(join(resources, "product.asar/dist/src/main/main.js")).href);
    await wait(() => window && window.webContents.getURL().startsWith("http://127.0.0.1:"), "production window");
    const js = source => window.webContents.executeJavaScript(source, true);
    await wait(() => js('Boolean(window.arkreverseDesktop && !document.getElementById("tasks-button").hidden)'), "preload and startup");
    assert.equal((await js("window.arkreverseDesktop.getState()")).projectRoot, options.project);
    record.checks.push("production main/preload/utility startup"); record.startupMs = Date.now() - started;
    const menuItems = menu => menu.items.flatMap(item => [item, ...(item.submenu ? menuItems(item.submenu) : [])]);
    if (options.scenario === "menus") {
      await wait(() => js('document.documentElement.dataset.desktop === "true"'), "desktop menu listeners");
      const click = label => {
        const item = menuItems(Menu.getApplicationMenu()).find(item => item.label === label); assert.ok(item, label); item.click();
      };
      assert.equal(await js(`['desktop-project-library-button','cleanup-button','mcp-settings-button','theme-button'].every(id=>{
        const el=document.getElementById(id);return !el||getComputedStyle(el).display==='none';})`), true);
      click("项目管理…"); await wait(() => js('Boolean(document.querySelector(".project-library-dialog[open]"))'), "project menu");
      await js('document.querySelector("dialog[open]").close()');
      click("清理项目产物…"); await wait(() => js('Boolean(document.querySelector("dialog[open] [data-preview]"))'), "cleanup menu");
      await js('document.querySelector("dialog[open] [data-preview]").click()');
      await wait(() => js('document.querySelector("dialog[open] [data-status]").textContent.includes("可清理")'), "cleanup preview");
      await js('document.querySelector("dialog[open]").close()');
      click("AI / MCP 设置…"); await wait(() => js('Boolean(document.querySelector("dialog[open] [data-config]")?.textContent.includes("arkreverse-mcp"))'), "MCP menu");
      await js('document.querySelector("dialog[open]").close()');
      const theme = await js('document.documentElement.dataset.theme'); click("切换深浅色");
      await wait(async () => await js('document.documentElement.dataset.theme') !== theme, "theme menu");
      click("切换深浅色"); await wait(async () => await js('document.documentElement.dataset.theme') === theme, "restore theme");
      if (options.screenshot) await writeFile(options.screenshot, (await window.webContents.capturePage()).toPNG());
      assert.deepEqual(record.consoleErrors, []);
      record.kind = "desktop-menu-validation"; record.checks.push("bottom utility buttons removed", "project menu", "cleanup menu and preview", "MCP menu", "theme menu");
      record.ok = true; return;
    }
    await js(`document.getElementById("tasks-button").click(); document.getElementById("task-input-path").value=${JSON.stringify(options.input)}; document.getElementById("task-start-button").click()`);
    await wait(() => js('Boolean(document.querySelector(".task-card.completed"))'), "UI import");
    await rm(options.input);
    await js('document.querySelector(".task-card.completed .task-card-actions button").click()');
    await wait(() => js('document.querySelectorAll(".source-file").length > 0'), "source directory");
    const title = "entry/src/main/ets/entryability/EntryAbility.ts";
    await js(`document.getElementById('tree-mode-button').click();document.querySelector('summary[title=${JSON.stringify(title)}]').click()`);
    await wait(() => js('Boolean(document.querySelector(".source-editor-input")?.value.includes("onCreate"))'), "JS source");
    const firstText = await js('document.querySelector(".source-editor-input").value');
    const base = await js(`(async()=>{const p=await (await fetch('/api/projects')).json();const id=p.projects[0].id;
      const v=await (await fetch('/api/projects/'+encodeURIComponent(id))).json();return {projectId:id,unitId:v.units[0].id}})()`);
    record.projectId = base.projectId;
    const tree = await js(`fetch('/api/projects/${base.projectId}/units/${base.unitId}/tree').then(r=>r.json())`);
    const file = tree.files.find(file => file.path === title); assert.ok(file);
    record.sourceUnitKey = file.id; record.logicalPath = title; record.sourceUnits = tree.files.length;
    const view = await js(`fetch('/api/projects/${base.projectId}/units/${base.unitId}/files/'+encodeURIComponent(${JSON.stringify(file.id)})+'/view/source').then(r=>r.json())`);
    assert.equal(firstText, view.content); record.sourceSha256 = hash(firstText);
    record.checks.push("UI import and source tree", "saved input after original removal", "desktop/API text equality");
    // Drive real editor shortcuts and native menu callbacks, not the service methods directly.
    const offset = firstText.indexOf("onCreate("); assert.ok(offset >= 0);
    const caret = async () => js(`{const t=document.querySelector('.source-editor-input');t.focus();t.setSelectionRange(${offset},${offset});}`);
    const key = async (code, modifiers = []) => {
      window.webContents.sendInputEvent({ type: "keyDown", keyCode: code, modifiers });
      window.webContents.sendInputEvent({ type: "keyUp", keyCode: code, modifiers });
    };
    await caret(); await key("F12");
    await wait(() => js('document.getElementById("source-command-status").textContent.includes("已定位")'), "F12 definition");
    await caret(); await key("F12", ["shift"]);
    await wait(() => js('!document.getElementById("query-panel").hidden'), "references");
    await js('document.getElementById("source-back").click()');
    await wait(() => js('!document.getElementById("code-panel").hidden'), "back navigation");
    await caret(); await key("F2");
    await wait(() => js('document.getElementById("source-command-dialog").open && document.getElementById("source-command-title").textContent.includes("重命名")'), "F2 rename");
    await js('document.getElementById("source-command-input").value="onCreate验收";document.getElementById("source-command-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
    await wait(() => js('document.querySelector(".source-editor-input").value.includes("onCreate验收")'), "persistent rename");
    const renamed = await js('document.querySelector(".source-editor-input").value');
    assert.notEqual(hash(renamed), record.sourceSha256);
    await js(`{const t=document.querySelector('.source-editor-input');t.focus();const n=t.value.indexOf('onCreate验收(');t.setSelectionRange(n,n);}`);
    const undo = menuItems(Menu.getApplicationMenu()).find(item => item.label.includes("撤销该实体")); assert.ok(undo);
    undo.click();
    await wait(() => js(`document.querySelector('.source-editor-input').value===${JSON.stringify(firstText)}`), "rename undo");
    record.checks.push("F12 definition", "Shift+F12 references", "back history", "F2 Unicode rename", "native-menu annotation undo");
    for (const [id, text] of [["app-info-button", "com.jihe.neu.HarmonyDemo"], ["resources-button", "app_name"], ["package-mode-button", "module.json"]]) {
      await js(`document.getElementById(${JSON.stringify(id)}).click()`);
      await wait(() => js(`(document.getElementById('package-panel').textContent+document.getElementById('function-list').textContent).includes(${JSON.stringify(text)})`), id);
      record.checks.push(id);
    }
    const ai = menuItems(Menu.getApplicationMenu()).find(item => item.label === "AI / MCP 设置…"); assert.ok(ai); ai.click();
    await wait(() => js('Boolean(document.querySelector("dialog[open] [data-config]"))'), "native MCP menu");
    await js('document.querySelector("dialog[open] [data-check]").click()');
    await wait(() => js(`document.querySelector('dialog[open] [data-status]').textContent.includes('"ok": true')`), "packaged MCP self-check");
    await js('document.querySelector("dialog[open]").close()'); record.checks.push("native MCP menu and self-check");
    menuItems(Menu.getApplicationMenu()).find(item => item.label === "清理项目产物…").click();
    await wait(() => js('Boolean(document.querySelector("dialog[open] [data-preview]"))'), "cleanup dialog");
    await js('document.querySelector("dialog[open] [data-preview]").click()');
    await wait(() => js('document.querySelector("dialog[open] [data-status]").textContent.includes("可清理")'), "cleanup preview");
    await js('document.querySelector("dialog[open]").close()'); record.checks.push("cleanup preview");
    await js(`document.getElementById("export-button").click();document.getElementById("export-output-path").value=${JSON.stringify(join(options.temporary, "export"))}`);
    await wait(() => js('!document.getElementById("export-start-button").disabled'), "export ready");
    await js('document.getElementById("export-start-button").click()');
    await wait(() => js('document.getElementById("export-action-message").textContent.includes("导出完成，哈希和文件清单校验通过")'), "source export");
    const { readdir } = await import("node:fs/promises");
    const exported = [];
    const walk = async path => { for (const entry of await readdir(path, { withFileTypes: true })) {
      const file = join(path, entry.name); if (entry.isDirectory()) await walk(file);
      else if (entry.name.endsWith(".js")) exported.push(await readFile(file, "utf8"));
    } };
    await walk(join(options.temporary, "export"));
    assert.ok(exported.some(text => hash(text) === record.sourceSha256), "Export and desktop text differ");
    record.exportedFiles = exported.length; record.checks.push("UI export and integrity verification");
    await js(`document.getElementById('tree-mode-button').click();document.querySelector('summary[title=${JSON.stringify(title)}]').click()`);
    await wait(() => js('!document.getElementById("code-panel").hidden'), "restore source");
    if (options.screenshot) await writeFile(options.screenshot, (await window.webContents.capturePage()).toPNG());
    assert.deepEqual(record.consoleErrors, []);
    if (typeof window.webContents !== "undefined" && await js('Boolean(window.arkreverseDesktop.listProjects)')) {
      // Native dialogs are answered deterministically; the production main/IPC/window lifecycle executes unchanged.
      const { access } = await import("node:fs/promises");
      const { dirname } = await import("node:path");
      const inputDirectory = join(options.temporary, "lifecycle-inputs"); await mkdir(inputDirectory);
      const hap = join(inputDirectory, "entry.hap");
      const state = JSON.parse(await readFile(join(options.project, "state.json"), "utf8"));
      const original = state.occurrences.find(item => item.parentOccurrenceId === undefined && item.sourcePath.endsWith(".hap"));
      assert.ok(original);
      const objectRoot = join(options.project, "objects");
      const locate = async root => { const { readdir } = await import("node:fs/promises");
        for (const entry of await readdir(root, { withFileTypes: true })) {
          const file = join(root, entry.name);
          if (entry.isDirectory()) { const found = await locate(file); if (found) return found; }
          else if (entry.name === original.artifactId.slice(7)) return file;
        } return null;
      };
      const source = await locate(objectRoot); assert.ok(source);
      // Give this controlled package a distinct content identity without changing its ABC/resources.
      const bytes = await readFile(source), eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      assert.ok(eocd >= 0); assert.equal(eocd + 22 + bytes.readUInt16LE(eocd + 20), bytes.length);
      const comment = Buffer.from("ArkReverse project lifecycle fixture");
      const ownedHap = Buffer.concat([bytes, comment]); ownedHap.writeUInt16LE(bytes.readUInt16LE(eocd + 20) + comment.length, eocd + 20);
      await writeFile(hap, ownedHap);
      let nextInput = hap, response = 2, prompts = 0; const trashed = [];
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [nextInput] });
      dialog.showMessageBox = async (...args) => {
        const settings = args.at(-1);
        if (settings.message.includes("移到废纸篓")) return { response: 0, checkboxChecked: false };
        assert.ok(settings.message.includes("分析数据"), `Unexpected native dialog: ${settings.message}`);
        prompts++; return { response, checkboxChecked: false };
      };
      shell.trashItem = async path => {
        assert.equal(dirname(path), inputDirectory); assert.ok(path.endsWith(".arkr"));
        await rename(path, `${path}.test-trash`); trashed.push(path);
      };
      const openInput = () => js('void window.arkreverseDesktop.importApplication();true');
      const activeRoot = async () => {
        try { return await js('window.arkreverseDesktop.getState().then(s=>s.projectRoot)'); }
        catch { return "transitioning"; } // Old-frame IPC is correctly rejected while the service origin changes.
      };
      const closeProject = () => js('void window.arkreverseDesktop.closeProject().catch(()=>{});true');
      await openInput();
      const sibling = join(inputDirectory, "entry.arkr");
      await wait(async () => await activeRoot() === sibling, "sibling project location");
      await wait(() => js('Boolean(document.querySelector(".task-card.completed"))'), "sibling analysis");
      await closeProject(); await wait(() => prompts === 1, "cancel retention prompt");
      assert.equal(await activeRoot(), sibling); await access(sibling);
      response = 0; await closeProject(); await wait(async () => await activeRoot() === null, "keep project");
      await access(sibling); const history = (await import("node:fs/promises")).readdir;
      const before = (await history(join(sibling, "runs"))).length;
      await openInput(); await wait(async () => await activeRoot() === sibling, "reopen saved result");
      await wait(() => js('document.querySelectorAll(".source-file").length > 0'), "reused source tree");
      assert.equal((await history(join(sibling, "runs"))).length, before);
      assert.equal(await js('window.arkreverseDesktop.takePendingImport()'), null);
      await closeProject(); await wait(async () => await activeRoot() === null, "close retained project without prompt");
      assert.equal(prompts, 2);
      const owned = JSON.parse(await readFile(join(workspace, "fixtures/v02-19/compiled.json"), "utf8"));
      nextInput = join(inputDirectory, "Other.abc"); await writeFile(nextInput, Buffer.from(owned.fixtures[0].base64, "base64"));
      await openInput(); const disposable = join(inputDirectory, "Other.arkr");
      await wait(async () => await activeRoot() === disposable, "new disposable project");
      await wait(() => js('Boolean(document.querySelector(".task-card.completed"))'), "disposable analysis");
      response = 2; window.close(); await wait(() => prompts === 3, "window-close cancellation");
      assert.equal(window.isDestroyed(), false); assert.equal(await activeRoot(), disposable);
      app.quit(); await wait(() => prompts === 4, "application-quit cancellation");
      assert.equal(window.isDestroyed(), false); assert.equal(await activeRoot(), disposable);
      response = 1; await closeProject(); await wait(async () => await activeRoot() === null, "discard analysis data");
      assert.deepEqual(trashed, [disposable]); await access(nextInput);
      await assert.rejects(access(disposable)); await access(`${disposable}.test-trash`);
      const rows = await js('window.arkreverseDesktop.listProjects()');
      assert.ok(rows.some(row => row.path === sibling && row.available)); assert.ok(!rows.some(row => row.path === disposable));
      menuItems(Menu.getApplicationMenu()).find(item => item.label === "项目管理…").click();
      await wait(() => js('Boolean(document.querySelector(".project-library-dialog[open] .project-library-row"))'), "project manager");
      const usage = await js(`window.arkreverseDesktop.projectAction({path:${JSON.stringify(sibling)},action:'measure'})`);
      assert.ok(usage.bytes > 0 && usage.complete);
      await js(`window.arkreverseDesktop.projectAction({path:${JSON.stringify(sibling)},action:'trash'})`);
      await access(hap); await assert.rejects(access(sibling));
      assert.deepEqual(trashed, [disposable, sibling]);
      assert.ok(!(await js('window.arkreverseDesktop.listProjects()')).some(row => row.path === sibling));
      record.checks.push("sibling project save", "retention cancel/keep/discard", "window close and application quit cancellation",
        "reopen without reanalysis", "original input preserved", "project manager", "manager size and confirmed deletion");
      record.projectLifecycle = { nativePrompts: prompts, repeatedAnalysisRuns: 0, trashOnlyOwnedProject: true };
      const retired = window; window.close(); app.emit("activate", {}, true);
      await wait(() => window !== retired && !window.isDestroyed() && window.webContents.getURL().startsWith("http://127.0.0.1:"), "reactivate after window close");
      await wait(() => js('Boolean(window.arkreverseDesktop?.projectAction)'), "reactivated bridge");
      record.checks.push("window close and immediate Dock activation");
      // Restore the original fixture for the parent CLI/MCP comparison.
      await js(`void window.arkreverseDesktop.projectAction({path:${JSON.stringify(options.project)},action:'open'}).catch(()=>{});true`);
      await wait(async () => await activeRoot() === options.project, "restore comparison project");
    }
    assert.deepEqual(record.consoleErrors, []);
    record.ok = true;
  } catch (error) { record.error = error.stack ?? String(error); process.exitCode = 1; }
  finally {
    await writeFile(options.childReport, `${JSON.stringify(record, null, 2)}\n`);
    if (!record.ok) { console.error(record.error); dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false }); }
    app.quit();
  }
}
function hash(text) { return createHash("sha256").update(text).digest("hex"); }
