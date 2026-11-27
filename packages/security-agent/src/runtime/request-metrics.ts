export interface ModelRequestMeasurement {
  readonly kind: "analysis" | "summary";
  readonly state: string;
  readonly estimatedTokens: number;
  readonly providerTokens: number | null;
  readonly requestBytes: number | null;
  readonly elapsedMs: number | null;
}

function distribution(values: readonly (number | null)[]) {
  const samples = values
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const count = samples.length;
  if (!count) return { count, median: null, p95: null, total: null };
  const middle = Math.floor(count / 2);
  const median = count % 2 === 0 ? (samples[middle - 1]! + samples[middle]!) / 2 : samples[middle]!;
  return { count, median, p95: samples[Math.ceil(count * 0.95) - 1]!, total: samples.reduce((sum, value) => sum + value, 0) };
}

export function modelRequestMetrics(requests: readonly ModelRequestMeasurement[]) {
  return (["analysis", "summary"] as const).map(kind => {
    const group = requests.filter(request => request.kind === kind);
    const sent = group.filter(request => request.state !== "skipped");
    return {
      kind,
      sent: sent.length,
      complete: sent.filter(request => request.state === "complete").length,
      skipped: group.filter(request => request.state === "skipped").length,
      estimatedTokens: distribution(sent.map(request => request.estimatedTokens)),
      providerTokens: distribution(sent.map(request => request.providerTokens)),
      auditBytes: distribution(sent.map(request => request.requestBytes)),
      elapsedMs: distribution(sent.map(request => request.elapsedMs)),
    };
  });
}
