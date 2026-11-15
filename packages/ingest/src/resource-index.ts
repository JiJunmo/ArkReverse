import type { ResourceEntryV1, ResourceIndexV1, ResourceQualifierV1, ResourceValueV1 } from "@arkreverse/protocol";

// Layout and enum values: OpenHarmony global_resource_management res_desc.h / res_common.h,
// hap_parser_v1.cpp and hap_parser_v2.cpp. See docs/ARCHITECTURE.zh-CN.md for the current package/resource boundary.
const TYPES = ["values", "animation", "drawable", "layout", "menu", "mipmap", "raw", "xml", "integer", "string",
  "strarray", "intarray", "boolean", "dimen", "color", "id", "theme", "plural", "float", "media", "profile", "svg", "pattern", "symbol"];
const SCALARS = new Set([8, 9, 12, 13, 14, 18, 19, 20, 21, 23]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
type MutableEntry = Omit<ResourceEntryV1, "values"> & { values: ResourceValueV1[] };

export function parseResourceIndex(bytes: Buffer): ResourceIndexV1 {
  const version = bytes.subarray(0, Math.min(128, bytes.length)).toString("ascii").split("\0")[0]!;
  const format = /^RestoolV2 /.test(version) ? "restool-v2" : /^Restool(?:V1)? /.test(version) ? "restool-v1" : "unknown";
  if (format === "unknown") return { format, version, status: "unsupported", entries: [], diagnostics: ["Unverified resource index version"] };
  try {
    if (bytes.length > 16 * 1024 * 1024) throw new Error("Resource index exceeds 16 MiB budget");
    const check = (position: number, length: number, end = bytes.length) => {
      if (!Number.isSafeInteger(position) || !Number.isSafeInteger(length) || position < 0 || length < 0 || position + length > end)
        throw new Error(`Resource index range is invalid at ${position}+${length}`);
    };
    const u32 = (position: number) => { check(position, 4); return bytes.readUInt32LE(position); };
    const tag = (position: number, expected: string) => { check(position, 4); if (bytes.toString("ascii", position, position + 4) !== expected) throw new Error(`Expected ${expected} at ${position}`); };
    check(0, format === "restool-v2" ? 140 : 136);
    if (u32(128) !== bytes.length) throw new Error("Resource index declared size differs");
    const keyCount = u32(132); if (keyCount > 65536) throw new Error("Resource qualifier count exceeds budget");
    const keys = new Map<number, ResourceQualifierV1[]>(); const keyOffsets: { offset: number; qualifiers: ResourceQualifierV1[] }[] = [];
    let position = format === "restool-v2" ? 140 : 136;
    for (let key = 0; key < keyCount; key++) {
      tag(position, "KEYS"); const offset = u32(position + 4); const count = u32(position + 8); position += 12;
      if (count > 32) throw new Error("Resource qualifier parameter count exceeds budget");
      const qualifiers: ResourceQualifierV1[] = [];
      for (let index = 0; index < count; index++) {
        const type = u32(position), value = u32(position + 4); position += 8;
        qualifiers.push({ type, value, label: qualifierLabel(type, value) });
      }
      if (format === "restool-v2") { if (keys.has(offset)) throw new Error("Duplicate resource config ID"); keys.set(offset, qualifiers); }
      else keyOffsets.push({ offset, qualifiers });
    }
    const entries = new Map<number, MutableEntry>(); let variants = 0, decodedBytes = 0;
    const decode = (start: number, end: number) => {
      decodedBytes += end - start;
      if (decodedBytes > 32 * 1024 * 1024) throw new Error("Decoded resource text exceeds 32 MiB budget");
      return decoder.decode(bytes.subarray(start, end));
    };
    const scalar = (offset: number, type: number, qualifiers: ResourceQualifierV1[], v1 = false): ResourceValueV1 => {
      check(offset, 2); const length = bytes.readUInt16LE(offset); check(offset + 2, length);
      if (!SCALARS.has(type)) return { qualifiers, value: null, rawOffset: offset, byteLength: length + 2, status: "unsupported" };
      if (v1 && (length === 0 || bytes[offset + 1 + length] !== 0)) throw new Error("Missing terminated resource string");
      const value = decode(offset + 2, offset + 2 + length - (v1 ? 1 : 0));
      return { qualifiers, value, rawOffset: offset, byteLength: length + 2, status: "decoded" };
    };
    const add = (id: number, type: number, name: string, values: ResourceValueV1[]) => {
      variants += values.length;
      if ((!entries.has(id) && entries.size >= 100_000) || variants > 500_000 || name.length === 0) throw new Error("Resource entry budget exceeded or empty name");
      const prior = entries.get(id);
      if (prior !== undefined && (prior.typeCode !== type || prior.name !== name)) throw new Error("Inconsistent resource identity");
      if (prior !== undefined) { for (const value of values) prior.values.push(value); }
      else entries.set(id, { id, hexId: `0x${id.toString(16).padStart(8, "0")}`, type: TYPES[type] ?? `unknown-${type}`, typeCode: type, name, values });
    };
    if (format === "restool-v1") {
      for (const key of keyOffsets) {
        tag(key.offset, "IDSS"); const count = u32(key.offset + 4); check(key.offset + 8, count * 8);
        if (count > 100_000) throw new Error("Resource ID count exceeds budget");
        for (let i = 0; i < count; i++) {
          const id = u32(key.offset + 8 + i * 8), offset = u32(key.offset + 12 + i * 8);
          // V1 size excludes the four-byte size field itself (official restool output).
          const length = u32(offset) + 4, type = u32(offset + 4); check(offset, length);
          if (u32(offset + 8) !== id || length < 16) throw new Error("Invalid resource item identity");
          const value = scalar(offset + 12, type, key.qualifiers, true);
          const nameOffset = offset + 12 + value.byteLength; check(nameOffset, 2);
          const nameSize = bytes.readUInt16LE(nameOffset); check(nameOffset + 2, nameSize, offset + length);
          if (nameSize === 0 || bytes[nameOffset + 1 + nameSize] !== 0) throw new Error("Invalid resource item name");
          if (nameOffset + 2 + nameSize !== offset + length) throw new Error("Resource item length differs");
          add(id, type, decode(nameOffset + 2, nameOffset + 1 + nameSize), [value]);
        }
      }
    } else {
      const dataOffset = u32(136); tag(dataOffset, "DATA"); const dataEnd = dataOffset + u32(dataOffset + 4);
      check(dataOffset, u32(dataOffset + 4)); tag(position, "IDSS");
      const idsEnd = position + u32(position + 4), typeCount = u32(position + 8), totalIds = u32(position + 12); position += 16;
      if (idsEnd !== dataOffset || typeCount > 64 || totalIds > 100_000 || u32(dataOffset + 8) !== totalIds) throw new Error("Invalid resource ID/data sections");
      let found = 0;
      for (let t = 0; t < typeCount; t++) {
        const start = position, type = u32(position), end = start + u32(position + 4), count = u32(position + 8); position += 12;
        check(start, end - start, idsEnd); if (count > totalIds) throw new Error("Invalid resource type count");
        for (let i = 0; i < count; i++) {
          const id = u32(position), offset = u32(position + 4), nameLength = u32(position + 8); position += 12;
          check(position, nameLength, end); const name = decode(position, position + nameLength); position += nameLength;
          check(offset, 12, dataEnd); const valueCount = u32(offset + 8);
          if (offset < dataOffset + 12 || u32(offset) !== id || u32(offset + 4) !== 12 + valueCount * 8 || valueCount > 65536)
            throw new Error("Invalid resource value header");
          check(offset + 12, valueCount * 8, dataEnd); const values: ResourceValueV1[] = [];
          for (let j = 0; j < valueCount; j++) {
            const config = keys.get(u32(offset + 12 + j * 8)), valueOffset = u32(offset + 16 + j * 8);
            if (config === undefined || valueOffset < dataEnd) throw new Error("Invalid resource config or value offset");
            values.push(scalar(valueOffset, type, config));
          }
          if (entries.has(id)) throw new Error("Duplicate resource ID"); add(id, type, name, values); found++;
        }
        if (position !== end) throw new Error("Resource type section length differs");
      }
      if (position !== idsEnd || found !== totalIds) throw new Error("Resource ID section length/count differs");
    }
    const unsupported = [...new Set([...entries.values()].filter(entry => entry.values.some(value => value.status === "unsupported")).map(entry => entry.type))];
    return { format, version, status: "decoded", entries: [...entries.values()].sort((a,b) => a.id - b.id),
      diagnostics: unsupported.length ? [`Values not decoded for resource types: ${unsupported.join(", ")}; names, IDs and raw offsets retained`] : [] };
  } catch (error) { return { format, version, status: "invalid", entries: [], diagnostics: [error instanceof Error ? error.message : String(error)] }; }
}

function qualifierLabel(type: number, value: number): string {
  if (type === 0 || type === 1 || type === 5) {
    const text = [24, 16, 8, 0].map(shift => (value >>> shift) & 255).filter(n => n !== 0);
    if (text.every(n => n >= 32 && n < 127)) return `${type === 0 ? "language" : type === 1 ? "region" : "script"}:${String.fromCharCode(...text)}`;
  }
  if (type === 2) return `density:${value}`;
  if (type === 6) return value === 0 ? "dark" : value === 1 ? "light" : `color-mode:${value}`;
  return `${({3:"direction",4:"device",7:"mcc",8:"mnc",10:"input-device"} as Record<number,string>)[type] ?? `key-${type}`}:${value}`;
}
