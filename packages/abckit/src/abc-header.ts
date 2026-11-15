import { open, readFile } from "node:fs/promises";

const PANDA_MAGIC = Buffer.from([0x50, 0x41, 0x4e, 0x44, 0x41, 0x00, 0x00, 0x00]);
const HEADER_PREFIX_SIZE = 16;
const FULL_HEADER_SIZE = 60;
const FIRST_PAGE_BOUNDARY = 4096;
export const ABC_RUNTIME_MIN_VERSION = [0, 0, 0, 2] as const;
export const ABC_RUNTIME_MAX_VERSION = [24, 0, 0, 0] as const;
export const ABC_RUNTIME_INCOMPATIBLE_VERSIONS = ["11.0.0.0", "11.0.1.0"] as const;

export const OFFICIAL_DYNAMIC_ABC_EPOCHS = [
  { version: "9.0.0.0", apiMin: 9, apiMax: 10 },
  { version: "11.0.2.0", apiMin: 11, apiMax: 11 },
  { version: "12.0.6.0", apiMin: 12, apiMax: 17 },
  { version: "13.0.1.0", apiMin: 18, apiMax: 23 },
  { version: "24.0.0.0", apiMin: 24, apiMax: 24 },
] as const;

export interface AbcHeaderProbe {
  readonly magic: "PANDA";
  readonly version: readonly [number, number, number, number];
  readonly versionText: string;
}

export interface AbcCompatibility {
  readonly runtime: "compatible" | "too_old" | "too_new" | "explicitly_incompatible";
  readonly epoch: typeof OFFICIAL_DYNAMIC_ABC_EPOCHS[number] | null;
  readonly registeredAnalysisProfileId: string | null;
}

export class AbcHeaderError extends Error {
  readonly code: "ABC_HEADER_INVALID" | "PROFILE_UNAVAILABLE" | "ABC_ENCRYPTED";
  constructor(code: AbcHeaderError["code"], message: string) {
    super(`${code}: ${message}`); this.name = "AbcHeaderError"; this.code = code;
  }
}

export type AbcEncryptionStatus =
  | "clean"
  | "encrypted_lossless_recoverable"
  | "encrypted_partial_structural"
  | "fully_encrypted";

export interface AbcEncryptionProbe {
  readonly encrypted: boolean;
  readonly status: AbcEncryptionStatus;
  readonly totalClasses: number;
  readonly encryptedClassSlots: number;
  readonly indexSectionOff: number;
}

export function probeAbcHeader(bytes: Uint8Array): AbcHeaderProbe {
  if (bytes.byteLength < HEADER_PREFIX_SIZE) throw new AbcHeaderError("ABC_HEADER_INVALID",
    `ABC header requires at least ${HEADER_PREFIX_SIZE} bytes; received ${bytes.byteLength}.`);
  const prefix = Buffer.from(bytes.buffer, bytes.byteOffset, HEADER_PREFIX_SIZE);
  if (!prefix.subarray(0, PANDA_MAGIC.length).equals(PANDA_MAGIC))
    throw new AbcHeaderError("ABC_HEADER_INVALID", "File does not start with the PANDA ABC magic.");
  const version = [prefix[12]!, prefix[13]!, prefix[14]!, prefix[15]!] as const;
  return { magic: "PANDA", version, versionText: version.join(".") };
}

export async function readAbcHeader(path: string): Promise<AbcHeaderProbe> {
  const handle = await open(path, "r");
  try {
    const bytes = Buffer.alloc(HEADER_PREFIX_SIZE); const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return probeAbcHeader(bytes.subarray(0, bytesRead));
  } finally { await handle.close(); }
}

export function classifyAbcCompatibility(header: AbcHeaderProbe,
                                         registeredProfiles: Readonly<Record<string, string>> =
                                           { "12.0.6.0": "openharmony-7.0-release-p0-abc12",
                                             "13.0.1.0": "openharmony-7.0-release-p0-abc13",
                                             "24.0.0.0": "openharmony-7.0-release-p0" }): AbcCompatibility {
  const runtime = ABC_RUNTIME_INCOMPATIBLE_VERSIONS.some((item) => item === header.versionText)
    ? "explicitly_incompatible" as const
    : compareVersion(header.version, ABC_RUNTIME_MIN_VERSION) < 0 ? "too_old" as const
    : compareVersion(header.version, ABC_RUNTIME_MAX_VERSION) > 0 ? "too_new" as const
    : "compatible" as const;
  return { runtime, epoch: OFFICIAL_DYNAMIC_ABC_EPOCHS.find((item) => item.version === header.versionText) ?? null,
    registeredAnalysisProfileId: registeredProfiles[header.versionText] ?? null };
}

export function requireAbcProfile(header: AbcHeaderProbe, profileId: string, isaVersion: string): void {
  if (header.versionText !== isaVersion) {
    const compatibility = classifyAbcCompatibility(header, { [isaVersion]: profileId });
    const runtimeText = compatibility.runtime === "compatible"
      ? `is inside the official runtime compatibility range ${ABC_RUNTIME_MIN_VERSION.join(".")}..${ABC_RUNTIME_MAX_VERSION.join(".")}`
      : `has runtime compatibility status ${compatibility.runtime}`;
    throw new AbcHeaderError("PROFILE_UNAVAILABLE", `ABC ${header.versionText} ${runtimeText}, but no matching ` +
      `decoder/semantics analysis profile is registered; active profile ${profileId} is for epoch ${isaVersion}.`);
  }
}

