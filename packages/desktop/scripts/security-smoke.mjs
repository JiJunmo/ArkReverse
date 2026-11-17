import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { ProjectService, HeadlessProjectSession, LightweightProjectPreparationService } from "@arkreverse/application";
import { zipFixture } from "../../application/dist/test/package-fixture.js";
import { startModelFixture } from "../../security-agent/dist/test/fixtures/model-http-fixture.js";

// Uses an isolated project, synthetic HAP and local deterministic model. Never reads existing model credentials.
const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const packagedApp = process.env.ARKREVERSE_SMOKE_APP ? resolve(process.env.ARKREVERSE_SMOKE_APP) : null;
const root = await mkdtemp(join(tmpdir(), "ark-security-ui-"));
console.log(`Smoke artifacts: ${root}`);
await mkdir(join(root, "downloads")); await mkdir(join(root, "user-data"));
const hap = join(root, "smoke.hap");
await writeFile(hap, zipFixture([{ name: "module.json", content: JSON.stringify({ app: { bundleName: "org.arkreverse.securitysmoke" }, module: {
  name: "entry", abilities: [{ name: "EntryAbility", exported: true, permissions: [], srcEntry: "./ets/EntryAbility.ets" }] } }) },
{ name: "ets/modules.abc", content: await readFile(join(workspace, "artifacts/fixtures/p1/basic-control-flow.abc")) }]));
const project = await ProjectService.create(join(root, "smoke.arkr"));
try { await new LightweightProjectPreparationService(project).prepare({ inputPath: hap, workerPath: join(workspace, "build/dev/native/arkr-raw-inspect") }); }
finally { await project.close(); }
const session = await HeadlessProjectSession.open(join(root, "smoke.arkr"));
let target;
try {
  const units = session.sourceDirectory();
  const functions = units.flatMap(({ unit }) => [...unit.functions, ...unit.internalFunctions,
    ...unit.classes.flatMap(item => [item.constructor, ...item.methods])]);
  const fn = functions.find(item => item.hasBody && item.instructionCount > 0);
  assert.ok(fn, "Synthetic HAP has no decoded function");
  const page = await session.pandaPage({ functionEntityKey: fn.entityKey, instructionLimit: 1 });
  target = { artifactId: page.artifactId, functionEntityKey: fn.entityKey, pc: Number(page.instructions[0].pc) };
} finally { await session.close(); }
const model = await startModelFixture(target);
model.setDelay(100);
const probe = createServer(); await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port; await new Promise(resolve => probe.close(resolve));
let child, cdp, stderr = "";
const waitTime = ms => new Promise(resolve => setTimeout(resolve, ms));
function launch() {
  const env = { ...process.env, ARKREVERSE_SECURITY_SMOKE_ROOT: root, ARKREVERSE_SECURITY_SMOKE_PORT: String(port) };
  delete env.ELECTRON_RUN_AS_NODE;
  const executable = packagedApp ? join(packagedApp, "Contents/MacOS/ArkReverse") : join(workspace, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron");
  const args = packagedApp ? [`--user-data-dir=${join(root, "user-data")}`, `--remote-debugging-port=${port}`, "--project", join(root, "smoke.arkr")]
    : [fileURLToPath(new URL("./security-smoke-app.mjs", import.meta.url))];
  child = spawn(executable, args,
    { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  child.stdout.on("data", chunk => { stderr += String(chunk); });
}
async function connect() {
  let target;
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Electron exited early: ${stderr}`);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === "page" && item.url.startsWith("http://127.0.0.1")); } catch {}
    if (target) break; await waitTime(100);
  }
  if (!target) throw new Error(`No desktop page: ${stderr}`);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  let id = 0; const pending = new Map();
  socket.addEventListener("message", event => { const message = JSON.parse(String(event.data)); const request = pending.get(message.id); if (!request) return;
    pending.delete(message.id); message.error ? request.reject(new Error(JSON.stringify(message.error))) : request.resolve(message.result); });
  return { socket, call: (method, params = {}) => new Promise((resolve, reject) => { const key = ++id; pending.set(key, { resolve, reject }); socket.send(JSON.stringify({ id: key, method, params })); }) };
}
async function evaluate(expression) {
  const response = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? JSON.stringify(response.exceptionDetails));
  return response.result.value;
}
const shadow = `document.querySelector('.security-workspace-dialog > div')?.shadowRoot`;
async function wait(expression, description) {
  for (let i = 0; i < 300; i++) {
    try { if (await evaluate(expression)) return; }
    catch (error) { if (!/navigated|context|拒绝来自/i.test(error.message)) throw error; }
    await waitTime(100);
  }
  throw new Error(`Timed out: ${description}\n${await evaluate(`document.body.innerText + (${shadow}?.textContent ?? '')`)}\n${stderr}`);
}
async function screenshot(name) {
  const image = await cdp.call("Page.captureScreenshot", { format: "png" });
  await writeFile(join(root, name), Buffer.from(image.data, "base64"));
}
async function stop() {
  cdp?.socket.close();
  if (child?.exitCode === null && child?.signalCode === null) { child.kill("SIGTERM"); await new Promise(resolve => child.once("exit", resolve)); }
}
try {
  launch(); cdp = await connect();
  await cdp.call("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: join(root, "downloads") });
  await wait(`document.documentElement?.dataset.desktop === 'true' && !!window.arkreverseDesktop`, "desktop event bindings");
  await evaluate(`if(document.documentElement.dataset.theme!=='dark') document.getElementById('theme-button').click()`);
  const moduleResponse = await evaluate(`fetch('/plugins/security-agent/entry.js').then(async response=>({status:response.status,type:response.headers.get('content-type'),preview:(await response.text()).slice(0,120)}))`);
  console.log("Plugin module response:", JSON.stringify(moduleResponse));
  assert.equal(moduleResponse.status, 200, "Plugin entry is unavailable");
  await evaluate(`document.getElementById('security-agent-button').click()`);
  await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('先添加')`, "model setup entry");
  await evaluate(`(() => { const root=${shadow}, form=root.querySelector('[data-model-form]'); const values=${JSON.stringify({
    providerId: "smoke-provider", providerName: "本地协议验证", baseUrl: model.url, apiKey: "fixture-key-not-real", modelName: "静态分析测试", modelId: "mock-agent", maxOutputTokens: "4096" })};
    for (const [name,value] of Object.entries(values)) { form.elements.namedItem(name).value=value; form.elements.namedItem(name).dispatchEvent(new Event('input',{bubbles:true})); }
    form.requestSubmit(); })()`);
  await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('已保存')`, "saving provider and model");
  const savedSettings = JSON.parse(await readFile(join(root, "user-data/security-agent/models.json"), "utf8"));
  assert.equal(savedSettings.version, 2);
  assert.equal(savedSettings.providers[0].apiKey, "fixture-key-not-real");
  assert.equal(JSON.stringify(await evaluate(`window.arkreverseDesktop.securityRequest('models.list')`)).includes("fixture-key-not-real"), false, "API Key leaked back to the renderer");
  await evaluate(`${shadow}.querySelector('[data-test-model]').click()`);
  await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('连接成功')`, "model tool-calling test");
  await screenshot("01-model-settings.png");
  await evaluate(`${shadow}.querySelector('[data-tab=analysis]').click(); ${shadow}.querySelector('[data-refresh-entries]').click()`);
  await wait(`${shadow}?.querySelector('[data-entries] input')?.checked`, "exposed Ability enumeration");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-start-form]').elements.namedItem('maxTokens') === null`), true, "Task total-token limit still appears in the UI");
  await screenshot("02-exposed-components.png");
  await evaluate(`${shadow}.querySelector('[data-start-form]').requestSubmit()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')`, "analysis progress");
  await screenshot("03-analysis-progress.png");
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent === '已完成'`, "complete discovery, trace and verification");
  await screenshot("04-analysis-results.png");
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='导出 JSON').click()`);
  for (let i = 0; i < 100 && !(await readdir(join(root, "downloads"))).some(file => file.endsWith(".json")); i++) await waitTime(100);
  const file = (await readdir(join(root, "downloads"))).find(file => file.endsWith(".json"));
  assert.ok(file, "JSON report was not downloaded");
  const report = JSON.parse(await readFile(join(root, "downloads", file), "utf8"));
  assert.equal(report.counts.risks, 1); assert.equal(report.counts.findings, 1); assert.equal(report.counts.findingsByStatus["supported-static"], 1);
  assert.equal(report.input.usage.agents.filter(agent => agent.role === "component").length, 1);
  assert.equal(report.input.usage.agents.filter(agent => agent.role === "verifier").length, 1);
  assert.equal(report.input.usage.total.settledTokens, report.input.usage.agents.reduce((sum, agent) => sum + agent.usage.settledTokens, 0));
  await evaluate(`${shadow}.querySelector('[data-close]').click()`);
  await evaluate(`void window.arkreverseDesktop.closeProject()`);
  await wait(`window.arkreverseDesktop.getState().then(state=>state.projectRoot===null)`, "closing project before restart");
  await stop(); launch(); cdp = await connect();
  await wait(`document.documentElement?.dataset.desktop === 'true'`, "desktop event bindings after restart");
  await evaluate(`document.getElementById('security-agent-button').click()`);
  await wait(`${shadow}?.querySelector('[data-runtime]')?.textContent==='插件就绪'`, "plugin after restart");
  await evaluate(`${shadow}.querySelector('[data-tab=runs]').click()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已完成'`, "persisted run after restart");
  await screenshot("05-persisted-report.png");
  model.setDelay(600);
  await evaluate(`${shadow}.querySelector('[data-tab=analysis]').click(); ${shadow}.querySelector('[data-refresh-entries]').click()`);
  await wait(`${shadow}?.querySelector('[data-entries] input')?.checked`, "component selection for cancellation");
  await evaluate(`${shadow}.querySelector('[data-start-form]').requestSubmit()`);
  await wait(`[...(${shadow}?.querySelectorAll('[data-run-detail] button')??[])].some(button=>button.textContent==='取消分析')`, "cancellable active run");
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='取消分析').click()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已取消'`, "cancelling from the workbench");
  await screenshot("06-cancelled.png");
  model.setDelay(0);
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='继续分析').click()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已完成'`, "resuming cancelled analysis");
  assert.deepEqual(await evaluate(`[...${shadow}.querySelectorAll('.metrics strong')].map(node=>node.textContent)`), ["1", "3", "1", "1"]);
  await screenshot("07-resumed.png");
  await evaluate(`${shadow}.querySelector('.source-link').click()`);
  await wait(`!document.querySelector('.security-workspace-dialog')`, "source navigation returns to workbench");
  await wait(`document.querySelector('[data-view="runtime"]')?.classList.contains('active')`, "instruction PC navigation selects low-level source");
  await wait(`document.body.innerText.includes('已定位原始指令对应的源码片段') || document.body.innerText.includes('已定位对应代码区域') || document.body.innerText.includes('已定位到函数定义')`, "source range navigation completes");
  await screenshot("08-source-navigation.png");
  await evaluate(`void window.arkreverseDesktop.closeProject()`);
  await wait(`window.arkreverseDesktop.getState().then(state=>state.projectRoot===null)`, "closing smoke project");
  console.log(JSON.stringify({ ok: true, packagedApp, artifacts: root, checks: ["portable local-file model settings", "renderer credential redaction", "provider HTTP and tool calling", "HAP entry enumeration", "multi-round analysis", "independent verification", "JSON download", "restart persistence", "cancel and resume", "source navigation"] }, null, 2));
} finally { await stop(); await model.close(); await writeFile(join(root, "electron.log"), stderr); }
