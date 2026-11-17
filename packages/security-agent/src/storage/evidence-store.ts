import { createHash } from "node:crypto";
import { PluginError } from "@arkreverse/plugin-sdk";

export const EVIDENCE_ORIGINS = ["config", "source", "disassembly", "cfg", "index", "device"] as const;
export type EvidenceOrigin = (typeof EVIDENCE_ORIGINS)[number];

export const EVIDENCE_QUALITIES = ["exact", "candidate", "unknown"] as const;
export type EvidenceQuality = (typeof EVIDENCE_QUALITIES)[number];

export interface EvidenceDescriptor {
  readonly evidenceId: string;
  readonly hash: string;
  readonly origin: EvidenceOrigin;
  readonly locator: string;
  readonly mime: string;
  readonly bytes: number;
  readonly quality: EvidenceQuality;
  readonly tool: string;
  readonly argsHash: string;
  readonly producer: string;
  readonly fetchedAt: string;
}

export interface PutEvidenceInput {
  readonly content: string | Uint8Array;
  readonly origin: EvidenceOrigin;
  readonly locator: string;
  readonly mime: string;
  readonly quality: EvidenceQuality;
  readonly tool: string;
  readonly argsHash: string;
  readonly producer: string;
}

export interface EvidenceRead {
  readonly descriptor: EvidenceDescriptor;
  readonly text: string;
  readonly offset: number;
  readonly bytes: number;
  readonly truncated: boolean;
}

export class EvidenceStore {
  readonly #blobs = new Map<string, Uint8Array>();
  readonly #evidence = new Map<string, EvidenceDescriptor>();

  put(input: PutEvidenceInput): EvidenceDescriptor {
    const bytes = typeof input.content === "string"
      ? new TextEncoder().encode(input.content)
      : input.content;
    const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const identity = createHash("sha256")
      .update(`${input.origin}\u0000${input.locator}\u0000${hash}`)
      .digest("hex");
    const evidenceId = `evidence:${identity}`;
    const existing = this.#evidence.get(evidenceId);
    if (existing !== undefined) return existing;
    const descriptor: EvidenceDescriptor = {
      evidenceId,
      hash,
      origin: input.origin,
      locator: input.locator,
      mime: input.mime,
      bytes: bytes.byteLength,
      quality: input.quality,
      tool: input.tool,
      argsHash: input.argsHash,
      producer: input.producer,
      fetchedAt: new Date().toISOString(),
    };
    this.#blobs.set(hash, bytes);
    this.#evidence.set(evidenceId, descriptor);
    return descriptor;
  }

  read(evidenceId: string, range: { readonly offset?: number; readonly limit?: number } = {}): EvidenceRead {
    const descriptor = this.stat(evidenceId);
    const bytes = this.#blobs.get(descriptor.hash);
    if (bytes === undefined) {
      throw new PluginError("STORAGE_UNAVAILABLE", `Evidence blob ${descriptor.hash} is missing`, { details: { evidenceId } });
    }
    const offset = Math.max(0, Math.min(range.offset ?? 0, bytes.byteLength));
    const limit = Math.max(1, range.limit ?? 32 * 1024);
    const end = Math.min(bytes.byteLength, offset + limit);
    return {
      descriptor,
      text: new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(offset, end)),
      offset,
      bytes: end - offset,
      truncated: end < bytes.byteLength,
    };
  }

  stat(evidenceId: string): EvidenceDescriptor {
    const descriptor = this.#evidence.get(evidenceId);
    if (descriptor === undefined) {
      throw new PluginError("INVALID_ARGUMENT", `Unknown evidence ${evidenceId}`, { details: { evidenceId } });
    }
    return descriptor;
  }

  list(): EvidenceDescriptor[] {
    return [...this.#evidence.values()];
  }

  get blobCount(): number {
    return this.#blobs.size;
  }
}
