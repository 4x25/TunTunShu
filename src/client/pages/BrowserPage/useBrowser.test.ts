// @vitest-environment happy-dom
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api, apiResponse } from "../../lib/api";
import BrowserPage from "./index";
import { useBrowser } from "./useBrowser";
import Viewport from "./Viewport";

vi.mock("../../lib/api", () => ({ api: vi.fn(), apiResponse: vi.fn() }));

const request = vi.mocked(api);
const capture = vi.mocked(apiResponse);
const opened = { session: { sessionId: "test-session", pageVersion: 1, currentUrl: "https://example.test/" } };
const headers = { "X-TTS-Browser-Session": "test-session", "X-TTS-Browser-Page": "1" };
let root: Root;
let container: HTMLElement;
let browser: ReturnType<typeof useBrowser>;

function Browser() {
  const state = useBrowser();
  useEffect(() => { browser = state; });
  return null;
}

function pendingRequest<T = unknown>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function loadFrame() {
  const image = container.querySelector("img")!;
  await act(async () => { image.dispatchEvent(new Event("load")); });
  vi.spyOn(image, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 20, 512, 384));
  return image;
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
    headers, body: JSON.stringify({ url: "https://new.test/" }),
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

it.each(["点击失败", "页面切换", "截图中断"])("%s时取消排队输入，随后可以重新点击", async reason => {
  await act(async () => root.render(createElement(Browser)));
  request.mockClear();
  const previous = browser.viewKey;
  const click = pendingRequest();
  if (reason === "点击失败") request.mockRejectedValueOnce(new Error(reason));
  else request.mockReturnValueOnce(click.promise);
  await act(async () => {
    browser.send("action", { action: "click", x: 10, y: 20 });
    browser.send("action", { action: "key", key: "a" });
    browser.send("action", { action: "text", text: "discard" });
  });
  if (reason === "截图中断") await act(async () => browser.onFrameLost());
  await act(async () => click.resolve({ session: { ...opened.session, pageVersion: 2 } }));
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(browser.busy).toBe("");
  if (reason !== "截图中断") {
    expect(browser.error).toBeTruthy();
    expect(browser.viewKey).not.toBe(previous);
  }
  await act(async () => browser.send("action", { action: "click", x: 5, y: 6 }));
  expect(request).toHaveBeenCalledTimes(2);
  expect(browser.error).toBe("");
});

it("导航立即撤下旧画面，丢弃在途图片并等待新页面首次加载", async () => {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  const late = pendingRequest<Response>();
  const next = pendingRequest<Response>();
  capture.mockResolvedValueOnce(new Response("frame")).mockReturnValueOnce(late.promise).mockReturnValueOnce(next.promise);
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(BrowserPage))));
  await loadFrame();
  await act(async () => vi.advanceTimersByTimeAsync(1_200));
  const navigation = pendingRequest();
  request.mockReturnValueOnce(navigation.promise);
  await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(capture.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(container.querySelector("img, textarea")).toBeNull();
  await act(async () => navigation.resolve({ session: { ...opened.session, pageVersion: 2 } }));
  expect(capture.mock.calls[2][1]?.headers).toEqual({ ...headers, "X-TTS-Browser-Page": "2" });
  await act(async () => late.resolve(new Response("late")));
  expect(create).toHaveBeenCalledOnce();
  expect(container.querySelector("img, textarea")).toBeNull();
  await act(async () => next.resolve(new Response("new frame")));
  expect((await loadFrame()).getAttribute("src")).toBe("blob:second");
  expect(container.querySelector("textarea")).not.toBeNull();
});

it("Tab 和 Shift+Tab 退出远程输入；请求或解码失败时移除旧画面和键盘", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:frame");
  capture.mockResolvedValueOnce(new Response("frame")).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Response("bad data"));
  const onAction = vi.fn();
  const onFrameLost = vi.fn();
  await act(async () => root.render(createElement(Viewport, { session: opened.session, onAction, onFrameLost })));
  const image = await loadFrame();
  const input = container.querySelector("textarea")!;
  expect(input.tabIndex).toBe(-1);
  for (const shiftKey of [false, true]) {
    await act(async () => image.click());
    expect(document.activeElement).toBe(input);
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      input.value = "discard";
      input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    });
    expect(document.activeElement).not.toBe(input);
    expect(container.textContent).toContain("点击下一个输入框");
  }
  expect(onAction.mock.calls.map(([event]) => event.action)).toEqual(["click", "click"]);
  await act(async () => image.click());
  await act(async () => vi.advanceTimersByTimeAsync(1_200));
  expect(container.querySelector("img, textarea")).toBeNull();
  expect(onFrameLost).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(1_200));
  await act(async () => { container.querySelector("img")!.dispatchEvent(new Event("error")); });
  expect(container.querySelector("img, textarea")).toBeNull();
  expect(onFrameLost).toHaveBeenCalledTimes(2);
});

it("按画面缩放映射点击，合并滚轮并只提交一次输入法文本，离开后释放截图", async () => {
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  capture.mockImplementation(async () => new Response("frame"));
  const onAction = vi.fn();
  await act(async () => root.render(createElement(Viewport, { session: opened.session, onAction, onFrameLost: vi.fn() })));
  expect(capture).toHaveBeenCalledWith("/browser/session/screenshot", expect.objectContaining({
    headers,
  }));
  const image = await loadFrame();
  const input = container.querySelector("textarea")!;
  const xy = { bubbles: true, clientX: 306, clientY: 212 };
  await act(async () => { image.dispatchEvent(new MouseEvent("click", xy)); });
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
