// @vitest-environment happy-dom
import { Toast, toast } from "@heroui/react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import { useBatchTask } from "./useBatchTask";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

it("keeps one loading toast through polling and dismisses the result, including on request failure", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const root = createRoot(document.createElement("div"));
  const refresh = vi.fn();
  let start!: ReturnType<typeof useBatchTask>;
  function Page() {
    start = useBatchTask(refresh);
    return createElement(Toast.Provider);
  }
  const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const queue = toast.getQueue();
  const task = { total: 3, success: 1, failed: 0, skipped: 1, done: false };
  vi.mocked(api)
    .mockReturnValueOnce(new Promise((resolve) => {
      setTimeout(() => resolve({ taskId: "first" }), 5_000);
    }))
    .mockResolvedValueOnce(task)
    .mockResolvedValueOnce({ ...task, failed: 1, done: true })
    .mockResolvedValueOnce({ taskId: "second" })
    .mockRejectedValueOnce(new Error("任务已过期"));

  try {
    await act(async () => root.render(createElement(Page)));
    await act(async () => start("account-checkin"));
    const id = queue.visibleToasts[0].key;
    expect(queue.visibleToasts[0].content.isLoading).toBe(true);
    await advance(5_000);
    expect(queue.visibleToasts).toMatchObject([{
      key: id,
      content: { title: expect.stringContaining("2/3"), isLoading: true },
    }]);
    await advance(900);
    expect(queue.visibleToasts).toMatchObject([{
      key: id,
      content: { variant: "warning", description: "共 3 · 成功 1 · 失败 1 · 跳过 1" },
    }]);
    expect(queue.visibleToasts[0].content.isLoading).toBeFalsy();
    expect(refresh).toHaveBeenCalledTimes(1);
    await advance(16_000);
    expect(queue.visibleToasts).toHaveLength(0);

    await act(async () => start("site-check"));
    expect(queue.visibleToasts).toMatchObject([{
      content: { variant: "danger", description: "任务已过期" },
    }]);
    await advance(16_000);
    expect(queue.visibleToasts).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    toast.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
