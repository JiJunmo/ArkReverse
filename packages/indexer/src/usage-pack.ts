import type { BaselineUsageSite } from "./model.js";

export const USAGE_SITE_PACK_VERSION = 1 as const;

export function encodeUsageSites(input: readonly BaselineUsageSite[]): Buffer {
  const sites = [...input].sort((left, right) => left.pc - right.pc || left.operandIndex - right.operandIndex);
  const bytes: number[] = [USAGE_SITE_PACK_VERSION];
  appendVarint(bytes, sites.length);
  let previousPc = 0;
  for (const site of sites) {
    if (!Number.isSafeInteger(site.pc) || site.pc < previousPc) throw new Error("Usage-site PCs must be ordered non-negative integers");
    if (!Number.isSafeInteger(site.operandIndex) || site.operandIndex < -1) throw new Error("Invalid usage-site operand index");
    appendVarint(bytes, site.pc - previousPc); appendVarint(bytes, site.operandIndex + 1); previousPc = site.pc;
  }
  return Buffer.from(bytes);
}

export function decodeUsageSites(bytes: Uint8Array): readonly BaselineUsageSite[] {
  if (bytes.length === 0 || bytes[0] !== USAGE_SITE_PACK_VERSION) throw new Error("Unsupported usage-site pack version");
  const cursor = { value: 1 }; const count = readVarint(bytes, cursor); const sites: BaselineUsageSite[] = [];
  let pc = 0;
  for (let index = 0; index < count; index += 1) {
    pc += readVarint(bytes, cursor); sites.push({ pc, operandIndex: readVarint(bytes, cursor) - 1 });
  }
  if (cursor.value !== bytes.length) throw new Error("Usage-site pack has trailing bytes");
  return sites;
}

function appendVarint(output: number[], value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Varint value must be a non-negative safe integer");
  let remaining = value;
  do { const byte = remaining % 128; remaining = Math.floor(remaining / 128); output.push(byte | (remaining > 0 ? 0x80 : 0)); }
  while (remaining > 0);
}

function readVarint(bytes: Uint8Array, cursor: { value: number }): number {
  let value = 0; let multiplier = 1;
  for (let count = 0; count < 8; count += 1) {
    if (cursor.value >= bytes.length) throw new Error("Truncated usage-site varint");
    const byte = bytes[cursor.value++]!; value += (byte & 0x7f) * multiplier;
    if ((byte & 0x80) === 0) {
      if (!Number.isSafeInteger(value)) throw new Error("Usage-site varint exceeds the safe integer range");
      return value;
    }
    multiplier *= 128;
  }
  throw new Error("Usage-site varint is too long");
}
