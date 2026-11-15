import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2); let app, report;
for (let i = 0; i < args.length; i += 2) {
  if (!args[i + 1] || !["--app", "--report"].includes(args[i])) throw new Error("usage: validate-packaged-mcp.mjs [--app PATH] [--report JSON]");
  if (args[i] === "--app") app = resolve(args[i + 1]); else report = resolve(args[i + 1]);
}
app ??= join(workspace, "packages/desktop/out/ArkReverse-darwin-arm64/ArkReverse.app");
const launcher = join(app, "Contents/MacOS/arkreverse-mcp"); await access(launcher);
const temporary = await mkdtemp(join(tmpdir(), "ArkReverse MCP isolated "));
const environment = { ...process.env, PATH: "/usr/bin:/bin" };
for (const name of Object.keys(environment)) if (name.startsWith("ARKREVERSE_") || name === "ELECTRON_RUN_AS_NODE") delete environment[name];
const fixture = JSON.parse(await readFile(join(workspace, "fixtures/v02-19/compiled.json"), "utf8")).fixtures[0];
const input = join(temporary, "controlled.abc"); await writeFile(input, Buffer.from(fixture.base64, "base64"));
const clients = []; let http, httpExit;
const startedAt = new Date().toISOString();
try {
  const { stdout } = await promisify(execFile)(launcher, ["--self-check"], { cwd: temporary, env: environment, timeout: 30000 });
  const selfCheck = JSON.parse(stdout.trim()); assert.equal(selfCheck.ok, true);
  assert.ok(selfCheck.runtimeRoot.startsWith(app));
  const stdio = new Client({ name: "packaged-stdio-verifier", version: "1" }); clients.push(stdio);
  await stdio.connect(new StdioClientTransport({ command: launcher, args: ["--stdio", "--access", "analysis-write"],
    cwd: temporary, env: environment, stderr: "pipe" }));
  const projectPath = join(temporary, "stdio.arkr");
  assert.deepEqual((await tool(stdio, "list_projects", {})).items, []);
  const job = await tool(stdio, "artifact_import", { inputPath: input, projectPath });
  await wait(stdio, job);
  const sources = await tool(stdio, "list_source_files", { projectId: job.projectId }); const sourceUnitKey = sources.items[0].sourceUnitKey;
  const generated = await tool(stdio, "get_source", { projectId: job.projectId, sourceUnitKey });
  assert.equal(generated.coverage.counts.generated, 7);
  const text = await textResource(stdio, generated.resourceUri);
  await stdio.close();

  const reader = new Client({ name: "packaged-read-only-verifier", version: "1" }); clients.push(reader);
  const readerCwd = join(temporary, "unrelated cwd"); await mkdir(readerCwd);
  await reader.connect(new StdioClientTransport({ command: launcher, args: ["--stdio"],
    cwd: readerCwd, env: environment, stderr: "pipe" }));
  assert.deepEqual((await tool(reader, "list_projects", {})).items, []);
  const opened = await tool(reader, "project_open", { projectPath });
  assert.equal(opened.readOnly, true);
  assert.equal((await tool(reader, "list_projects", {})).items[0].projectId, job.projectId);
  const readOnlySource = await tool(reader, "get_source", { projectId: job.projectId, sourceUnitKey });
  assert.equal(await textResource(reader, readOnlySource.resourceUri), text);
  await expectToolError(reader, "artifact_import", { inputPath: input, projectPath: join(temporary, "denied.arkr") }, "PERMISSION_DENIED");
  await reader.close();

  const legacy = new Client({ name: "packaged-restricted-verifier", version: "1" }); clients.push(legacy);
  await legacy.connect(new StdioClientTransport({ command: launcher,
    args: ["--stdio", "--project-root", temporary, "--access", "manage"],
    cwd: temporary, env: environment, stderr: "pipe" }));
  assert.equal((await tool(legacy, "project_open", { projectPath })).projectId, job.projectId);
  const destination = join(temporary, "export"); await mkdir(destination);
  const exported = await wait(legacy, await tool(legacy, "export_sources", { projectId: job.projectId, destination }));
  assert.equal(exported.status, "complete"); assert.equal(exported.completedUnits, 1);
  await legacy.close();

  http = spawn(launcher, ["--http", "--listen", "127.0.0.1:0", "--data-dir", join(temporary, "http-service"), "--access", "manage"],
    { cwd: temporary, env: environment, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  httpExit = new Promise((accept, reject) => { http.once("error", reject); http.once("exit", (code, signal) => accept({ code, signal })); });
  const url = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error(`Packaged HTTP startup timeout: ${stderr}`)), 30000);
    http.once("error", error => { clearTimeout(timer); reject(error); });
    http.once("exit", code => { clearTimeout(timer); reject(new Error(`HTTP exited ${code}: ${stderr}`)); });
    http.stderr.on("data", chunk => {
      stderr = (stderr + chunk).slice(-16384); const match = /MCP listening at (http:\/\/[^\s]+)/.exec(stderr);
      if (match) { clearTimeout(timer); accept(match[1]); }
    });
  });
  const remote = new Client({ name: "packaged-http-verifier", version: "1" }); clients.push(remote);
  await remote.connect(new StreamableHTTPClientTransport(new URL(url)));
  await expectToolError(remote, "project_open", { projectPath }, "PERMISSION_DENIED");
  const upload = await fetch(new URL("/upload?name=controlled.abc", url), { method: "POST", body: Buffer.from(fixture.base64, "base64") });
  assert.equal(upload.status, 201); const artifact = await upload.json();
  const remoteJob = await tool(remote, "artifact_import", { artifactId: artifact.artifactId }); await wait(remote, remoteJob);
  const remoteSources = await tool(remote, "list_source_files", { projectId: remoteJob.projectId });
  const remoteResult = await tool(remote, "get_source", { projectId: remoteJob.projectId, sourceUnitKey: remoteSources.items[0].sourceUnitKey });
  assert.equal(await textResource(remote, remoteResult.resourceUri), text);
  await remote.close(); http.kill("SIGTERM");
  const exit = await Promise.race([httpExit, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("HTTP did not exit gracefully")), 10000); timer.unref(); })]);
  assert.deepEqual(exit, { code: 0, signal: null }); http = undefined;
  const evidence = { schemaVersion: 1, kind: "m4-packaged-mcp-validation", startedAt, completedAt: new Date().toISOString(),
    platform: selfCheck.platform, arch: selfCheck.arch, node: selfCheck.node, version: selfCheck.version,
    profiles: selfCheck.profiles, cwdOutsideRepository: true, pathContainsSystemNode: false,
    isolatedRuntime: "app-owned-modules-profiles-native-workers", transports: ["stdio", "streamable-http"],
    generatedFunctions: 7, totalFunctions: 7, exportedSourceUnits: 1, stdoutProtocolOnly: true,
    stdioHttpTextEqual: true, stdioWithoutRoot: true, legacyRootCompatible: true, httpRejectsOutsideProject: true,
    sourceSha256: createHash("sha256").update(text).digest("hex"), gracefulHttpExit: true,
    limitations: ["Development Mac isolation; not a clean-machine test", "Linux and other architectures not tested", "No wallet/browser full reanalysis"] };
  if (report) await writeFile(report, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  if (http !== undefined) { http.kill("SIGTERM"); await Promise.race([httpExit, new Promise(resolve => setTimeout(resolve, 2000))]); http.kill("SIGKILL"); }
  await rm(temporary, { recursive: true, force: true });
}

async function tool(client, name, args) {
  const result = await client.callTool({ name: `arkreverse_${name}`, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent)); return result.structuredContent;
}
async function textResource(client, uri) {
  const item = (await client.readResource({ uri })).contents[0]; assert.ok("text" in item); return item.text;
}
async function expectToolError(client, name, args, code) {
  const result = await client.callTool({ name: `arkreverse_${name}`, arguments: args });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0].text).code, code);
}
async function wait(client, job) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    const value = await tool(client, "job_status", { projectId: job.projectId, jobId: job.jobId });
    if (value.state === "completed") return JSON.parse(await textResource(client, value.reportUri));
    assert.notEqual(value.state, "failed", JSON.stringify(value)); assert.notEqual(value.state, "cancelled");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Packaged analysis timed out");
}
