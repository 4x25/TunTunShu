// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, apiResponse } from "../../lib/api";
import { useBrowser } from "./useBrowser";
import Viewport from "./Viewport";

vi.mock("../../lib/api", () => ({ api: vi.fn(), apiResponse: vi.fn() }));

const request = vi.mocked(api);
const capture = vi.mocked(apiResponse);
const opened = { session: { sessionId: "test-session", currentUrl: "https://example.test/" } };
let root: Root;
let container: HTMLElement;
let browser: ReturnType<typeof useBrowser>;

function Browser() {
  const state = useBrowser();
  useEffect(() => { browser = state; });
  return null;
}

function pendingRequest() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  request.mockResolvedValue(opened);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("导航和状态轮询保留新编辑的地址，延迟的轮询结果不会覆盖操作结果", async () => {
  await act(async () => root.render(createElement(Browser)));
  expect(browser.address).toBe(opened.session.currentUrl);
  const stale = pendingRequest();
  request.mockReturnValueOnce(stale.promise);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  await act(async () => browser.setDraft(" https://new.test/ "));
  const navigation = pendingRequest();
  request.mockReturnValueOnce(navigation.promise);
  await act(async () => browser.send("navigate"));
  expect(browser.busy).toBe("navigate");
  expect(request).toHaveBeenLastCalledWith("/browser/session/navigate", expect.objectContaining({
    headers: { "X-TTS-Browser-Session": "test-session" }, body: JSON.stringify({ url: "https://new.test/" }),
  }));
  await act(async () => browser.setDraft("editing"));
  await act(async () => navigation.resolve({ session: { ...opened.session, currentUrl: "https://new.test/" } }));
  await act(async () => stale.resolve({ session: null }));
  expect(browser.busy).toBe("");
  expect(browser.address).toBe("editing");
  await act(async () => browser.setDraft(null));
  expect(browser.address).toBe("https://new.test/");
});

it("输入按顺序提交，停止立即取消在途请求并丢弃待发操作", async () => {
  await act(async () => root.render(createElement(Browser)));
  request.mockClear();
  const click = pendingRequest();
  const key = pendingRequest();
  request.mockReturnValueOnce(click.promise).mockReturnValueOnce(key.promise).mockResolvedValueOnce({ success: true });
  await act(async () => {
    browser.send("action", { action: "click", x: 10, y: 20 });
    browser.send("action", { action: "key", key: "a" });
    browser.send("action", { action: "text", text: "discard" });
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][1]?.body).toContain("click");
  await act(async () => click.resolve(opened));
  expect(request.mock.calls[1][1]?.body).toContain("key");
  await act(async () => browser.send("stop"));
  expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(request).toHaveBeenLastCalledWith("/browser/session", expect.objectContaining({ method: "DELETE" }));
  await act(async () => key.resolve(opened));
  expect(request).toHaveBeenCalledTimes(3);
  expect(browser.session).toBeNull();
  expect(browser.address).toBe("");
});

it("按画面缩放映射点击，合并滚轮并只提交一次输入法文本，离开后释放截图", async () => {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  capture.mockImplementation(async () => new Response("frame"));
  const onAction = vi.fn();
  await act(async () => root.render(createElement(Viewport, { id: "test-session", onAction })));
  expect(capture).toHaveBeenCalledWith("/browser/session/screenshot", expect.objectContaining({
    headers: { "X-TTS-Browser-Session": "test-session" },
  }));
  const image = container.querySelector("img")!;
  const input = container.querySelector("textarea")!;
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 20, 512, 384));
  const xy = { bubbles: true, clientX: 306, clientY: 212 };
  image.dispatchEvent(new MouseEvent("click", xy));
  expect(document.activeElement).toBe(input);
  // happy-dom's WheelEvent omits MouseEvent coordinates.
  for (const [deltaY, deltaMode] of [[10, 0], [2, 1]]) {
    image.dispatchEvent(Object.assign(new MouseEvent("wheel", xy), { deltaX: 0, deltaY, deltaMode }));
  }
  await act(async () => vi.advanceTimersByTimeAsync(80));
  input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "A", code: "KeyA", shiftKey: true }));
  input.value = "中文";
  input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
  input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  expect(input.value).toBe("");
  expect(onAction.mock.calls.map(([event]) => event)).toEqual([
    { action: "click", x: 512, y: 384 },
    { action: "scroll", x: 512, y: 384, deltaX: 0, deltaY: 42 },
    { action: "key", key: "A", code: "KeyA", modifiers: 8 },
    { action: "text", text: "中文" },
  ]);
  await act(async () => vi.advanceTimersByTimeAsync(1_120));
  expect(create).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledWith("blob:first");
  await act(async () => root.render(null));
  expect(revoke).toHaveBeenCalledWith("blob:second");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(capture).toHaveBeenCalledTimes(2);
});
