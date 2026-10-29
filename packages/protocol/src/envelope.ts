export const PROTOCOL_VERSION = "1.0" as const;

export interface RequestEnvelope {
  readonly protocol: typeof PROTOCOL_VERSION;
  readonly kind: "request";
  readonly requestId: string;
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface ProtocolError {
  readonly code: string;
  readonly message: string;
}

export interface ResponseEnvelope {
  readonly protocol: typeof PROTOCOL_VERSION;
  readonly kind: "response";
  readonly requestId: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: ProtocolError;
}

export type Envelope = RequestEnvelope | ResponseEnvelope;

