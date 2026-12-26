export interface PalmoErrorEnvelope {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  /** Structured, privacy-safe metadata. Never screen text, typed input, or device serials. */
  readonly details?: Readonly<Record<string, unknown>>;
}

export class PalmoError extends Error implements PalmoErrorEnvelope {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(envelope: PalmoErrorEnvelope) {
    super(envelope.message);
    this.name = "PalmoError";
    this.code = envelope.code;
    this.retryable = envelope.retryable;
    if (envelope.details !== undefined) {
      this.details = envelope.details;
    }
  }

  toJSON(): PalmoErrorEnvelope {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}
