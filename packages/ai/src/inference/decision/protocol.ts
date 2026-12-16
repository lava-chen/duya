/** Text-only, finite-choice decisions. A result carries no authority to execute an action. */
export interface DecisionRequest {
  readonly input: string;
  readonly question: {
    readonly name: string;
    readonly instructions: string;
    readonly choices: readonly DecisionChoice[];
  };
}

export interface DecisionChoice {
  readonly value: string;
  readonly description?: string;
}

export interface DecisionProbability {
  readonly value: string;
  readonly probability: number;
}

export type DecisionResult =
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly confidence: number;
      readonly probabilities: readonly DecisionProbability[];
    }
  | { readonly type: "unknown"; readonly reason: "refused" | "invalid_response" };

export type DecisionErrorCode =
  | "invalid_request"
  | "invalid_credentials"
  | "cancelled"
  | "timeout"
  | "transport"
  | "upstream";

const messages: Record<DecisionErrorCode, string> = {
  invalid_request: "Invalid decision request.",
  invalid_credentials: "Decision API credentials are missing or invalid.",
  cancelled: "Decision request cancelled.",
  timeout: "Decision request timed out.",
  transport: "Decision API transport failed.",
  upstream: "Decision API rejected the request.",
};

/** Does not carry provider messages, request content, or credentials. */
export class DecisionError extends Error {
  constructor(readonly code: DecisionErrorCode) {
    super(messages[code]);
    this.name = "DecisionError";
  }
}
