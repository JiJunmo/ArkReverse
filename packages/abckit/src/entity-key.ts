import { createHash } from "node:crypto";

export type StableEntityKind = "module" | "module-record" | "class" | "function" | "field" | "string" | "literal-array";

export interface EntityKeyInput {
  readonly artifactId: string;
  readonly formatNamespace: string;
  readonly entityKind: StableEntityKind;
  readonly rawEntityId: string;
}

const domain = Buffer.from("arkreverse.entity-key.v1\0", "utf8");
const rawEntityIdFieldHeader = encodeFieldHeader("rawEntityId");
const MAX_SCOPE_CACHE_ENTRIES = 250_000;
const MAX_SCOPES = 16;

interface ScopedKindCache {
  readonly prefix: Buffer;
  readonly values: Map<string, string>;
}

const scopeCaches = new Map<string, Map<StableEntityKind, ScopedKindCache>>();

export function createEntityKey(input: EntityKeyInput): string {
  const id = canonicalDecimal(input.rawEntityId);
  const scopeKey = `${input.artifactId}\0${input.formatNamespace}`;
  let kinds = scopeCaches.get(scopeKey);
  if (kinds === undefined) {
    if (scopeCaches.size >= MAX_SCOPES) {
      const oldest = scopeCaches.keys().next().value;
      if (oldest !== undefined) scopeCaches.delete(oldest);
    }
    kinds = new Map();
    scopeCaches.set(scopeKey, kinds);
  }
  let kindCache = kinds.get(input.entityKind);
  if (kindCache === undefined) {
    kindCache = {
      prefix: Buffer.concat([
        domain,
        encodeField("artifactId", input.artifactId),
        encodeField("formatNamespace", input.formatNamespace),
        encodeField("entityKind", input.entityKind),
        rawEntityIdFieldHeader,
      ]),
      values: new Map(),
    };
    kinds.set(input.entityKind, kindCache);
  }
  const hit = kindCache.values.get(id);
  if (hit !== undefined) return hit;

  const idLength = id.length;
  const tail = Buffer.allocUnsafe(4 + idLength);
  tail.writeUInt32BE(idLength, 0);
  tail.write(id, 4, idLength, "ascii");
  const digest = `sha256:${createHash("sha256").update(kindCache.prefix).update(tail).digest("hex")}`;
  if (kindCache.values.size >= MAX_SCOPE_CACHE_ENTRIES) kindCache.values.clear();
  kindCache.values.set(id, digest);
  return digest;
}

function encodeFieldHeader(name: string): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const header = Buffer.allocUnsafe(4 + nameBytes.length);
  header.writeUInt32BE(nameBytes.length, 0);
  nameBytes.copy(header, 4);
  return header;
}

function encodeField(name: string, value: string): Buffer {
  const header = encodeFieldHeader(name);
  const valueBytes = Buffer.from(value, "utf8");
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(valueBytes.length, 0);
  return Buffer.concat([header, len, valueBytes]);
}

function canonicalDecimal(value: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Invalid raw entity id ${value}`);
  return value;
}
