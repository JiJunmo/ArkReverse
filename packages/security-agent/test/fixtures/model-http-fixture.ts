import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

export const artifactId = `sha256:${"a".repeat(64)}`;
export const functionEntityKey = "test:EntryAbility:onCreate";

export function appInfo() {
  return {
    scopeComplete: true,
    diagnostics: [],
    modules: [{
      name: "entry",
      components: [{
        name: "EntryAbility",
        type: "ability",
        evidence: {
          fileId: "module.json",
          jsonPointer: "/module/abilities/0",
          value: { name: "EntryAbility", srcEntry: "./ets/EntryAbility.ets", exported: true, permissions: [] },
        },
        source: { status: "exact", candidates: [{ sourceUnitKey: "entry-source", logicalPath: "ets/EntryAbility.ets" }] },
      }],
    }],
  };
}

export function disassembly() {
  return {
    artifactId,
    functionEntityKey,
    instructions: [{ pc: "16", opcode: "call", text: "fs.readText(path)" }],
    page: { offset: 0, returned: 1, total: 1, hasMore: false },
  };
}

/** Deterministic OpenAI-compatible HTTP service exercising real SSE streaming and tool calls. */
export async function startModelFixture(target: {
  artifactId?: string;
  functionEntityKey?: string;
  pc?: number;
  safe?: boolean;
  reasoning?: string;
  chunkDelayMs?: number;
} = {}) {
  const artifact = target.artifactId ?? artifactId;
  const fn = target.functionEntityKey ?? functionEntityKey;
  const pc = target.pc ?? 16;
  const requests: Record<string, unknown>[] = [];
  let delayMs = 0;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      stream?: boolean;
      messages: { role: string; content: string; name?: string; tool_calls?: unknown[] }[];
      tools?: { function: { name: string } }[];
    };
    requests.push(body as unknown as Record<string, unknown>);

    const complete = () => {
      if (response.destroyed) return;
      const messages = body.messages;
      const systemText = messages.find(m => m.role === "system")?.content ?? "";
      const userText = messages.find(m => m.role === "user")?.content ?? "";
      const toolMessages = messages.filter(m => m.role === "tool");
      const toolCall = (name: string, args: unknown) => ({
        id: `call_${randomUUID().slice(0, 12)}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });

      let message: Record<string, unknown>;
      if (body.tools?.some(item => item.function.name === "connection_probe")) {
        message = { role: "assistant", content: null, tool_calls: [toolCall("connection_probe", { ok: true })] };
      } else if (systemText.includes("independent security verifier")) {
        if (toolMessages.length === 0) {
          const match = userText.match(/"evidenceId"\s*:\s*"([^"]+)"/);
          const evId = match?.[1] ?? "ev-missing";
          message = { role: "assistant", content: null, tool_calls: [toolCall("security_read_evidence", { evidenceId: evId })] };
        } else {
          const ev = JSON.parse(toolMessages[0]!.content) as { evidence: { evidenceId: string; hash: string } };
          message = {
            role: "assistant",
            content: null,
            tool_calls: [toolCall("security_record_verification", {
              status: "supported-static",
              reason: "Original evidence re-read; external Want path reaches an unchecked file read.",
              evidence: [ev.evidence],
            })],
          };
        }
      } else {
        // Component audit flow: turn 1 reads disassembly, turn 2 persists contract + verdict/finding + finish
        if (toolMessages.length === 0) {
          message = {
            role: "assistant",
            content: null,
            tool_calls: [toolCall("arkreverse_get_disassembly", { functionEntityKey: fn, offset: 0, limit: 100 })],
          };
        } else {
          const firstTool = JSON.parse(toolMessages[0]!.content) as { evidence: { evidenceId: string; hash: string }[] };
          const evidence = firstTool.evidence ?? [];
          if (target.safe) {
            message = {
              role: "assistant",
              content: null,
              tool_calls: [
                toolCall("security_record_contract", {
                  functionEntityKey: fn,
                  symbolName: "EntryAbility.onCreate",
                  logicalPath: "ets/EntryAbility.ets",
                  contractKind: "guard",
                  taintSummary: "Validates caller permission and canonicalizes path",
                  enforcedChecks: ["verifyCallerPermission", "canonicalPathCheck"],
                  trustVerdict: "blocks-untrusted",
                  evidence,
                }),
                toolCall("security_record_verdict", {
                  targetKey: fn,
                  verdict: "guarded",
                  conclusion: "Caller permission and path containment checks reject untrusted callers.",
                  steps: [{ artifactId: artifact, functionEntityKey: fn, pc: null, description: "Guarded by permission check" }],
                  evidence,
                  counterEvidence: ["verifyCallerPermission rejects untrusted callers"],
                }),
                toolCall("security_finish_component", {
                  summary: "All entry hooks checked; guarded by permission and path containment checks.",
                }),
              ],
            };
          } else {
            message = {
              role: "assistant",
              content: null,
              tool_calls: [
                toolCall("security_record_contract", {
                  functionEntityKey: fn,
                  symbolName: "EntryAbility.onCreate",
                  logicalPath: "ets/EntryAbility.ets",
                  contractKind: "sink-hub",
                  taintSummary: "Passes external Want path directly to fs.readText",
                  enforcedChecks: [],
                  trustVerdict: "privileged-sink",
                  evidence,
                }),
                toolCall("security_record_finding", {
                  title: "Unchecked file path",
                  attackerVector: "malicious-app",
                  taintedSource: "want.parameters.path",
                  sinkOperation: "fs.readText",
                  securityEffect: "arbitrary-file-access",
                  exploitScenario: "Malicious app launches EntryAbility with want.parameters.path pointing to private files.",
                  rootCauseLocation: `${fn}@${pc}`,
                  missingControl: "path containment",
                  impactBoundary: "application private files",
                  rootCause: "External Want path used without containment",
                  impact: "Private file disclosure",
                  preconditions: ["Ability is exported"],
                  steps: [{ artifactId: artifact, functionEntityKey: fn, pc, description: "Want path reaches fs.readText" }],
                  evidence,
                  counterEvidence: [],
                }),
                toolCall("security_finish_component", {
                  summary: "Identified 1 exploitable file-read finding in EntryAbility.onCreate.",
                }),
              ],
            };
          }
        }
      }

      const completion = {
        id: `chatcmpl-${randomUUID()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "mock-agent",
        choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
      };

      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(completion));
        return;
      }

      response.writeHead(200, { "content-type": "text/event-stream" });
      const deltas: Record<string, unknown>[] = [{ role: "assistant", content: "" }];
      if (target.reasoning) {
        for (const part of target.reasoning.match(/[\s\S]{1,24}/g)!) deltas.push({ reasoning_content: part });
      }
      if (message.content) {
        for (const part of String(message.content).match(/[\s\S]{1,128}/g)!) deltas.push({ content: part });
      }
      for (const [index, call] of ((message.tool_calls ?? []) as { id: string; type: string; function: { name: string; arguments: string } }[]).entries()) {
        const mid = Math.floor(call.function.arguments.length / 2);
        deltas.push(
          { tool_calls: [{ index, id: call.id, type: call.type, function: { name: call.function.name, arguments: call.function.arguments.slice(0, mid) } }] },
          { tool_calls: [{ index, function: { arguments: call.function.arguments.slice(mid) } }] },
        );
      }
      const frame = (delta: Record<string, unknown>, finish: string | null = null) => ({
        id: completion.id,
        object: "chat.completion.chunk",
        created: completion.created,
        model: completion.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      let index = 0;
      let chunkTimer: ReturnType<typeof setTimeout>;
      response.once("close", () => clearTimeout(chunkTimer));
      const send = () => {
        if (response.destroyed) return;
        if (index < deltas.length) {
          response.write(`data: ${JSON.stringify(frame(deltas[index++]!))}\n\n`);
          chunkTimer = setTimeout(send, target.chunkDelayMs ?? 0);
        } else {
          response.write(`data: ${JSON.stringify(frame({}, completion.choices[0]!.finish_reason))}\n\n`);
          response.end(`data: ${JSON.stringify({ ...frame({}), choices: [], usage: completion.usage })}\n\ndata: [DONE]\n\n`);
        }
      };
      send();
    };

    if (delayMs) {
      const timer = setTimeout(complete, delayMs);
      response.on("close", () => clearTimeout(timer));
    } else {
      complete();
    }
  });

  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No model fixture port");
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    requests,
    setDelay: (ms: number) => { delayMs = ms; },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}
