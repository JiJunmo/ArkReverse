import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export const artifactId = `sha256:${"a".repeat(64)}`;
export const functionEntityKey = "test:EntryAbility:onCreate";
export function appInfo() {
  return { scopeComplete: true, diagnostics: [], modules: [{ name: "entry", components: [{ name: "EntryAbility", type: "ability",
    evidence: { fileId: "module.json", jsonPointer: "/module/abilities/0", value: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ets", exported: true, permissions: [] } },
    source: { status: "exact", candidates: [{ sourceUnitKey: "entry-source", logicalPath: "ets/EntryAbility.ets" }] } }] }] };
}
export function disassembly() { return { artifactId, functionEntityKey, instructions: [{ pc: "16", opcode: "call", text: "fs.readText(path)" }], page: { offset: 0, returned: 1, total: 1, hasMore: false } }; }

/** Deterministic OpenAI-compatible HTTP service; exercises the actual SDK wire protocol. */
export async function startModelFixture(target: { artifactId?: string; functionEntityKey?: string; pc?: number } = {}) {
  const artifact = target.artifactId ?? artifactId, fn = target.functionEntityKey ?? functionEntityKey, pc = target.pc ?? 16;
  const requests: Record<string, unknown>[] = [];
  let delayMs = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { messages: { role: string; content: string; tool_calls?: unknown[] }[]; tools?: { function: { name: string } }[] };
    requests.push(body as unknown as Record<string, unknown>);
    const complete = () => {
      if (response.destroyed) return;
      const messages = body.messages;
      let userIndex = messages.length - 1;
      while (userIndex >= 0 && messages[userIndex]?.role !== "user") userIndex--;
      const user = messages[userIndex]?.content ?? "";
      let message: Record<string, unknown>;
      const call = (name: string, args: unknown) => ({ role: "assistant", content: null, tool_calls: [{ id: `call_${randomUUID()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
      if (body.tools?.some(item => item.function.name === "connection_probe")) message = call("connection_probe", { ok: true });
      else {
        const input = JSON.parse(user.slice(user.indexOf("{"))) as { phase?: string; roundNo?: number; riskIds?: string[]; finding?: Record<string, unknown> };
        const toolMessage = messages.slice(userIndex + 1).filter(item => item.role === "tool").at(-1);
        if (!toolMessage) {
          if (input.finding) message = call("security_read_evidence", { evidenceId: (input.finding.evidence as { evidenceId: string }[])[0]!.evidenceId });
          else message = call("arkreverse_get_disassembly", { functionEntityKey: fn, offset: 0, limit: 100 });
        } else if (input.finding) message = { role: "assistant", content: JSON.stringify({ status: "supported", reason: "Original evidence re-read; external Want path reaches an unchecked file read.", evidence: input.finding.evidence }) };
        else {
          const evidence = (JSON.parse(toolMessage.content) as { evidence: unknown[] }).evidence;
          const riskIds = input.riskIds ?? [];
          const result = input.phase === "trace" ? { candidates: [], validSearch: true, pendingWork: [], completedRiskIds: riskIds,
            traces: [{ traceId: "trace-1", riskIds, steps: [{ artifactId: artifact, functionEntityKey: fn, pc, description: "Want path reaches fs.readText" }], conclusion: "Unchecked path input reaches a file read", evidence, counterEvidence: [] }],
            findings: [{ findingId: "finding-1", title: "Unchecked file path", rootCauseLocation: `${fn}@${pc}`, missingControl: "path containment", impactBoundary: "application private files",
              rootCause: "External Want path used without containment", impact: "Private file disclosure", preconditions: ["Ability is exported"], traceIds: ["trace-1"], evidence, counterEvidence: [] }] }
            : { candidates: input.roundNo === 1 ? [{ artifactId: artifact, functionEntityKey: fn, pc, operationKind: "file-read", dataRole: "read" }] : [], validSearch: true, pendingWork: [] };
          message = { role: "assistant", content: JSON.stringify(result) };
        }
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ id: `chatcmpl-${randomUUID()}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "mock-agent",
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 } }));
    };
    if (delayMs) { const timer = setTimeout(complete, delayMs); response.on("close", () => clearTimeout(timer)); } else complete();
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No model fixture port");
  return { url: `http://127.0.0.1:${address.port}/v1`, requests, setDelay: (ms: number) => { delayMs = ms; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); } };
}
