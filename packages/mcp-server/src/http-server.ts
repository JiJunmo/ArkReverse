import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { createArkReverseMcpServer, type ArkReverseMcpServerInstance } from "./server.js";
import { McpServiceRuntime, type ServiceRuntimeOptions } from "./service-runtime.js";
import { asMcpAdapterError, McpAdapterError } from "./errors.js";

export interface HttpServerOptions extends ServiceRuntimeOptions {
  readonly host?: string; readonly port?: number; readonly maximumConnections?: number;
}
export interface HttpServerHandle {
  readonly url: string; readonly runtime: McpServiceRuntime;
  close(): Promise<void>;
}

export async function serveHttp(options: HttpServerOptions): Promise<HttpServerHandle> {
  if (options.dataDirectory === undefined) throw new Error("HTTP service requires --data-dir");
  const runtime = await McpServiceRuntime.create(options);
  const sessions = new Map<string, { instance: ArkReverseMcpServerInstance; transport: WebStandardStreamableHTTPServerTransport; touched: number }>();
  let pending = 0; let closing = false;
  const activeRequests = new Set<Promise<void>>();
  const handleRequest = async (request: import("node:http").IncomingMessage, response: ServerResponse) => {
    try {
      if (closing) { response.writeHead(503); response.end(); return; }
      const url = new URL(request.url ?? "/", "http://localhost");
      response.setHeader("X-Content-Type-Options", "nosniff");
      const abort = new AbortController();
      const cancel = () => { if (!response.writableFinished) abort.abort(new Error("HTTP request disconnected")); };
      request.once("aborted", cancel); response.once("close", cancel);
      response.once("finish", () => { request.off("aborted", cancel); response.off("close", cancel); });
      if (request.method === "GET" && url.pathname === "/health") {
        json(response, 200, { name: "ArkReverse", transport: "streamable-http", scope: "shared-trusted-users",
          scheduler: runtime.scheduler.snapshot }); return;
      }
      if (request.method === "POST" && url.pathname === "/upload") {
        runtime.authorizer.assertPermission("analysis-write");
        const length = request.headers["content-length"];
        if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > runtime.artifacts!.maximumBytes)) {
          json(response, 413, { error: "Upload exceeds server size limit" }); return;
        }
        const record = await runtime.artifacts!.upload(url.searchParams.get("name") ?? "", request, abort.signal);
        json(response, 201, record); return;
      }
      const download = /^\/exports\/([0-9a-f-]{36})$/.exec(url.pathname);
      if (request.method === "GET" && download !== null) {
        runtime.authorizer.assertPermission("manage");
        const path = join(runtime.options.dataDirectory!, "exports", `${download[1]}.tar.gz`), info = await stat(path);
        response.writeHead(200, { "Content-Type": "application/gzip", "Content-Length": info.size,
          "Content-Disposition": `attachment; filename="arkreverse-${download[1]}.tar.gz"` });
        await pipeline(createReadStream(path), response, { signal: abort.signal }); return;
      }
      if (url.pathname !== "/mcp" || !["GET", "POST", "DELETE"].includes(request.method ?? "")) {
        json(response, 404, { error: "Not found" }); return;
      }
      const sessionId = request.headers["mcp-session-id"];
      if (Array.isArray(sessionId)) throw new McpAdapterError("INVALID_ARGUMENT", "Invalid MCP session header");
      let entry = sessionId === undefined ? undefined : sessions.get(sessionId);
      if (sessionId !== undefined && entry === undefined) { json(response, 404, { error: "MCP session expired; reconnect" }); return; }
      if (entry === undefined) {
        if (request.method !== "POST") { json(response, 400, { error: "Initialize a MCP session first" }); return; }
        if (sessions.size + pending >= (options.maximumConnections ?? 128)) { json(response, 503, { error: "MCP connection limit reached" }); return; }
        pending++;
        try {
          const instance = await createArkReverseMcpServer({ runtime, transport: "streamable-http" });
          const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true,
            onsessionclosed: async id => { const closed = sessions.get(id); sessions.delete(id); await closed?.instance.close(); } });
          await instance.server.connect(transport); entry = { instance, transport, touched: Date.now() };
        } finally { pending--; }
      }
      const current = entry; current.touched = Date.now();
      try {
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers)) if (value !== undefined)
          headers.set(key, Array.isArray(value) ? value.join(", ") : value);
        const init = { method: request.method!, headers, signal: abort.signal,
          ...(request.method === "POST" ? { body: Readable.toWeb(request), duplex: "half" } : {}) } as RequestInit;
        const result = await current.transport.handleRequest(new Request(new URL("/mcp", "http://localhost"), init));
        if (current.transport.sessionId !== undefined && request.method !== "DELETE") sessions.set(current.transport.sessionId, current);
        else if (sessionId === undefined) await current.instance.close();
        response.writeHead(result.status, Object.fromEntries(result.headers.entries()));
        if (result.body === null) response.end();
        else await pipeline(Readable.fromWeb(result.body as import("node:stream/web").ReadableStream), response, { signal: abort.signal });
      } catch (error) {
        if (current.transport.sessionId === undefined) await current.instance.close();
        throw error;
      }
    } catch (error) {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      const normalized = asMcpAdapterError(error);
      json(response, normalized.code === "PERMISSION_DENIED" ? 403 : normalized.code === "NOT_FOUND" || normalized.code === "PROJECT_CLOSED" ||
        (error as NodeJS.ErrnoException).code === "ENOENT" ? 404 : normalized.code === "INVALID_ARGUMENT" ? 400 :
        normalized.code === "CONFLICT" ? 409 : 500, { error: normalized.code, message: normalized.message });
    }
  };
  const server = createServer((request, response) => {
    const work = handleRequest(request, response); activeRequests.add(work);
    void work.finally(() => activeRequests.delete(work));
  });
  server.requestTimeout = 300_000; server.headersTimeout = 30_000;
  const eviction = setInterval(() => {
    for (const [id, entry] of sessions) if (Date.now() - entry.touched > 30 * 60_000) {
      sessions.delete(id); void entry.instance.close();
    }
  }, 60_000).unref();
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject);
      server.listen(options.port ?? 7789, options.host ?? "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  } catch (error) { clearInterval(eviction); await runtime.close(); throw error; }
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("HTTP listener has no TCP address");
  const host = address.address.includes(":") ? `[${address.address}]` : address.address;
  return { url: `http://${host}:${address.port}/mcp`, runtime, close: async () => {
    if (closing) return; closing = true; clearInterval(eviction);
    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await Promise.allSettled([...sessions.values()].map(entry => entry.instance.close())); sessions.clear();
    server.closeAllConnections(); await closed; await Promise.allSettled([...activeRequests]); await runtime.close();
  } };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(value));
}
