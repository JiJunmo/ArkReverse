export class ResultContractError extends Error {
  readonly code = "INVALID_RESULT_CONTRACT" as const;
}

export function contract(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ResultContractError(message);
}

export function object(value: unknown, field: string): Record<string, unknown> {
  contract(typeof value === "object" && value !== null && !Array.isArray(value), `${field} must be an object`);
  return value as Record<string, unknown>;
}

export function text(value: unknown, field: string): asserts value is string {
  contract(typeof value === "string" && value.length > 0, `${field} must be non-empty text`);
}

export function count(value: unknown, field: string): asserts value is number {
  contract(typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    `${field} must be a non-negative safe integer`);
}

export function member<T extends string>(value: unknown, values: readonly T[], field: string): asserts value is T {
  contract(typeof value === "string" && values.includes(value as T), `${field} must be one of ${values.join(", ")}`);
}
