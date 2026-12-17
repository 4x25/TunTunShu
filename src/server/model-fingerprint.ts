// 上游模型指纹验证。
//
// 让模型按 3 个随机挑战各写 292–332 个 1–355 的整数,解析数字后用随仓库发布的
// 参考库做闭集排名。算法与数据来自 Ikaleio/lm-detector (MIT)。
//
// 结果只是“参考库内最接近的候选”,不是模型身份证明;库外模型也会得到候选。

import { analyzeFingerprint } from "./fingerprint/analyze.ts";
import { generateChallenges } from "./fingerprint/challenges.ts";
import { parseNumbers } from "./fingerprint/core.ts";
import {
  finishReasonError,
  inspectSample,
  redactSecret,
  type SampleInspection,
} from "./fingerprint/sample.ts";
import { loadFingerprintData } from "./fingerprint/data.ts";
import type {
  Analysis,
  Challenge,
  FingerprintBank,
} from "./fingerprint/types.ts";
import {
  fingerprintSampleCount,
  type FingerprintResult,
  type FingerprintSampleProgress,
  type FingerprintSampleTiming,
} from "../shared/model-diagnostics.ts";
import type { ModelTarget } from "./model-target.ts";
import {
  buildModel,
  describeError,
  resolveUpstreamTimeoutMs,
  streamDiagnostic,
} from "./model-test.ts";

/** 指纹采样比单次对话大得多,给一个不低于 120s 的下限。 */
const MIN_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 8192;
/** 防止模型输出异常长文本拖垮边缘实例。 */
const MAX_SAMPLE_CHARS = 200_000;
/** 返回给浏览器的单条采样原文上限。 */
const MAX_RETURNED_SAMPLE_CHARS = 8_000;
const RETURNED_CANDIDATES = 10;

type Model = ReturnType<typeof buildModel>;

interface RawSample {
  text: string;
  capped: boolean;
  latencyMs: number;
  outputTokens?: number;
  error?: string;
}

interface EvaluatedSample extends SampleInspection, FingerprintSampleTiming {
  index: number;
  expectedCount: number;
  text: string;
  error?: string;
}

function errorText(error: unknown, secret: string): string {
  return describeError(error, secret).message;
}

/** 流式采样，收到足够多的完整整数后主动停止生成。 */
async function sampleWithStream(
  model: Model,
  challenge: Challenge,
  timeoutMs: number,
  apiKey: string,
  signal: AbortSignal,
  onText?: (text: string) => void,
): Promise<RawSample> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const abortSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(timeoutMs)]);
  let capped = false;
  let text = "";
  let checkedAt = 0;
  let outputTokens: number | undefined;
  let error: string | undefined;

  try {
    const step = await streamDiagnostic(model, challenge, {
      signal: abortSignal,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      onText(delta) {
        if (abortSignal.aborted) return;
        text += delta;
        onText?.(text);
        if (text.length > MAX_SAMPLE_CHARS) {
          controller.abort(new Error("输出过长"));
          return;
        }
        if (text.length - checkedAt < 256) return;
        checkedAt = text.length;
        if (parseNumbers(text.replace(/\d+$/, "")).length >= challenge.expected_count) {
          capped = true;
          controller.abort();
        }
      },
    });
    error = finishReasonError(step.finishReason);
    if (!error) outputTokens = step.usage.outputTokenDetails.textTokens ?? step.usage.outputTokens;
  } catch (cause) {
    if (!capped) error = errorText(abortSignal.reason ?? cause, apiKey);
  }
  return { text, capped, latencyMs: Date.now() - startedAt, outputTokens, error };
}

function evaluateSample(
  index: number,
  challenge: Challenge,
  sample: RawSample,
  apiKey: string,
  timing: FingerprintSampleTiming,
): EvaluatedSample {
  return {
    index,
    expectedCount: challenge.expected_count,
    ...inspectSample(sample.text, challenge.expected_count, {
      error: sample.error,
      capped: sample.capped,
    }),
    ...timing,
    text: redactSecret(sample.text, apiKey).slice(
      0,
      MAX_RETURNED_SAMPLE_CHARS,
    ),
    error: sample.error ? redactSecret(sample.error, apiKey) : undefined,
  };
}

async function collectSample(
  index: number,
  challenge: Challenge,
  model: Model,
  timeoutMs: number,
  apiKey: string,
  signal: AbortSignal,
  onProgress?: (sample: FingerprintSampleProgress) => void,
) {
  const startedAt = performance.now();
  let firstTextMs: number | null = null;
  let lastTextMs = 0;
  let text = "";

  function timing(latencyMs: number, output: string, outputTokens?: number): FingerprintSampleTiming {
    const duration = firstTextMs === null ? latencyMs : lastTextMs - firstTextMs;
    // Integer challenges have short digit groups and separators. Without usage,
    // the text length gives a rough estimate, independent of the upstream tokenizer.
    const estimatedRate = outputTokens === undefined;
    const tokens = outputTokens ?? Math.ceil(output.length / 3);
    return {
      firstTextMs: firstTextMs === null ? null : Math.round(firstTextMs),
      tokensPerSecond: tokens > 0 && duration > 0 ? tokens * 1000 / duration : null,
      estimatedRate,
      latencyMs,
    };
  }

  function publish() {
    if (signal.aborted) return;
    onProgress?.({
      index,
      expectedCount: challenge.expected_count,
      parsedNumbers: parseNumbers(text.replace(/\d+$/, "")).length,
      ...timing(Math.round(performance.now() - startedAt), text),
      done: false,
    });
  }

  publish();
  const timer = onProgress && setInterval(publish, 250);
  try {
    const sample = await sampleWithStream(model, challenge, timeoutMs, apiKey, signal, (output) => {
      const now = performance.now() - startedAt;
      text = output;
      lastTextMs = now;
      if (firstTextMs === null && output.trim()) {
        firstTextMs = now;
        publish();
      }
    });
    const measured = timing(sample.latencyMs, sample.text, sample.outputTokens);
    const evaluated = evaluateSample(index, challenge, sample, apiKey, measured);
    if (!signal.aborted) onProgress?.({
      index,
      expectedCount: challenge.expected_count,
      parsedNumbers: evaluated.parsedNumbers,
      ...measured,
      done: true,
      accepted: evaluated.accepted,
    });
    return evaluated;
  } finally {
    clearInterval(timer);
  }
}

