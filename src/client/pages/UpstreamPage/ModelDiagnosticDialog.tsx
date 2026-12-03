import type { ReactNode } from "react";
import { Button, Chip, Modal, ProgressBar, Spinner } from "@heroui/react";
import {
  fingerprintSampleCount,
  type EndpointType,
  type FingerprintResult,
  type FingerprintSampleTiming,
  type TestResult,
} from "../../../shared/model-diagnostics.ts";
import { diagnosticLabels, type useModelDiagnostic } from "./useModelDiagnostic";

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2 text-sm">
      <dt className="text-muted">{label}</dt>
      <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

function TestDetails({ result }: { result: TestResult }) {
  return (
    <dl className="grid gap-2">
      <Detail label="结论">
        <Chip size="sm" variant="soft" color={result.pass ? "success" : "danger"}>
          {result.pass ? "通过" : "未通过"}
        </Chip>{" "}{result.reason}
      </Detail>
      <Detail label="提示词">{result.prompt}</Detail>
      {result.imageLabel && <Detail label="测试图">{result.imageLabel}</Detail>}
      <Detail label="回复">{result.reply || "（空）"}</Detail>
      {result.toolCalls.length > 0 && (
        <Detail label="工具调用">
          {result.toolCalls.map(({ name, input }) => `${name}(${JSON.stringify(input)})`).join("\n")}
        </Detail>
      )}
      {result.httpStatus !== undefined && <Detail label="HTTP 状态">{result.httpStatus}</Detail>}
    </dl>
  );
}

function percent(value: number | null) {
  if (value === null) return "—";
  if (value > 0 && value < 0.0001) return "<0.01%";
  return `${(value * 100).toFixed(2)}%`;
}

const decisions = {
  prediction: "最可能的模型指纹",
  partial: "最可能的模型指纹 · 部分样本",
  not_model: "不像语言模型回答",
  unscorable: "暂不可评分",
};

