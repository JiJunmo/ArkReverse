import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { createZip } from "../packages/ingest/dist/test/zip-fixture.js";

const run = promisify(execFile);
assert.ok(process.argv[2], "Usage: node scripts/smoke-linux-package.mjs <archive.tar.gz>");
const archive = resolve(process.argv[2]);
const directory = await mkdtemp(join(tmpdir(), "arkreverse linux smoke "));
const options = { cwd: directory, timeout: 45_000, maxBuffer: 4 * 1024 * 1024,
  env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } };
const requestOptions = { timeout: 30_000 };
try {
  const installed = join(directory, "installed");
  await mkdir(installed);
  await run("tar", ["-xzf", archive, "-C", installed], options);
  const [packageName] = await readdir(installed);
  const cli = join(installed, packageName, "arkreverse");
  const mcp = join(installed, packageName, "arkreverse-mcp");
  const { fixtures } = JSON.parse(await readFile(new URL("../fixtures/creation-d1/compiled.json", import.meta.url), "utf8"));
  const fixture = fixtures.find(entry => entry.id === "module-release");
  const abc = Buffer.from(fixture.base64, "base64");
  assert.equal(createHash("sha256").update(abc).digest("hex"), fixture.sha256);
  const abcPath = join(directory, "modules.abc");
  const hapPath = join(directory, "entry.hap");
  const project = join(directory, "example.arkr");
  await writeFile(abcPath, abc);
  const hap = createZip([{ name: "ets/modules.abc", content: abc, deflate: true }]);
  await writeFile(hapPath, hap);

  const doctor = await query(cli, "doctor", abcPath);
  assert.equal(doctor.status, "ready");
  assert.deepEqual(doctor.backends.map(item => [item.backend, item.status]), [["raw", "ready"]]);
  const prepared = await query(cli, "import", hapPath, "--project", project);
  assert.equal(prepared.kind, "lightweight-project-preparation");
  assert.equal(prepared.artifacts.length, 1);
  const files = await query(cli, "files", "--project", project);
  assert.ok(files.items.length > 0);
  const { stdout: source } = await run(cli, ["source", files.items[0].sourceUnitKey, "--project", project], options);
  assert.match(source, /\bclass\s+Accessors\b/);
  const search = await query(cli, "search", "compute", "--kind", "function", "--project", project);
  assert.equal(search.items.length, 1);
  const instructions = await query(cli, "disasm", search.items[0].entityKey, "--project", project);
  assert.ok(instructions.instructions.length > 0);
  const references = await query(cli, "xref", search.items[0].entityKey, "--project", project);
  assert.ok(Array.isArray(references.items));

  const stdio = new StdioClientTransport({ command: mcp, args: ["--stdio"], cwd: directory, env: options.env });
  await withMcp(stdio, async client => {
    const opened = await invoke(client, "arkreverse_project_open", { projectPath: project });
    assert.equal(opened.projectId, prepared.projectId);
  });
  const http = spawn(mcp, ["--http", "--listen", "127.0.0.1:0", "--data-dir", join(directory, "shared"),
    "--access", "analysis-write"], { ...options, stdio: ["ignore", "ignore", "pipe"] });
  const stopped = new Promise((done) => http.once("close", done));
  try {
    const url = await listeningUrl(http);
    const upload = await fetch(new URL("/upload?name=entry.hap", url), {
      method: "POST", body: hap, signal: AbortSignal.timeout(requestOptions.timeout),
    });
    assert.equal(upload.status, 201, await upload.clone().text());
    const { artifactId } = await upload.json();
    const serverProject = await withMcp(new StreamableHTTPClientTransport(url), async client => {
      const imported = await invoke(client, "arkreverse_artifact_import", { artifactId, waitMs: 20_000 });
      assert.equal(imported.state, "completed", JSON.stringify(imported));
      return imported.projectId;
    });
    await withMcp(new StreamableHTTPClientTransport(url), async client => {
      const opened = await invoke(client, "arkreverse_project_open", { projectId: serverProject });
      assert.equal(opened.projectId, serverProject);
      const listed = await invoke(client, "arkreverse_list_source_files", { projectId: serverProject });
      assert.deepEqual(listed.items.map(item => item.logicalPath), files.items.map(item => item.logicalPath));
    });
  } finally {
    http.kill("SIGTERM");
    await stopped;
  }
  process.stdout.write(`${process.arch} HAP import, SQLite search/xref, JS, Panda instructions, stdio and shared HTTP ready\n`);
  process.stdout.write(`Readable source SHA-256 ${createHash("sha256").update(source).digest("hex")}\n`);
} finally {
  await rm(directory, { recursive: true, force: true });
}

async function query(cli, ...args) {
  const { stdout } = await run(cli, [...args, "--format", "json"], options);
  return JSON.parse(stdout);
}

async function withMcp(transport, check) {
  const client = new Client({ name: "linux-package-smoke", version: "1.0.0" });
  try {
    await client.connect(transport, requestOptions);
    const info = await invoke(client, "arkreverse_server_info", {});
    assert.equal(info.kind, "arkreverse-server-info");
    return await check(client);
  } finally {
    await client.close();
  }
}

async function invoke(client, name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, requestOptions);
  assert.ok(!result.isError && result.structuredContent, JSON.stringify(result));
  return result.structuredContent;
}

function listeningUrl(child) {
  return new Promise((ready, reject) => {
    let diagnostics = "";
    const timer = setTimeout(() => reject(new Error(`HTTP MCP startup timed out\n${diagnostics}`)), 30_000);
    child.on("error", reject);
    child.once("close", code => {
      clearTimeout(timer);
      reject(new Error(`HTTP MCP exited (${code})\n${diagnostics}`));
    });
    child.stderr.setEncoding("utf8").on("data", chunk => {
      diagnostics += chunk;
      const url = /ArkReverse MCP listening at (http:\/\/[^\s]+\/mcp)\n/u.exec(diagnostics)?.[1];
      if (url !== undefined) {
        clearTimeout(timer);
        ready(new URL(url));
      }
    });
  });
}
