import { SECURITY_PLUGIN_METHODS, type RpcMessage, type SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { SecurityPluginBackend, type PluginTransport } from "./plugin-backend.js";
import type { SecurityAnalysisService } from "../application/security-service.js";
import { SECURITY_AGENT_VERSION } from "../version.js";

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { readonly data: unknown }) => void): void;
  off?(event: "message", listener: (event: { readonly data: unknown }) => void): void;
}

const parentPort = (process as unknown as { readonly parentPort?: ParentPortLike }).parentPort;
if (parentPort === undefined) {
  process.stderr.write("ArkReverse security plugin requires an Electron utilityProcess parent port\n");
  process.exitCode = 1;
} else {
  const transport: PluginTransport = {
    post: message => parentPort.postMessage(message satisfies RpcMessage),
    onMessage: listener => {
      const handler = (event: { readonly data: unknown }): void => listener(event.data);
      parentPort.on("message", handler);
      return () => parentPort.off?.("message", handler);
    },
    exit: code => {
      setImmediate(() => process.exit(code));
    },
  };
  const root = process.env.ARKREVERSE_PLUGIN_STORAGE;
  if (!root) throw new Error("Security plugin storage path is missing");
  let backend: SecurityPluginBackend;
  let servicePromise: Promise<SecurityAnalysisService> | undefined;
  // Defer heavy LangChain/SQLite imports until after the hello/ready handshake so cold starts
  // on Windows never time out waiting for thousands of files under node_modules.
  const getService = (): Promise<SecurityAnalysisService> => {
    servicePromise ??= import("../application/security-service.js")
      .then(({ SecurityAnalysisService }) => new SecurityAnalysisService({
        storageRoot: root,
        host: { requestHost: (...args) => backend.requestHost(...args) },
      }))
      .catch(error => {
        servicePromise = undefined;
        throw error;
      });
    return servicePromise;
  };
  backend = new SecurityPluginBackend(transport, {
    info: { id: "arkreverse.security-agent", version: SECURITY_AGENT_VERSION },
    methods: Object.fromEntries([...SECURITY_PLUGIN_METHODS, "runs.detach"].map(method => [method, async (payload: unknown) => {
      const request = payload as { input?: Record<string, unknown>; context?: SecurityProjectContext };
      const service = await getService();
      return service.request(method, request?.input ?? {}, request?.context);
    }])),
    onShutdown: async () => {
      if (servicePromise === undefined) return;
      try { await (await servicePromise).close(); } catch { /* ignore load error during shutdown */ }
    },
  });
  backend.start();
  // Pre-warm the service asynchronously once the IPC listener is active.
  setTimeout(() => { void getService().catch(() => {}); }, 50).unref?.();
}
