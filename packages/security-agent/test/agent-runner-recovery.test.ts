import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const worker = fileURLToPath(new URL("./fixtures/agent-recovery-worker.js", import.meta.url));
function child(directory: string, boundary: string) {
  const process = fork(worker, [directory, boundary], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let stdout = "", stderr = "";
  process.stdout?.on("data", chunk => { stdout += String(chunk); });
  process.stderr?.on("data", chunk => { stderr += String(chunk); });
  const exit = new Promise<string>((resolve, reject) => {
    process.on("error", reject);
    process.on("exit", (code, signal) => code === 0 || signal === "SIGKILL" ? resolve(stdout) : reject(new Error(stderr)));
  });
  return { process, exit };
}

function reached(process: ChildProcess, boundary: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.once("message", message => {
      assert.deepEqual(message, { boundary });
      resolve();
    });
    process.once("error", reject);
    process.once("exit", () => reject(new Error(`Worker exited before ${boundary}`)));
  });
}

for (const boundary of ["sdk-ended", "sdk-pending", "output-store", "discover-receipt", "round-commit", "trace-batch-receipt"]) {
  test(`SIGKILL at ${boundary} resumes the same step using reopened SQLite stores`, { timeout: 15_000 }, async t => {
    const directory = mkdtempSync(join(tmpdir(), "ark-agent-recovery-"));
    const children: ChildProcess[] = [];
    t.after(() => { for (const process of children) process.kill("SIGKILL"); rmSync(directory, { recursive: true, force: true }); });
    const first = child(directory, boundary);
    children.push(first.process);
    await reached(first.process, boundary);
    first.process.kill("SIGKILL");
    await first.exit;
    const resumed = child(directory, "resume");
    children.push(resumed.process);
    const result = JSON.parse(await resumed.exit) as { state: string; checkpointRef: string; outputRef: string; humanMessages: number;
      rounds: number; risks: number; events: number; traces: number };
    assert.equal(result.state, "converged");
    assert.equal(result.rounds, 3);
    const multi = boundary === "trace-batch-receipt";
    assert.equal(result.risks, multi ? 7 : 1);
    assert.equal(result.events, 3);
    assert.equal(result.traces, multi ? 2 : 1);
    assert.equal(result.humanMessages, multi ? 7 : 6);
    assert.ok(result.checkpointRef);
    assert.ok(result.outputRef);
    const calls = readFileSync(join(directory, "model-calls.txt"), "utf8").trim().split("\n");
    assert.equal(calls.length, multi ? 7 : boundary === "sdk-pending" ? 7 : 6);
    assert.equal(calls.filter(call => call === "discover:1").length, boundary === "sdk-pending" ? 2 : 1);
  });
}
