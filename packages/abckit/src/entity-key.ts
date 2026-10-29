import { createHash } from "node:crypto";

export type StableEntityKind = "module" | "module-record" | "class" | "function" | "field" | "string" | "literal-array";

export interface EntityKeyInput {
  readonly artifactId: string;
  readonly formatNamespace: string;
  readonly entityKind: StableEntityKind;
  readonly rawEntityId: string;
}

const domain = Buffer.from("arkreverse.entity-key.v1\0", "utf8");

export function createEntityKey(input: EntityKeyInput): string {
  const hash = createHash("sha256");
  hash.update(domain);
  appendField(hash, "artifactId", input.artifactId);
  appendField(hash, "formatNamespace", input.formatNamespace);
  appendField(hash, "entityKind", input.entityKind);
  appendField(hash, "rawEntityId", canonicalDecimal(input.rawEntityId));
  return `sha256:${hash.digest("hex")}`;
}

function appendField(hash: ReturnType<typeof createHash>, name: string, value: string): void {
  const nameBytes = Buffer.from(name, "utf8");
  const valueBytes = Buffer.from(value, "utf8");
  hash.update(u32be(nameBytes.length));
  hash.update(nameBytes);
  hash.update(u32be(valueBytes.length));
  hash.update(valueBytes);
}

function u32be(value: number): Buffer {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function canonicalDecimal(value: string): string {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Invalid raw entity id ${value}`);
  return value;
}