function emptyResult(
  target: ModelTarget,
  latencyMs: number,
  error: string,
): FingerprintResult {
  return {
    claimedModel: target.upstreamName,
    mappedModel: target.mappedModel,
    endpointType: target.endpointType,
    decision: "unscorable",
    prediction: "",
    predictionName: "指纹验证失败",
    familyName: "",
    probability: null,
    rankingScore: null,
    usedOutputs: 0,
    results: [],
    samples: [],
    sequence: null,
    evidence: { label: "请求失败", reason: error },
    bankBuiltAt: "",
    bankModelCount: 0,
    latencyMs,
    error,
  };
}

function toResult(
  analysis: Analysis,
  bank: FingerprintBank,
  target: ModelTarget,
  samples: EvaluatedSample[],
  latencyMs: number,
): FingerprintResult {
  const decision = analysis.decision ??
    (analysis.prediction ? "prediction" : "unscorable");
  const firstError = samples.find((sample) => sample.error)?.error;
  return {
    claimedModel: target.upstreamName,
    mappedModel: target.mappedModel,
    endpointType: target.endpointType,
    decision,
    prediction: analysis.prediction,
    predictionName: analysis.prediction_name,
    familyName: analysis.family_prediction_name,
    probability: analysis.probability,
    rankingScore: analysis.ranking_score ?? null,
    usedOutputs: analysis.used_outputs,
    results: analysis.results.slice(0, RETURNED_CANDIDATES).map((
      candidate,
    ) => ({
      model: candidate.model,
      displayName: candidate.display_name,
      family: candidate.family,
      familyName: candidate.family_name,
      probability: candidate.probability,
      score: candidate.score,
    })),
    samples: samples.map((sample) => ({
      index: sample.index,
      expectedCount: sample.expectedCount,
      parsedNumbers: sample.parsedNumbers,
      usedNumbers: sample.usedNumbers,
      minimumNumbers: sample.minimumNumbers,
      accepted: sample.accepted,
      rawOutOfRangeCount: sample.rawOutOfRangeCount,
      anomalous: sample.anomalous,
      capped: sample.capped,
      latencyMs: sample.latencyMs,
      firstTextMs: sample.firstTextMs,
      tokensPerSecond: sample.tokensPerSecond,
      estimatedRate: sample.estimatedRate,
      text: sample.text,
      error: sample.error,
    })),
    sequence: analysis.sequence
      ? {
        autocorrelation: analysis.sequence.autocorrelation,
        smallStepShare: analysis.sequence.small_step_share,
        modelLike: analysis.sequence.model_like,
      }
      : null,
    evidence: {
      label: analysis.evidence.label,
      reason: analysis.evidence.reason,
    },
    bankBuiltAt: bank.built_at,
    bankModelCount: bank.models.length,
    latencyMs,
    error: analysis.used_outputs === 0 && firstError ? firstError : undefined,
  };
}

/**
 * 对某个上游模型执行一次指纹验证。
 * 上游请求失败会体现在每条采样诊断里,而不是抛出异常。
 */
export async function fingerprintUpstreamModel(
  target: ModelTarget,
  signal: AbortSignal,
  onProgress?: (sample: FingerprintSampleProgress) => void,
): Promise<FingerprintResult> {
  const startedAt = Date.now();
  const { bank, detector } = await loadFingerprintData();
  const challenges = generateChallenges(fingerprintSampleCount);
  const timeoutMs = Math.max(await resolveUpstreamTimeoutMs(), MIN_TIMEOUT_MS);

  let model: Model;
  try {
    model = buildModel(
      target.endpointType,
      target.origin,
      target.apiKey,
      target.upstreamName,
    );
  } catch (error) {
    return emptyResult(
      target,
      Date.now() - startedAt,
      errorText(error, target.apiKey),
    );
  }

  const samples = await Promise.all(
    challenges.map((challenge, index) =>
      collectSample(index, challenge, model, timeoutMs, target.apiKey, signal, onProgress)
    ),
  );
  signal.throwIfAborted();

  const outputs = samples.map((sample) => ({
    text: sample.accepted ? sample.normalizedText : "",
    expected_count: sample.expectedCount,
  }));
  const analysis = analyzeFingerprint(outputs, bank, detector, {
    allowPartial: true,
  });
  return toResult(
    analysis,
    bank,
    target,
    samples,
    Date.now() - startedAt,
  );
}
