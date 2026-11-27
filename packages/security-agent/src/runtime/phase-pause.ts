export interface PhaseLocation {
  readonly taskId: string;
  readonly componentTaskId: string;
  readonly phase: "discover" | "trace" | "verify";
  readonly roundNo?: number;
  readonly batchNo?: number;
  readonly batchCount?: number;
}

export interface PhaseProgress extends PhaseLocation {
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly outcome: "running" | "returned" | "failed" | "paused" | "interrupted";
}

export class ProviderConnectionLost extends Error {
  constructor() { super("模型连接已中断"); }
}

export function modelTransportError(error: unknown): unknown {
  if (!(error instanceof Error) || error instanceof ProviderConnectionLost) return error;
  const cause = error.cause as { code?: string } | undefined;
  if (/^APIConnection(?:Timeout)?Error$/.test(error.name) || /^(connection error\.?|fetch failed|network error\.?)$/i.test(error.message)
    || ["ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(cause?.code ?? "")) {
    return new ProviderConnectionLost();
  }
  return error;
}

export class PhasePause extends Error {
  constructor(readonly reason: "provider-connection", readonly location: PhaseLocation) {
    const phase = { discover: "发现", trace: "追踪", verify: "验证" }[location.phase];
    const position = location.roundNo === undefined ? phase
      : `第 ${location.roundNo} 轮${phase}${location.batchCount ? `第 ${location.batchNo}/${location.batchCount} 批` : ""}`;
    super(`${position}因模型连接中断暂停，已保存此前的进度。`);
  }
}

export async function runTrackedPhase<T>(
  controller: AbortController,
  location: PhaseLocation,
  persist: (progress: PhaseProgress) => void,
  work: () => Promise<T>,
): Promise<T> {
  const signal = controller.signal;
  signal.throwIfAborted();
  const progress = { ...location, startedAt: new Date().toISOString() };
  persist({ ...progress, outcome: "running" });
  let outcome: PhaseProgress["outcome"] = "failed";
  try {
    const result = await work();
    signal.throwIfAborted();
    outcome = "returned";
    return result;
  } catch (error) {
    if (!signal.aborted && error instanceof ProviderConnectionLost) controller.abort(new PhasePause("provider-connection", location));
    if (signal.aborted) {
      outcome = signal.reason instanceof PhasePause ? "paused" : "interrupted";
      throw signal.reason;
    }
    throw error;
  } finally {
    persist({ ...progress, outcome, finishedAt: new Date().toISOString() });
  }
}
