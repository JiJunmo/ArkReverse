import { createHash } from "node:crypto";

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function digest(input: string | Uint8Array): string {
  return `sha256:${sha256Hex(input)}`;
}

export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson refuses non-finite numbers");
    return JSON.stringify(value);
  }
  if (type === "boolean") return value === true ? "true" : "false";
  if (type === "bigint") throw new TypeError("canonicalJson refuses bigint");
  if (type === "undefined" || type === "function" || type === "symbol") {
    throw new TypeError(`canonicalJson refuses ${type}`);
  }
  const object = value as object;
  if (seen.has(object)) throw new TypeError("canonicalJson refuses circular structures");
  seen.add(object);
  try {
    if (Array.isArray(object)) {
      return `[${object.map(entry => serialize(entry, seen)).join(",")}]`;
    }
    const record = object as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries = keys.map(key => `${JSON.stringify(key)}:${serialize(record[key], seen)}`);
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(object);
  }
}

export function digestOf(value: unknown): string {
  return digest(canonicalJson(value));
}
