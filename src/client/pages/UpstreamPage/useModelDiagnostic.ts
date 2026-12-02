import { useEffect, useRef, useState } from "react";
import type { FingerprintResult, TestKind, TestResult } from "../../../shared/model-diagnostics.ts";
import { api } from "../../lib/api";

export const diagnosticLabels = {
  fingerprint: "指纹验证",
  chat: "对话测试",
  vision: "图像识别",
  tool: "工具调用",
};

type Target = { id: string; name: string; kind: TestKind | "fingerprint" };
type Result = TestResult | FingerprintResult;

export function useModelDiagnostic() {
  const [target, setTarget] = useState<Target>();
  const [isOpen, setOpen] = useState(false);
  const [result, setResult] = useState<Result>();
  const [error, setError] = useState("");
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
    const fingerprint = next.kind === "fingerprint";
    try {
      const out = await api<Result>(
        `/upstream-models/${next.id}/${fingerprint ? "fingerprint" : "test"}`,
        {
          method: "POST",
          body: fingerprint ? undefined : JSON.stringify({ kind: next.kind }),
          signal: controller.signal,
        },
      );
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

  return { target, isOpen, result, error, run, close };
}
