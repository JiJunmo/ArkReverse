import { open } from "node:fs/promises";

const PANDA_MAGIC = Buffer.from([0x50, 0x41, 0x4e, 0x44, 0x41, 0x00, 0x00, 0x00]);
const HEADER_PREFIX_SIZE = 16;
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
  readonly code: "ABC_HEADER_INVALID" | "PROFILE_UNAVAILABLE";
  constructor(code: AbcHeaderError["code"], message: string) {
    super(`${code}: ${message}`); this.name = "AbcHeaderError"; this.code = code;
  }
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
