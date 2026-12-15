import { toast } from "@heroui/react";
import { useEffect, useRef } from "react";
import { api } from "../../lib/api";

export const batchLabels = {
  "site-check": "批量检测站点",
  "account-sync": "批量检测账号",
  "account-checkin": "批量签到",
  "key-model-sync": "批量拉取模型",
};
export type BatchKind = keyof typeof batchLabels;

type Task = {
  total: number;
  success: number;
  failed: number;
  skipped: number;
  done: boolean;
};

// Enrollment completes before the initial balance, Key and model sync finishes.
export function useEnrollmentSync(refresh: () => void) {
  const pending = useRef(new Set<AbortController>());
  useEffect(() => {
    const controllers = pending.current;
    return () => {
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);

  return function watch(taskId: string) {
    const controller = new AbortController();
    pending.current.add(controller);
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    async function poll() {
      const task = await api<Task>(`/tasks/${taskId}`, { signal }).catch(() => null);
      if (signal.aborted) return;
      if (task && !task.done) {
        timer = setTimeout(poll, 900);
        return;
      }
      pending.current.delete(controller);
      refresh();
    }
    void poll();
  };
}

export function useBatchTask(refresh: () => void) {
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  return function startBatch(kind: BatchKind) {
    if (cancel.current) {
      toast.info("已有任务正在运行");
      return;
    }

    const label = batchLabels[kind];
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let dismissed = false;
    const toastId = toast(`正在${label}…`, {
      description: "正在启动任务…",
      isLoading: true,
      timeout: 0,
      onClose: () => {
        dismissed = true;
      },
    });
    cancel.current = () => {
      controller.abort();
      clearTimeout(timer);
      toast.close(toastId);
    };

    let taskId: string | undefined;
    let lastProcessed = -1;
    async function poll() {
      try {
        if (!taskId) {
          const result = await api<{ taskId: string }>(`/tasks/${kind}`, {
            method: "POST",
            signal,
          });
          if (signal.aborted) return;
          taskId = result.taskId;
        }
        const { total, success, failed, skipped, done } = await api<Task>(
          `/tasks/${taskId}`,
          { signal },
        );
        if (signal.aborted) return;
        const processed = success + failed + skipped;
        const counts = `成功 ${success} · 失败 ${failed} · 跳过 ${skipped}`;
        if (!done) {
          if (!dismissed && processed !== lastProcessed) {
            toast.update(toastId, `正在${label}… ${processed}/${total}`, {
              description: counts,
              isLoading: true,
            });
            lastProcessed = processed;
          }
          timer = setTimeout(poll, 900);
          return;
        }

        cancel.current = null;
        toast.update(toastId, `${label}完成`, {
          description: `共 ${total} · ${counts}`,
          variant: !failed ? "success" : failed === total ? "danger" : "warning",
          timeout: failed ? 15_000 : 4_000,
        });
        refresh();
      } catch (cause) {
        if (signal.aborted) return;
        cancel.current = null;
        toast.update(toastId, `${label}${taskId ? "进度获取失败" : "启动失败"}`, {
          description: cause instanceof Error ? cause.message : "请求失败",
          variant: "danger",
          timeout: 15_000,
        });
      }
    }
    void poll();
  };
}
