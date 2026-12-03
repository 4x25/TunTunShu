export const endpointTypes = [
  "openai_chat",
  "openai_responses",
  "claude_messages",
  "gemini_generate",
] as const;
export type EndpointType = (typeof endpointTypes)[number];

export type TestKind = "chat" | "vision" | "tool";

export interface TestToolCall {
  name: string;
  input: unknown;
}

export interface TestResult {
  endpointType: EndpointType;
  kind: TestKind;
  prompt: string;
  imageLabel?: string;
  reply: string;
  toolCalls: TestToolCall[];
  pass: boolean;
  reason: string;
  latencyMs: number;
  httpStatus?: number;
  error?: string;
}

export interface FingerprintSampleTiming {
  firstTextMs: number | null;
  tokensPerSecond: number | null;
  estimatedRate: boolean;
  latencyMs: number;
}

export interface FingerprintSampleProgress extends FingerprintSampleTiming {
  index: number;
  expectedCount: number;
  parsedNumbers: number;
  done: boolean;
  accepted?: boolean;
}

export interface FingerprintSampleResult extends FingerprintSampleTiming {
  index: number;
  expectedCount: number;
  parsedNumbers: number;
  usedNumbers: number;
  minimumNumbers: number;
  accepted: boolean;
  rawOutOfRangeCount: number;
  anomalous: boolean;
  capped: boolean;
  text: string;
  error?: string;
}

export const fingerprintSampleCount = 3;
export const fingerprintStreamType = "application/x-ndjson";
export type FingerprintEvent =
  | { type: "sample"; sample: FingerprintSampleProgress }
  | { type: "result"; result: FingerprintResult }
  | { type: "error"; message: string };

export interface FingerprintCandidateResult {
  model: string;
  displayName: string;
  family: string;
  familyName: string;
  probability: number | null;
  score: number;
}

export interface FingerprintResult {
  claimedModel: string;
  mappedModel: string | null;
  endpointType: EndpointType;
  decision: "prediction" | "partial" | "not_model" | "unscorable";
  prediction: string;
  predictionName: string;
  familyName: string;
  probability: number | null;
  rankingScore: number | null;
  usedOutputs: number;
  results: FingerprintCandidateResult[];
  samples: FingerprintSampleResult[];
  sequence: {
    autocorrelation: number;
    smallStepShare: number;
    modelLike: boolean;
  } | null;
  evidence: { label: string; reason: string };
  bankBuiltAt: string;
  bankModelCount: number;
  latencyMs: number;
  error?: string;
}
