import { SECURITY_PLUGIN_METHODS, type RpcMessage, type SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { SecurityPluginBackend, type PluginTransport } from "./plugin-backend.js";
import { SecurityAnalysisService } from "../application/security-service.js";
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
  const service = new SecurityAnalysisService({ storageRoot: root, host: {
    requestHost: (...args) => backend.requestHost(...args),
  } });
  backend = new SecurityPluginBackend(transport, {
    info: { id: "arkreverse.security-agent", version: SECURITY_AGENT_VERSION },
    methods: Object.fromEntries([...SECURITY_PLUGIN_METHODS, "runs.detach"].map(method => [method, async (payload: unknown) => {
      const request = payload as { input?: Record<string, unknown>; context?: SecurityProjectContext };
      return service.request(method, request?.input ?? {}, request?.context);
    }])),
    onShutdown: () => service.close(),
  });
  backend.start();
}