function compareVersion(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 4; index++) {
    const difference = left[index]! - right[index]!; if (difference !== 0) return difference;
  }
  return 0;
}

function hasValidClassDescriptorAt(buffer: Buffer, offset: number): boolean {
  if (offset < FULL_HEADER_SIZE || offset >= buffer.length - 2) return false;
  let pos = offset;
  let shift = 0;
  let utf16Len = 0;
  while (pos < buffer.length && shift <= 28) {
    const byte = buffer[pos++]!;
    utf16Len |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  if (pos >= buffer.length || utf16Len === 0 || utf16Len > 16384) return false;
  const firstChar = buffer[pos]!;
  if (firstChar !== 0x4c && firstChar !== 0x5f) return false;
  const maxEnd = Math.min(buffer.length, pos + utf16Len * 3 + 4);
  const zeroPos = buffer.indexOf(0, pos);
  return zeroPos !== -1 && zeroPos < maxEnd;
}

export function inspectAbcEncryption(bytes: Uint8Array): AbcEncryptionProbe {
  const buffer = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.length < FULL_HEADER_SIZE || !buffer.subarray(0, PANDA_MAGIC.length).equals(PANDA_MAGIC)) {
    return { encrypted: false, status: "clean", totalClasses: 0, encryptedClassSlots: 0, indexSectionOff: 0 };
  }
  const fileSize = buffer.readUInt32LE(16);
  const numClasses = buffer.readUInt32LE(28);
  const classIdxOff = buffer.readUInt32LE(32);
  const numIndexes = buffer.readUInt32LE(52);
  const indexSectionOff = buffer.readUInt32LE(56);

  if (
    numClasses === 0 ||
    fileSize !== buffer.length ||
    classIdxOff < FULL_HEADER_SIZE ||
    classIdxOff + numClasses * 4 > buffer.length
  ) {
    return { encrypted: false, status: "clean", totalClasses: numClasses, encryptedClassSlots: 0, indexSectionOff };
  }

  let invalidBefore4096 = 0;
  let totalBefore4096 = 0;
  let invalidAfter4096 = 0;
  let totalAfter4096 = 0;

  for (let i = 0; i < numClasses; i++) {
    const entryByteOff = classIdxOff + i * 4;
    const targetOff = buffer.readUInt32LE(entryByteOff);
    const validTarget =
      targetOff >= FULL_HEADER_SIZE &&
      targetOff < fileSize &&
      (targetOff < FIRST_PAGE_BOUNDARY || hasValidClassDescriptorAt(buffer, targetOff));

    if (entryByteOff < FIRST_PAGE_BOUNDARY) {
      totalBefore4096++;
      if (!validTarget) invalidBefore4096++;
    } else {
      totalAfter4096++;
      if (!validTarget) invalidAfter4096++;
    }
  }

  if (invalidBefore4096 === 0 && invalidAfter4096 === 0) {
    return { encrypted: false, status: "clean", totalClasses: numClasses, encryptedClassSlots: 0, indexSectionOff };
  }

  if (
    indexSectionOff >= FIRST_PAGE_BOUNDARY &&
    indexSectionOff + numIndexes * 40 <= fileSize &&
    totalAfter4096 > 0 &&
    invalidAfter4096 === 0
  ) {
    return {
      encrypted: true,
      status: "encrypted_lossless_recoverable",
      totalClasses: numClasses,
      encryptedClassSlots: totalBefore4096,
      indexSectionOff,
    };
  }

  if (indexSectionOff < FIRST_PAGE_BOUNDARY && invalidBefore4096 > 0) {
    return {
      encrypted: true,
      status: "encrypted_partial_structural",
      totalClasses: numClasses,
      encryptedClassSlots: totalBefore4096,
      indexSectionOff,
    };
  }

  return {
    encrypted: true,
    status: "fully_encrypted",
    totalClasses: numClasses,
    encryptedClassSlots: invalidBefore4096 + invalidAfter4096,
    indexSectionOff,
  };
}

export function assertAbcNotEncrypted(bytes: Uint8Array, occurrencePath = "modules.abc"): void {
  const probe = inspectAbcEncryption(bytes);
  if (!probe.encrypted) return;
  if (probe.status === "encrypted_lossless_recoverable") {
    throw new AbcHeaderError(
      "ABC_ENCRYPTED",
      `检测到应用字节码已加密（${occurrencePath}：首页面 [60..4096) 加密，共 ${probe.encryptedClassSlots} 个类索引受影响，可通过 ArkAbcDoctor 无损还原），已停止逆向分析。`,
    );
  }
  if (probe.status === "encrypted_partial_structural") {
    throw new AbcHeaderError(
      "ABC_ENCRYPTED",
      `检测到应用字节码已加密（${occurrencePath}：首页面 [60..4096) 加密，且索引区位于加密页内），已停止逆向分析。`,
    );
  }
  throw new AbcHeaderError(
    "ABC_ENCRYPTED",
    `检测到应用字节码已加密（${occurrencePath}），已停止逆向分析。`,
  );
}

export async function assertAbcFileNotEncrypted(path: string, occurrencePath = "modules.abc"): Promise<void> {
  const bytes = await readFile(path);
  assertAbcNotEncrypted(bytes, occurrencePath);
}
