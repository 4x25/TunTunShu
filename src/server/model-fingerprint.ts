import {
  generateChallenges,
  loadDetector,
  parseNumbers,
  type Analysis,
  type Challenge,
  type Detector,
} from "lmfpd-sdk";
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
  redactSecret,
  resolveUpstreamTimeoutMs,
  streamDiagnostic,
} from "./model-test.ts";

const MAX_SAMPLE_CHARS = 200_000;
const MAX_RETURNED_SAMPLE_CHARS = 8_000;
const RETURNED_CANDIDATES = 10;

// 仅合并正在进行的加载。后续验证交给 SDK 读取磁盘缓存并按需后台刷新。
let loading: Promise<Detector> | undefined;
function getDetector() {
  return loading ??= loadDetector().finally(() => { loading = undefined; });
}

function finishReasonError(reason: string): string | undefined {
  if (reason === "stop") return undefined;
  if (reason === "length") return "输出被长度限制截断";
  if (reason === "content-filter") return "上游内容过滤中断了输出";
  return `输出未完整结束（${reason}）`;
}

// 复用四种协议的请求、认证和用量统计。挑战、数字解析与最终采信均由 SDK 负责。
async function collectSample(
  index: number,
  challenge: Challenge,
  model: ReturnType<typeof buildModel>,
  timeoutMs: number,
  apiKey: string,
  signal: AbortSignal,
  onProgress?: (sample: FingerprintSampleProgress) => void,
) {
  const expectedCount = challenge.expected_count;
  const startedAt = performance.now();
  const controller = new AbortController();
  const abortSignal = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(timeoutMs)]);
  let text = "";
  let firstTextMs: number | null = null;
  let lastTextMs = 0;
  let outputTokens: number | undefined;
  let capped = false;
  let error: string | undefined;

  function timing(): FingerprintSampleTiming {
    const latencyMs = Math.round(performance.now() - startedAt);
    const duration = firstTextMs === null ? latencyMs : lastTextMs - firstTextMs;
    const tokens = outputTokens ?? Math.ceil(text.length / 3);
    return {
      firstTextMs: firstTextMs === null ? null : Math.round(firstTextMs),
      tokensPerSecond: tokens > 0 && duration > 0 ? tokens * 1000 / duration : null,
      estimatedRate: outputTokens === undefined,
      latencyMs,
    };
  }

  // 流末尾的整数可能还会收到下一位数字。每个新字符至多补齐一个整数。
  const completeCount = () => parseNumbers(text.replace(/(?<!\d)\d+$/, "")).length;
  let nextCheck = expectedCount;
  function publish() {
    if (!signal.aborted) onProgress?.({
      index, expectedCount, parsedNumbers: completeCount(), done: false, ...timing(),
    });
  }

  publish();
  const timer = onProgress && setInterval(publish, 250);
  try {
    const step = await streamDiagnostic(model, challenge, {
      signal: abortSignal,
      maxOutputTokens: 8192,
      onText(delta) {
        if (abortSignal.aborted) return;
        if (text.length + delta.length > MAX_SAMPLE_CHARS) {
          controller.abort(new Error("输出过长"));
          return;
        }
        text += delta;
        lastTextMs = performance.now() - startedAt;
        if (firstTextMs === null && text.trim()) {
          firstTextMs = lastTextMs;
          publish();
        }
        if (text.length < nextCheck) return;
        const remaining = expectedCount - completeCount();
        nextCheck = text.length + remaining;
        if (remaining > 0) return;
        capped = true;
        controller.abort();
      },
    });
    if (!capped) error = finishReasonError(step.finishReason);
    outputTokens = step.usage.outputTokenDetails.textTokens ?? step.usage.outputTokens;
  } catch (cause) {
    if (!capped) error = describeError(abortSignal.reason ?? cause, apiKey).message;
  } finally {
    clearInterval(timer);
  }
  signal.throwIfAborted();
  const parsedNumbers = parseNumbers(text).length;
  const sample = { index, expectedCount, parsedNumbers, ...timing() };
  onProgress?.({ ...sample, done: true });
  return { ...sample, text, error, capped: capped || parsedNumbers > expectedCount };
}

function failed(target: ModelTarget, startedAt: number, error: string): FingerprintResult {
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
    evidence: { label: "验证失败", reason: error },
    bankBuiltAt: "",
    bankModelCount: null,
    latencyMs: Date.now() - startedAt,
    error,
  };
}