function duration(ms: number | null | undefined) {
  if (ms == null) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function SampleTimings({ sample }: { sample?: FingerprintSampleTiming }) {
  const rate = sample?.tokensPerSecond;
  const metrics = [
    { label: "首字耗时", value: duration(sample?.firstTextMs) },
    { label: "平均 token/s", value: rate == null ? "—" : `${sample?.estimatedRate ? "约 " : ""}${rate.toFixed(1)}` },
    { label: "总耗时", value: duration(sample?.latencyMs) },
  ];
  return (
    <dl className="grid grid-cols-3 gap-2 text-xs sm:gap-4">
      {metrics.map(({ label, value }) => (
        <div key={label} className="grid gap-0.5">
          <dt className="text-muted">{label}</dt>
          <dd className="font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function FingerprintLoading({ samples }: { samples: ReturnType<typeof useModelDiagnostic>["samples"] }) {
  return (
    <section aria-label="指纹采样进度" className="grid gap-4">
      <div role="status" className="flex items-center gap-2 text-sm text-muted">
        <Spinner size="sm" />
        {Object.values(samples).filter((sample) => sample?.done).length === fingerprintSampleCount
          ? "正在分析指纹…"
          : "正在采集指纹样本…"}
      </div>
      {Array.from({ length: fingerprintSampleCount }, (_, index) => {
        const sample = samples[index];
        const name = `样本 ${index + 1}`;
        const count = Math.min(sample?.parsedNumbers ?? 0, sample?.expectedCount ?? 0);
        return (
          <div key={index} className="grid gap-2 border-t border-separator pt-3">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-medium">{name}</span>
              <span className="text-xs text-muted tabular-nums">
                {sample?.done && (sample.accepted ? "已采用 · " : "未采用 · ")}
                {sample ? `${count} / ${sample.expectedCount} 个数字` : "等待采样"}
              </span>
            </div>
            <ProgressBar
              aria-label={`${name}采样进度`}
              className="w-full"
              size="sm"
              color={sample?.done ? sample.accepted ? "success" : "warning" : "accent"}
              isIndeterminate={!sample}
              value={count}
              maxValue={sample?.expectedCount ?? 100}
            >
              <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
            </ProgressBar>
            <SampleTimings sample={sample} />
          </div>
        );
      })}
    </section>
  );
}

function FingerprintDetails({ result, endpoint }: { result: FingerprintResult; endpoint: string }) {
  return (
    <>
      <section className="grid gap-3 border-b border-separator pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h4 className="text-xs font-medium text-muted">{decisions[result.decision]}</h4>
            <p className="mt-1 text-xl font-semibold [overflow-wrap:anywhere]">{result.predictionName || "—"}</p>
            {result.familyName && <p className="mt-0.5 text-sm text-muted">{result.familyName}</p>}
          </div>
          {result.probability !== null && (
            <div className="shrink-0 text-right">
              <p className="text-xs font-medium text-muted">库内置信度</p>
              <p className="text-xl font-semibold text-accent tabular-nums">{percent(result.probability)}</p>
            </div>
          )}
        </div>
        <p className="text-xs text-muted [overflow-wrap:anywhere]">
          {endpoint} · 验证耗时 {duration(result.latencyMs)}
          {result.mappedModel && ` · 统一映射 ${result.mappedModel}`}
        </p>
        <p className="text-xs text-muted">{result.evidence.label} · {result.evidence.reason}</p>
      </section>
      {result.results.length > 0 && (
        <section aria-label="候选排名" className="grid gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="text-sm font-semibold">候选排名</h4>
            <span className="text-xs text-muted">参考库 {result.bankModelCount} 个模型 · {result.bankBuiltAt.slice(0, 10)}</span>
          </div>
          <ol className="grid gap-2.5 text-sm">
            {result.results.map((candidate, index) => (
              <li key={candidate.model} className="grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1">
                <span className="text-xs text-muted tabular-nums">{index + 1}</span>
                <span className="[overflow-wrap:anywhere]">
                  <span className={index === 0 ? "font-semibold" : "font-medium"}>{candidate.displayName}</span>
                  {candidate.familyName && <span className="ml-2 text-xs text-muted">{candidate.familyName}</span>}
                </span>
                <span className="text-xs font-medium tabular-nums">
                  {candidate.probability === null ? `评分 ${candidate.score.toFixed(3)}` : percent(candidate.probability)}
                </span>
                {candidate.probability !== null && (
                  <ProgressBar
                    aria-label={`${candidate.displayName}库内置信度`}
                    className="col-span-2 col-start-2 w-full"
                    size="sm"
                    color={index === 0 ? "accent" : "default"}
                    value={candidate.probability * 100}
                  >
                    <ProgressBar.Track><ProgressBar.Fill /></ProgressBar.Track>
                  </ProgressBar>
                )}
              </li>
            ))}
          </ol>
          <p className="text-xs text-muted">{result.probability === null ? "置信度不可用，以上为排名分数。" : "置信度仅在参考库内比较。"}</p>
        </section>
      )}
      {result.samples.length > 0 && (
        <section aria-label="样本结果" className="grid gap-3 border-t border-separator pt-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h4 className="text-sm font-semibold">样本结果</h4>
            <span className="text-xs text-muted">有效 {result.usedOutputs} / {result.samples.length}</span>
          </div>
          {result.samples.map((sample) => (
            <div key={sample.index} className="grid gap-2 border-t border-separator pt-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-medium">样本 {sample.index + 1}</span>
                <Chip size="sm" variant="soft" color={sample.accepted ? "success" : "warning"}>
                  {sample.accepted ? "已采用" : "未采用"}
                </Chip>
                <span className="ml-auto text-xs text-muted tabular-nums">{sample.usedNumbers} / {sample.expectedCount} 个数字</span>
              </div>
              <SampleTimings sample={sample} />
              {sample.error && <p className="break-all text-xs text-danger">{sample.error}</p>}
              <details className="text-xs">
                <summary className="cursor-pointer text-muted">采样详情</summary>
                <p className="my-1 text-muted">
                  已解析 {sample.parsedNumbers} · 至少需要 {sample.minimumNumbers} · 越界 {sample.rawOutOfRangeCount}
                  {sample.anomalous && " · 序列异常"}{sample.capped && " · 已达到采样上限"}
                </p>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{sample.text || "（空）"}</pre>
              </details>
            </div>
          ))}
        </section>
      )}
    </>
  );
}

export function ModelDiagnosticDialog({ diagnostic, endpoints }: {
  diagnostic: ReturnType<typeof useModelDiagnostic>;
  endpoints: Record<EndpointType, string>;
}) {
  const { target, isOpen, result, error, samples, run, close } = diagnostic;
  if (!target) return null;
  const loading = !result && !error;
  const fingerprint = target.kind === "fingerprint";
  return (
    <Modal>
      <Modal.Backdrop isOpen={isOpen} onOpenChange={(open) => { if (!open) close(); }}>
        <Modal.Container>
          <Modal.Dialog className={fingerprint ? "sm:max-w-2xl" : "sm:max-w-xl"}>
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading className="[overflow-wrap:anywhere]">
                {diagnosticLabels[target.kind]} · {target.name}
              </Modal.Heading>
            </Modal.Header>
            <Modal.Body className="grid gap-3">
              {loading && (fingerprint ? <FingerprintLoading samples={samples} /> : (
                <div role="status" className="flex items-center gap-2 text-sm text-muted">
                  <Spinner size="sm" /> 正在请求上游模型…
                </div>
              ))}
              {(error || result?.error) && (
                <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{error || result?.error}</p>
              )}
              {result && ("samples" in result ? (
                <FingerprintDetails result={result} endpoint={endpoints[result.endpointType] ?? result.endpointType} />
              ) : (
                <>
                  <dl className="grid gap-2">
                    <Detail label="协议">{endpoints[result.endpointType] ?? result.endpointType}</Detail>
                    <Detail label="耗时">{result.latencyMs} ms</Detail>
                  </dl>
                  <TestDetails result={result} />
                </>
              ))}
            </Modal.Body>
            <Modal.Footer>
              <Button variant="secondary" onPress={close}>关闭</Button>
              <Button isDisabled={loading} onPress={() => void run(target)}>
                {fingerprint ? "重新验证" : "重新测试"}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
