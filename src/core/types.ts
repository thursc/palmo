export interface PalmoErrorEnvelope {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export class PalmoError extends Error implements PalmoErrorEnvelope {
  readonly code: string;
  readonly retryable: boolean;

  constructor(envelope: PalmoErrorEnvelope) {
    super(envelope.message);
    this.name = "PalmoError";
    this.code = envelope.code;
    this.retryable = envelope.retryable;
  }

  toJSON(): PalmoErrorEnvelope {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
    };
  }
}
