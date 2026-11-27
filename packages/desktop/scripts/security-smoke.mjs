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
const model = await startModelFixture({ ...target, reasoning: "核对暴露入口与外部参数，读取原始字节码，再追踪敏感文件操作，检查调用者权限及路径边界。", chunkDelayMs: 100 });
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
async function confirmAction(expression, accept) {
  await cdp.call("Page.enable");
  let listener, timer;
  const dialog = new Promise((resolve, reject) => {
    listener = event => { const message = JSON.parse(String(event.data)); if (message.method === "Page.javascriptDialogOpening") resolve(message.params); };
    cdp.socket.addEventListener("message", listener);
    timer = setTimeout(() => reject(new Error("Deletion confirmation did not open")), 10_000);
  });
  const click = evaluate(expression);
  try {
    const opened = await Promise.race([dialog, click.then(() => dialog)]);
    assert.equal(opened.type, "confirm");
    assert.match(opened.message, /删除/);
    await cdp.call("Page.handleJavaScriptDialog", { accept }); await click;
  } finally { clearTimeout(timer); cdp.socket.removeEventListener("message", listener); }
}
const agentDialog = `document.querySelector('.security-workspace-dialog[open]')`;
const shadow = `${agentDialog}?.querySelector('.security-workspace-content')?.shadowRoot`;
const openAgent = `document.getElementById('security-agent-button').click()`;
const closeAgent = `${agentDialog}?.querySelector('.security-workspace-header > button').click()`;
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
async function checkPendingPluginLoad() {
  await cdp.call("Fetch.enable", { patterns: [{ urlPattern: "*/plugins/security-agent/entry.js" }] });
  let paused;
  const listener = event => {
    const message = JSON.parse(String(event.data));
    if (message.method === "Fetch.requestPaused") paused = message.params.requestId;
  };
  cdp.socket.addEventListener("message", listener);
  try {
    await evaluate(openAgent);
    await wait(`${agentDialog}?.querySelector('[role=status]')?.textContent.includes('正在加载') && !${shadow}`, "visible loading shell before plugin JavaScript mounts");
    assert.equal(await evaluate(`${agentDialog}?.querySelector('.security-workspace-header > button')?.checkVisibility()`), true);
    await wait(`${agentDialog}?.querySelector('[role=status]')?.textContent.includes('仍在加载')`, "slow load explains how to return to the workbench");
    await screenshot("00-plugin-loading.png");
    await evaluate(closeAgent);
    await wait(`!${agentDialog}`, "closing before the plugin script loads");
    await evaluate(openAgent);
    await wait(`!!${agentDialog}`, "reopening while the first load is still pending");
    await cdp.call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await wait(`!${agentDialog}`, "Escape closes a window waiting for its plugin");
    assert.ok(paused, "The plugin script must still be blocked");
    await evaluate(openAgent);
    await cdp.call("Fetch.continueRequest", { requestId: paused });
    await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('先添加')`, "only the newest window mounts after the pending script loads");
    assert.equal(await evaluate(`document.querySelectorAll('.security-workspace-dialog').length`), 1);
    assert.equal(await evaluate(`${agentDialog}?.querySelector('.security-workspace-status')?.hidden`), true);
  } finally {
    cdp.socket.removeEventListener("message", listener);
    await cdp.call("Fetch.disable");
  }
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
  await checkPendingPluginLoad();
  await evaluate(`(() => { const root=${shadow}, form=root.querySelector('[data-model-form]'); const values=${JSON.stringify({
    providerId: "smoke-provider", providerName: "本地协议验证", baseUrl: model.url, apiKey: "fixture-key-not-real", modelName: "静态分析测试", modelId: "mock-agent" })};
    for (const [name,value] of Object.entries(values)) { form.elements.namedItem(name).value=value; form.elements.namedItem(name).dispatchEvent(new Event('input',{bubbles:true})); }
    form.requestSubmit(); })()`);
  await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('已保存')`, "saving provider and model");
  const savedSettings = JSON.parse(await readFile(join(root, "user-data/security-agent/models.json"), "utf8"));
  assert.equal(savedSettings.version, 3);
  assert.equal(savedSettings.models[0].maxOutputTokens, undefined);
  assert.equal(savedSettings.providers[0].apiKey, "fixture-key-not-real");
  assert.equal(JSON.stringify(await evaluate(`window.arkreverseDesktop.securityRequest('models.list')`)).includes("fixture-key-not-real"), false, "API Key leaked back to the renderer");
  await evaluate(`${shadow}.querySelector('[data-test-model]').click()`);
  await wait(`${shadow}?.querySelector('[data-message]')?.textContent.includes('连接成功')`, "model tool-calling test");
  await screenshot("01-model-settings.png");
  await evaluate(`${shadow}.querySelector('[data-tab=analysis]').click(); ${shadow}.querySelector('[data-refresh-entries]').click()`);
  await wait(`${shadow}?.querySelector('[data-entries] input')?.checked`, "exposed Ability enumeration");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-start-form]').elements.namedItem('maxTokens') === null`), true, "Task total-token limit still appears in the UI");
  await screenshot("02-exposed-components.png");
  model.setDelay(2000);
  await evaluate(`${shadow}.querySelector('[data-start-form]').requestSubmit()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')`, "analysis progress");
  await wait(`[...(${shadow}?.querySelectorAll('[data-run-detail] button')??[])].some(button=>button.textContent==='等待模型响应' && button.disabled)`, "pending response is displayed without an error");
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='查看模型输入').click()`);
  await wait(`${shadow}?.querySelector('[data-evidence-dialog]')?.open`, "opening the in-flight request");
  await evaluate(`${shadow}.querySelector('[data-inspection-peer]').click()`);
  await wait(`${shadow}?.querySelector('[data-evidence-content]')?.textContent.includes('模型正在处理该请求')`, "inspection reports a pending response as normal state");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-message]').classList.contains('error')`), false);
  await evaluate(`${shadow}.querySelector('[data-close-evidence]').click()`);
  model.setDelay(0);
  await wait(`${shadow}?.querySelector('.chat-thought pre')?.textContent.includes('核对暴露入口')`, "provider reasoning appears before response completion");
  assert.equal(await evaluate(`${shadow}.querySelector('.chat-agent').dataset.state ?? 'pending'`), 'pending');
  await evaluate(`(() => { const root=${shadow}; window.__chatThought=root.querySelector('.chat-thought'); window.__chatThought.open=false; root.querySelector('[data-refresh-runs]').click(); })()`);
  await waitTime(1700);
  assert.equal(await evaluate(`${shadow}.querySelector('.chat-thought')===window.__chatThought && !window.__chatThought.open`), true, "Live feed DOM and fold state survive report refreshes");
  await evaluate(`(() => { const root=${shadow}; root.querySelector('.chat-thought').open=true; })()`);
  await screenshot("03-analysis-progress.png");
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent === '已完成'`, "complete discovery, trace and verification");
  await wait(`${shadow}?.querySelector('.chat-tool')`, "tool activity appears in the conversation");
  await wait(`${shadow}?.querySelector('.chat-status')?.textContent.startsWith('已完成')`, "final conversation activity is visible");
  assert.equal(await evaluate(`(() => { const root=${shadow}, feed=root.querySelector('.chat-feed'), main=root.querySelector('main'); return feed.getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom; })()`), true, "Conversation fits the available window height");
  await evaluate(`(() => { const feed=${shadow}.querySelector('.chat-feed'); window.__chatFeed=feed; feed.scrollTop=0; feed.dispatchEvent(new Event('scroll')); })()`);
  await wait(`[...(${shadow}?.querySelectorAll('button')??[])].some(button=>button.textContent==='回到最新')`, "reading earlier messages pauses following");
  await evaluate(`${shadow}.querySelector('[data-refresh-runs]').click()`); await waitTime(1700);
  assert.deepEqual(await evaluate(`(() => { const feed=${shadow}.querySelector('.chat-feed'); return { sameFeed: feed===window.__chatFeed, scrollTop: feed.scrollTop }; })()`),
    { sameFeed: true, scrollTop: 0 }, "Refresh keeps the reader's position in the same conversation");
  await evaluate(`[...${shadow}.querySelectorAll('button')].find(button=>button.textContent==='回到最新').click()`);
  await wait(`(() => { const feed=${shadow}?.querySelector('.chat-feed'); return feed && feed.scrollHeight-feed.scrollTop-feed.clientHeight<5; })()`, "return to latest resumes following");
  await evaluate(`[...${shadow}.querySelectorAll('.chat-audit')].at(-1).click()`);
  await wait(`${shadow}?.querySelector('[data-evidence-dialog]')?.open && ${shadow}?.querySelector('[data-evidence-content]')?.textContent.includes('finding')`, "verifier input can be inspected from its conversation card");
  await evaluate(`${shadow}.querySelector('[data-close-evidence]').click()`);

  await evaluate(`(() => { const root=${shadow}; root.querySelector('[data-report]').open=true; })()`);
  await screenshot("04-analysis-results.png");
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='查看模型输入').click()`);
  await wait(`${shadow}?.querySelector('[data-evidence-dialog]')?.open && ${shadow}?.querySelector('[data-evidence-content]')?.textContent.includes('arkreverse-analysis-memory')`, "auditing the actual model input");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-evidence-content]').textContent.includes('fixture-key-not-real')`), false);
  await evaluate(`${shadow}.querySelector('[data-close-evidence]').click()`);
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='查看模型响应').click()`);
  await wait(`${shadow}?.querySelector('[data-evidence-dialog]')?.open && ${shadow}?.querySelector('[data-evidence-content]')?.textContent.includes('validSearch')`, "auditing the complete model response");
  await evaluate(`${shadow}.querySelector('[data-close-evidence]').click()`);
  await evaluate(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='导出 JSON').click()`);
  for (let i = 0; i < 100 && !(await readdir(join(root, "downloads"))).some(file => file.endsWith(".json")); i++) await waitTime(100);
  const file = (await readdir(join(root, "downloads"))).find(file => file.endsWith(".json"));
  assert.ok(file, "JSON report was not downloaded");
  const report = JSON.parse(await readFile(join(root, "downloads", file), "utf8"));
  assert.equal(report.counts.risks, 1); assert.equal(report.counts.findings, 1); assert.equal(report.counts.findingsByStatus["supported-static"], 1);
  assert.equal(report.input.usage.agents.filter(agent => agent.role === "component").length, 1);
  assert.equal(report.input.usage.agents.filter(agent => agent.role === "verifier").length, 1);
  assert.equal(report.input.usage.total.settledTokens, report.input.usage.agents.reduce((sum, agent) => sum + agent.usage.settledTokens, 0));
  await evaluate(closeAgent);
  await evaluate(`void window.arkreverseDesktop.closeProject()`);
  await wait(`window.arkreverseDesktop.getState().then(state=>state.projectRoot===null)`, "closing project before restart");
  await stop(); launch(); cdp = await connect();
  await wait(`document.documentElement?.dataset.desktop === 'true'`, "desktop event bindings after restart");
  await evaluate(`document.getElementById('security-agent-button').click()`);
  await wait(`${shadow}?.querySelector('[data-runtime]')?.textContent==='插件就绪'`, "plugin after restart");
  await evaluate(`${shadow}.querySelector('[data-tab=runs]').click()`);
  await wait(`${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已完成'`, "persisted run after restart");
  await wait(`${shadow}?.querySelector('.chat-thought pre')?.textContent.includes('核对暴露入口')`, "persisted provider reasoning after restart");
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
  await evaluate(`[...${shadow}.querySelectorAll('[data-runs] button')].find(button=>button.textContent.includes(${JSON.stringify(report.input.runId.slice(0, 8))})).click()`);
  await wait(`${shadow}?.querySelector('[data-run-detail]')?.textContent.includes(${JSON.stringify(report.input.runId)})`, "selecting the older analysis for deletion");
  await confirmAction(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='删除记录').click()`, false);
  assert.equal(await evaluate(`${shadow}.querySelectorAll('[data-runs] button').length`), 2);
  await confirmAction(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='删除记录').click()`, true);
  await wait(`${shadow}?.querySelectorAll('[data-runs] button').length === 1 && ${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已完成'`, "deleting a record while preserving the other analysis");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-runs]').textContent.includes(${JSON.stringify(report.input.runId.slice(0, 8))})`), false);
  await screenshot("09-deleted-record.png");
  await evaluate(`${shadow}.querySelector('.source-link').click()`);
  await wait(`!document.querySelector('.security-workspace-dialog')`, "source navigation returns to workbench");
  await wait(`document.querySelector('[data-view="runtime"]')?.classList.contains('active')`, "instruction PC navigation selects low-level source");
  await wait(`document.body.innerText.includes('已定位原始指令对应的源码片段') || document.body.innerText.includes('已定位对应代码区域') || document.body.innerText.includes('已定位到函数定义')`, "source range navigation completes");
  await screenshot("08-source-navigation.png");
  await evaluate(`document.getElementById('security-agent-button').click()`);
  await wait(`${shadow}?.querySelector('[data-runtime]')?.textContent==='插件就绪'`, "reopening analysis records after navigation");
  model.setDelay(5000);
  await evaluate(`${shadow}.querySelector('[data-tab=analysis]').click(); ${shadow}.querySelector('[data-refresh-entries]').click()`);
  await wait(`${shadow}?.querySelector('[data-entries] input')?.checked`, "selecting a component for active deletion");
  await evaluate(`${shadow}.querySelector('[data-start-form]').requestSubmit()`);
  await wait(`[...(${shadow}?.querySelectorAll('[data-run-detail] button')??[])].some(button=>button.textContent==='停止并删除')`, "active analysis exposes stop-and-delete");
  await confirmAction(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='停止并删除').click()`, true);
  await wait(`${shadow}?.querySelectorAll('[data-runs] button').length === 1 && ${shadow}?.querySelector('[data-run-detail] h2')?.textContent==='已完成'`, "stopping and deleting an active analysis");
  model.setDelay(0);
  await confirmAction(`[...${shadow}.querySelectorAll('[data-run-detail] button')].find(button=>button.textContent==='删除记录').click()`, true);
  await wait(`${shadow}?.querySelectorAll('[data-runs] button').length === 0 && ${shadow}?.querySelector('[data-run-detail]')?.textContent.includes('还没有分析记录')`, "deleting the final analysis clears the detail pane");
  assert.equal(await evaluate(`${shadow}.querySelector('[data-message]').classList.contains('error')`), false);
  await screenshot("10-empty-records.png");
  await stop(); launch(); cdp = await connect();
  await wait(`document.documentElement?.dataset.desktop === 'true'`, "restart after record deletion");
  await evaluate(`document.getElementById('security-agent-button').click()`);
  await wait(`${shadow}?.querySelector('[data-runtime]')?.textContent==='插件就绪'`, "plugin after deletion restart");
  await evaluate(`${shadow}.querySelector('[data-tab=runs]').click()`);
  await wait(`${shadow}?.querySelector('[data-runs]')?.textContent.includes('还没有分析记录')`, "deleted analyses stay removed after restart");
  await evaluate(`void window.arkreverseDesktop.closeProject()`);
  await wait(`window.arkreverseDesktop.getState().then(state=>state.projectRoot===null)`, "closing smoke project");
  console.log(JSON.stringify({ ok: true, packagedApp, artifacts: root, checks: ["close and reopen during a stalled plugin load", "portable local-file model settings", "renderer credential redaction", "provider HTTP and tool calling", "HAP entry enumeration", "live SSE reasoning before completion", "stable conversation DOM during refresh", "responsive conversation height", "pause and resume following", "verifier request audit", "persisted conversation replay", "multi-round analysis", "independent verification", "model input and response audit", "JSON download", "restart persistence", "cancel and resume", "source navigation", "delete confirmation and cancellation", "stop and delete active run", "delete final record and restart"] }, null, 2));
} finally { await stop(); await model.close(); await writeFile(join(root, "electron.log"), stderr); }
