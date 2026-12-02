import type { ReactNode } from "react";
import { Button, Chip, Modal, Spinner } from "@heroui/react";
import type { EndpointType, FingerprintResult, TestResult } from "../../../shared/model-diagnostics.ts";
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
  prediction: "识别结果",
  partial: "部分样本排名",
  not_model: "不像语言模型回答",
  unscorable: "暂不可评分",
};

function FingerprintDetails({ result }: { result: FingerprintResult }) {
  return (
    <>
      <dl className="grid gap-2">
        <Detail label="结论">{decisions[result.decision]} · {result.predictionName}</Detail>
        <Detail label="证据">{result.evidence.label} · {result.evidence.reason}</Detail>
        <Detail label="置信度">{percent(result.probability)}</Detail>
        <Detail label="统一模型">{result.mappedModel ?? "未映射"}</Detail>
        <Detail label="参考库">{result.bankModelCount} 个模型 · {result.bankBuiltAt.slice(0, 10) || "—"}</Detail>
        <Detail label="有效样本">{result.usedOutputs} / {result.samples.length}</Detail>
      </dl>
      <p className="text-xs text-muted">结果表示参考库内的相似度，不能证明模型身份。</p>
      {result.results.length > 0 && (
        <section aria-label="候选排名">
          <h4 className="mb-1 text-sm font-medium">候选排名</h4>
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            {result.results.map((candidate) => (
              <li key={candidate.model} className="[overflow-wrap:anywhere]">
                {candidate.displayName} · {candidate.familyName} · {percent(candidate.probability)} · 评分 {candidate.score.toFixed(3)}
              </li>
            ))}
          </ol>
        </section>
      )}
      {result.samples.map((sample) => (
        <details key={sample.index} className="border-t border-separator pt-2 text-sm">
          <summary className="cursor-pointer">
            样本 {sample.index} · {sample.accepted ? "已采用" : "未采用"} · {sample.usedNumbers}/{sample.expectedCount} 个数字 · {sample.latencyMs} ms
          </summary>
          <p className="text-muted">
            已解析 {sample.parsedNumbers} · 至少需要 {sample.minimumNumbers} · 越界 {sample.rawOutOfRangeCount}
            {sample.anomalous && " · 序列异常"}{sample.capped && " · 已达到采样上限"}
          </p>
          {sample.error && <p className="break-all text-danger">{sample.error}</p>}
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">{sample.text || "（空）"}</pre>
        </details>
      ))}
    </>
  );
}

export function ModelDiagnosticDialog({ diagnostic, endpoints }: {
  diagnostic: ReturnType<typeof useModelDiagnostic>;
  endpoints: Record<EndpointType, string>;
}) {
  const { target, isOpen, result, error, run, close } = diagnostic;
  if (!target) return null;
  const loading = !result && !error;
  const fingerprint = target.kind === "fingerprint";
  return (
    <Modal>
      <Modal.Backdrop isOpen={isOpen} onOpenChange={(open) => { if (!open) close(); }}>
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-xl">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading className="[overflow-wrap:anywhere]">
                {diagnosticLabels[target.kind]} · {target.name}
              </Modal.Heading>
            </Modal.Header>
            <Modal.Body className="grid gap-3">
              {loading && (
                <div role="status" className="flex items-center gap-2 text-sm text-muted">
                  <Spinner size="sm" /> {fingerprint ? "正在采集指纹样本…" : "正在请求上游模型…"}
                </div>
              )}
              {(error || result?.error) && (
                <p role="alert" className="text-sm text-danger [overflow-wrap:anywhere]">{error || result?.error}</p>
              )}
              {result && (
                <>
                  <dl className="grid gap-2">
                    <Detail label="协议">{endpoints[result.endpointType] ?? result.endpointType}</Detail>
                    <Detail label="耗时">{result.latencyMs} ms</Detail>
                  </dl>
                  {"samples" in result ? <FingerprintDetails result={result} /> : <TestDetails result={result} />}
                </>
              )}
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