// SDK 返回英文说明，管理台沿用中文结果和原有的 decision 字段。
function evidence(analysis: Analysis) {
  switch (analysis.decision) {
    case "not_model":
      return { label: "不像语言模型回答", reason: "数字序列的变化与参考库中的模型回答差异较大，无法生成排名。" };
    case "unscorable":
      return { label: "暂不可评分", reason: "有效样本不足，请检查采样详情后重试。" };
    case "partial":
      return { label: "部分样本排名", reason: `已采用 ${analysis.used_outputs}/${fingerprintSampleCount} 条回答。全部有效时才能计算置信度。` };
    case "scored":
      return analysis.probability === null
        ? { label: "未校准排名", reason: "置信度不可用，候选按评分排序。" }
        : { label: "库内校准排名", reason: "置信度仅在参考库内比较，库外模型也可能得到高分。" };
  }
}

export async function fingerprintUpstreamModel(
  target: ModelTarget,
  signal: AbortSignal,
  onProgress?: (sample: FingerprintSampleProgress) => void,
): Promise<FingerprintResult> {
  const startedAt = Date.now();
  signal.throwIfAborted();
  let model: ReturnType<typeof buildModel>;
  try {
    model = buildModel(target.endpointType, target.origin, target.apiKey, target.upstreamName);
  } catch (cause) {
    return failed(target, startedAt, describeError(cause, target.apiKey).message);
  }

  const timeoutMs = Math.max(await resolveUpstreamTimeoutMs(), 120_000);
  signal.throwIfAborted();
  let detector: Detector;
  try {
    detector = await getDetector();
  } catch {
    return failed(target, startedAt, "指纹参考库加载失败，请检查服务器网络与缓存目录后重试。");
  }
  signal.throwIfAborted();
  const samples = await Promise.all(generateChallenges(fingerprintSampleCount).map((challenge, index) =>
    collectSample(index, challenge, model, timeoutMs, target.apiKey, signal, onProgress)
  ));
  signal.throwIfAborted();
  let analysis: Analysis;
  try {
    analysis = detector.analyze(samples.map(({ text, expectedCount, error }) => ({
      text: error ? "" : text,
      expected_count: expectedCount,
    })));
  } catch {
    return failed(target, startedAt, "指纹评分失败，请检查参考库与 SDK 版本是否匹配。");
  }

  const { decision, results, sequence } = analysis;
  const explanation = evidence(analysis);
  return {
    claimedModel: target.upstreamName,
    mappedModel: target.mappedModel,
    endpointType: target.endpointType,
    decision: decision === "scored" ? "prediction" : decision,
    prediction: analysis.prediction,
    predictionName: analysis.prediction ? analysis.prediction_name : explanation.label,
    familyName: analysis.family_prediction_name,
    probability: analysis.probability,
    rankingScore: analysis.ranking_score,
    usedOutputs: analysis.used_outputs,
    results: results.slice(0, RETURNED_CANDIDATES).map((candidate) => ({
      model: candidate.model,
      displayName: candidate.display_name,
      family: candidate.family,
      familyName: candidate.family_name,
      probability: candidate.probability,
      score: candidate.score,
    })),
    samples: samples.map(({ text, ...sample }) => {
      const diagnostic = analysis.diagnostics[sample.index];
      // SDK 评分前会裁剪超量回答、清空无效回答。详情中的越界数按原文统计。
      let rawOutOfRangeCount = 0;
      for (const [token] of text.matchAll(/-?\d+/g)) {
        const value = Number(token);
        if (value < 1 || value > 355) rawOutOfRangeCount++;
      }
      return {
        ...sample,
        text: redactSecret(text, target.apiKey).slice(0, MAX_RETURNED_SAMPLE_CHARS),
        usedNumbers: diagnostic.parsed_numbers,
        minimumNumbers: diagnostic.minimum_numbers,
        accepted: diagnostic.accepted,
        rawOutOfRangeCount,
      };
    }),
    sequence: sequence && {
      autocorrelation: sequence.autocorrelation,
      smallStepShare: sequence.small_step_share,
      modelLike: sequence.model_like,
    },
    evidence: explanation,
    bankBuiltAt: detector.builtAt,
    bankModelCount: results.length || null,
    latencyMs: Date.now() - startedAt,
    error: analysis.used_outputs === 0 ? samples.find((sample) => sample.error)?.error : undefined,
  };
}
