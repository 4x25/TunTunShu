import { useEffect, useRef, useState } from "react";
import {
  fingerprintStreamType,
  type FingerprintEvent,
  type FingerprintResult,
  type FingerprintSampleProgress,
  type TestKind,
  type TestResult,
} from "../../../shared/model-diagnostics.ts";
import { api, apiResponse } from "../../lib/api";

export const diagnosticLabels = {
  fingerprint: "指纹验证",
  chat: "对话测试",
  vision: "图像识别",
  tool: "工具调用",
};

type Target = { id: string; name: string; kind: TestKind | "fingerprint" };
type Result = TestResult | FingerprintResult;

async function streamFingerprint(
  path: string,
  signal: AbortSignal,
  onSample: (sample: FingerprintSampleProgress) => void,
) {
  const response = await apiResponse(path, {
    method: "POST",
    headers: { Accept: fingerprintStreamType },
    signal,
  });
  if (!response.body || !response.headers.get("Content-Type")?.startsWith(fingerprintStreamType))
    throw new Error("服务未返回指纹进度流");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new Error("进度流已中断，未收到指纹结果");
      const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const event: FingerprintEvent = JSON.parse(line);
        if (event.type === "result") return event.result;
        if (event.type === "error") throw new Error(event.message);
        if (event.type === "sample") onSample(event.sample);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function useModelDiagnostic() {
  const [target, setTarget] = useState<Target>();
  const [isOpen, setOpen] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
  const [samples, setSamples] = useState<Partial<Record<number, FingerprintSampleProgress>>>({});
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  async function run(next: Target) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setTarget(next);
    setOpen(true);
    setResult(undefined);
    setError("");
    setSamples({});
    try {
      const path = `/upstream-models/${next.id}`;
      const out = next.kind === "fingerprint"
        ? await streamFingerprint(`${path}/fingerprint`, controller.signal, (sample) => {
          if (!controller.signal.aborted)
            setSamples((current) => ({ ...current, [sample.index]: sample }));
        })
        : await api<TestResult>(`${path}/test`, {
          method: "POST",
          body: JSON.stringify({ kind: next.kind }),
          signal: controller.signal,
        });
      if (!controller.signal.aborted) setResult(out);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "请求失败");
    } finally {
      if (request.current === controller) request.current = null;
    }
  }

  function close() {
    request.current?.abort();
    request.current = null;
    setOpen(false);
  }

  return { target, isOpen, result, error, samples, run, close };
}
