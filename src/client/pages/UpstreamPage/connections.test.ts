// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "@heroui/react";
import { api } from "../../lib/api";
import UpstreamPage from "./index";
import type { Row } from "./usePage";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

const paths = ["sites", "accounts", "api-keys", "upstream-models"];
const siteId = "9007199254740993";
const otherSiteId = "9007199254740995";
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let router: ReturnType<typeof createMemoryRouter>;
let hit: Element | null;
let lists: Record<string, Row[]>;
let totals: Record<string, number>;
let positions: Map<string, number>;
let horizontalOffset: number;
let viewportWidth: number;
let toastInfo: ReturnType<typeof vi.spyOn>;
let toastDanger: ReturnType<typeof vi.spyOn>;
let context: { bezierCurveTo: ReturnType<typeof vi.fn>; clearRect: ReturnType<typeof vi.fn> };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  context = {
    setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(),
    bezierCurveTo: vi.fn(), stroke: vi.fn(), arc: vi.fn(), fill: vi.fn(),
  } as typeof context;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  hit = null;
  vi.spyOn(document, "elementFromPoint").mockImplementation(() => hit);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  positions = new Map();
  horizontalOffset = 0;
  viewportWidth = 1000;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("isolate")) return new DOMRect(0, 100, viewportWidth, 600);
    const path = this.dataset.resourceRow ?? this.closest<HTMLElement>("[data-resource-column]")?.dataset.resourceColumn;
    const left = paths.indexOf(path ?? "") * 250 - horizontalOffset;
    if (this.hasAttribute("data-resource-list")) return new DOMRect(left, 200, 238, 500);
    if (this.hasAttribute("data-resource-row")) {
      const top = positions.get(`${path}/${this.dataset.resourceId}`) ?? 300;
      return new DOMRect(left, top, 238, 80);
    }
    return new DOMRect();
  });
  const row = (id: string, name: string, ancestry = {}): Row => ({
    id, name, enabled: true, status: "healthy", quota: "0", used_quota: "0", ...ancestry,
  });
  const ancestry = { site_id: siteId, site_name: "同名站点", account_id: "20", account_name: "账号 A" };
  const otherAncestry = { site_id: otherSiteId, site_name: "同名站点", account_id: "21", account_name: "账号 B" };
  lists = {
    sites: [row(siteId, "同名站点"), row(otherSiteId, "同名站点")],
    accounts: [row("20", "账号 A", ancestry), row("21", "账号 B", otherAncestry)],
    "api-keys": [row("30", "密钥 A", ancestry), row("31", "密钥 B", otherAncestry)],
    "upstream-models": [
      row("40", "同名模型", { ...ancestry, api_key_id: "30", api_key_name: "密钥 A" }),
      row("41", "同名模型", { ...otherAncestry, api_key_id: "31", api_key_name: "密钥 B" }),
    ],
  };
  totals = Object.fromEntries(Object.entries(lists).map(([path, rows]) => [path, rows.length]));
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/models") return [] as never;
    const url = new URL(path, "http://localhost");
    const name = url.pathname.slice(1);
    const pageIndex = Number(url.searchParams.get("pageIndex"));
    return { items: pageIndex === 1 ? lists[name] : [], totalCount: totals[name], pageIndex } as never;
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  toastInfo = vi.spyOn(toast, "info").mockImplementation(() => "");
  toastDanger = vi.spyOn(toast, "danger").mockImplementation(() => "");
  router = createMemoryRouter([
    { element: createElement(Outlet, { context: new Map() }), children: [
      { path: "/upstream", element: createElement(UpstreamPage) },
    ] },
  ], { initialEntries: ["/upstream"] });
});

afterEach(async () => {
  await act(async () => root.unmount());
  router.dispose();
  container.remove();
  toast.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function frame() {
  await act(async () => vi.advanceTimersToNextFrame());
}

async function render() {
  await act(async () => root.render(createElement(RouterProvider, { router })));
  await frame();
  vi.mocked(api).mockClear();
}

function resource(path: string, id: string) {
  return container.querySelector<HTMLElement>(`[data-resource-row="${path}"][data-resource-id="${id}"]`)!;
}

async function hover(path: string, id: string) {
  hit = resource(path, id);
  expect(hit).not.toBeNull();
  await act(async () => hit!.dispatchEvent(new PointerEvent("pointerover", {
    bubbles: true, clientX: 100, clientY: 350, pointerType: "mouse",
  })));
  context.bezierCurveTo.mockClear();
  await frame();
}

function connected() {
  return [...container.querySelectorAll<HTMLElement>("[data-connected]")]
    .map((row) => `${row.dataset.resourceRow}/${row.dataset.resourceId}`);
}

it("traces only the hovered account, key or model's ancestors by string ID", async () => {
  await render();
  await hover("accounts", "21");
  expect(connected()).toEqual([`sites/${otherSiteId}`, "accounts/21"]);
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(1);

  await hover("api-keys", "30");
  expect(connected()).toEqual([`sites/${siteId}`, "accounts/20", "api-keys/30"]);
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(2);

  await hover("upstream-models", "41");
  expect(connected()).toEqual([`sites/${otherSiteId}`, "accounts/21", "api-keys/31", "upstream-models/41"]);
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(3);
  expect(router.state.location.search).toBe("");
  expect(api).not.toHaveBeenCalled();

  await hover("sites", siteId);
  expect(connected()).toEqual([]);
  expect(context.bezierCurveTo).not.toHaveBeenCalled();
});

it("labels ancestors outside the viewport or loaded pages and reconnects after loading", async () => {
  const key = lists["api-keys"].shift()!;
  totals["api-keys"] = 100;
  positions.set(`sites/${siteId}`, 0);
  positions.set("accounts/20", 800);
  await render();
  await hover("upstream-models", "40");
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(3);
  const labels = () => [...container.querySelectorAll("[data-connection-label]")].map((label) => label.textContent);
  expect(labels()).toEqual(["同名站点 · 上方", "账号 A · 下方", "密钥 A · 尚未加载"]);

  vi.mocked(api).mockResolvedValueOnce({ items: [key], totalCount: 100, pageIndex: 2 });
  const column = container.querySelector('[data-resource-column="api-keys"]')!;
  const more = [...column.querySelectorAll("button")].find((button) => button.textContent === "加载更多")!;
  await act(async () => more.click());
  await frame();
  expect(resource("api-keys", "30").hasAttribute("data-connected")).toBe(true);
  expect(labels()).toEqual(["同名站点 · 上方", "账号 A · 下方"]);
});

it("remeasures on scrolling and resizing, switches to the row under the pointer and clears on leave", async () => {
  await render();
  await hover("upstream-models", "40");
  const original = context.bezierCurveTo.mock.calls.map((call) => [...call]);
  positions.set("accounts/20", 400);
  const list = resource("accounts", "20").parentElement!;
  await act(async () => list.dispatchEvent(new Event("scroll")));
  context.bezierCurveTo.mockClear();
  await frame();
  expect(context.bezierCurveTo.mock.calls).not.toEqual(original);
  expect(context.bezierCurveTo.mock.calls[0][5]).toBe(340);

  hit = resource("upstream-models", "41");
  await act(async () => window.dispatchEvent(new Event("resize")));
  await frame();
  expect(connected()).toEqual([`sites/${otherSiteId}`, "accounts/21", "api-keys/31", "upstream-models/41"]);

  const wrapper = container.querySelector("canvas")!.parentElement!;
  await act(async () => wrapper.dispatchEvent(new PointerEvent("pointerleave")));
  context.bezierCurveTo.mockClear();
  context.clearRect.mockClear();
  await frame();
  expect(connected()).toEqual([]);
  expect(context.bezierCurveTo).not.toHaveBeenCalled();
  expect(context.clearRect).toHaveBeenCalled();
});

it("keeps curve coordinates inside the canvas viewport while panels scroll horizontally", async () => {
  await render();
  await hover("upstream-models", "40");
  horizontalOffset = 500;
  viewportWidth = 500;
  vi.stubGlobal("devicePixelRatio", 2);
  const panels = container.querySelector('[aria-label="上游资源面板，可左右滑动"]')!;
  await act(async () => panels.dispatchEvent(new Event("scroll")));
  context.bezierCurveTo.mockClear();
  await frame();
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(3);
  expect(context.bezierCurveTo.mock.calls[2][4]).toBe(256);
  const labels = [...container.querySelectorAll<HTMLElement>("[data-connection-label]")];
  expect(labels.map((label) => label.textContent)).toEqual(["站点：同名站点 · 左侧", "账号：账号 A · 左侧"]);
  expect(labels.every((label) => Number.parseFloat(label.style.left) >= 0)).toBe(true);
  const canvas = container.querySelector("canvas")!;
  expect(canvas.width).toBe(1000);
  expect(canvas.height).toBe(1200);

  horizontalOffset = 750;
  viewportWidth = 250;
  await act(async () => window.dispatchEvent(new Event("resize")));
  context.bezierCurveTo.mockClear();
  await frame();
  expect(context.bezierCurveTo).toHaveBeenCalledTimes(3);
  expect([...container.querySelectorAll("[data-connection-label]")].map((label) => label.textContent))
    .toEqual(["站点：同名站点 · 左侧", "账号：账号 A · 左侧", "API Key：密钥 A · 左侧"]);
  expect(context.bezierCurveTo.mock.calls[2][4]).toBe(6);
});

function locateButton(path: string, id: string) {
  return resource(path, id).querySelector<HTMLElement>("[data-locate]")!;
}

async function locate(path: string, id: string) {
  const button = locateButton(path, id);
  expect(button).not.toBeNull();
  await act(async () => button.click());
  // Walk frames until the locator releases the buttons instead of guessing a frame count.
  for (let index = 0; index < 60; index += 1) {
    if (!container.querySelector("[data-locate][aria-disabled=true], [data-locate][data-pending=true]"))
      break;
    await frame();
  }
}

function scrolled() {
  return paths.map((path) => {
    const list = container.querySelector<HTMLElement>(`[data-resource-column="${path}"] [data-resource-list]`)!;
    return [path, list.scrollTop];
  });
}

it("adds a locate button only to the lower three columns", async () => {
  await render();
  expect(container.querySelectorAll("article [data-locate]").length).toBe(6);
  expect(resource("sites", siteId).querySelector("[data-locate]")).toBeNull();
  expect(resource("accounts", "20").querySelector("[data-locate]")).not.toBeNull();
});

it.each(["new_api", "sub2api"] as const)(
  "shows the %s icon before an offscreen associated site name",
  async (siteType) => {
    lists.accounts[0] = { ...lists.accounts[0], site_type: siteType };
    positions.set(`sites/${siteId}`, 0);
    await render();
    await hover("accounts", "20");
    const marker = container.querySelector(`[data-connection-label="sites/${siteId}"]`)!;
    const icon = marker.querySelector(`[data-site-type="${siteType}"]`)!;
    const name = marker.querySelector(".truncate")!;
    expect(icon).not.toBeNull();
    expect(name.textContent).toBe("同名站点 · 上方");
    expect(icon.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  },
);

it.each([
  ["new_api", "New API"],
  ["sub2api", "Sub2API"],
] as const)("shows the %s icon in the selectable site title and only the origin below", async (type, label) => {
  const origin = "https://site.example";
  lists.sites[0] = { ...lists.sites[0], site_type: type, origin };
  await render();
  const site = resource("sites", siteId);
  const title = site.querySelector("button[aria-pressed]")!;
  const icon = title.querySelector("svg")!;
  expect(icon.querySelector("title")?.textContent).toBe(label);
  expect(title.getAttribute("aria-description")).toBe(label);
  expect(site.querySelector("p")?.textContent).toBe(origin);
  await act(async () => {
    icon.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(router.state.location.search).toBe(`?site=${siteId}`);
});

it("centers only ancestors and preserves the current list and horizontal scroll positions", async () => {
  positions.set(`sites/${siteId}`, 200);
  positions.set("accounts/20", 700);
  positions.set("api-keys/30", 300);
  positions.set("upstream-models/40", 550);
  await render();
  const currentList = resource("upstream-models", "40").closest<HTMLElement>("[data-resource-list]")!;
  currentList.scrollTop = 120;
  const panels = container.querySelector<HTMLElement>('[aria-label="上游资源面板，可左右滑动"]')!;
  panels.scrollLeft = 120;
  // Stub the lists themselves so the collected options prove no horizontal target is set.
  const listScrolls: ScrollToOptions[] = [];
  for (const list of container.querySelectorAll<HTMLElement>("[data-resource-list]")) {
    list.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      const value = typeof options === "number" ? { left: options, top: y } : (options ?? {});
      listScrolls.push(value);
      list.scrollTop = value.top ?? 0;
    };
  }
  await locate("upstream-models", "40");
  expect(scrolled()).toEqual([["sites", 0], ["accounts", 290], ["api-keys", 0], ["upstream-models", 120]]);
  expect(panels.scrollLeft).toBe(120);
  expect(listScrolls).toHaveLength(3);
  expect(listScrolls.every((options) => options.left === undefined)).toBe(true);
  expect(router.state.location.search).toBe("");
  expect(connected()).toEqual([]);
  expect(context.bezierCurveTo).not.toHaveBeenCalled();
});

it("loads missing ancestor pages before centering", async () => {
  const key = lists["api-keys"].shift()!;
  totals["api-keys"] = 100;
  positions.set("api-keys/30", 800);
  await render();
  vi.mocked(api).mockResolvedValueOnce({ items: [key], totalCount: 100, pageIndex: 2 });
  vi.mocked(api).mockClear();
  await locate("upstream-models", "40");
  expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(["/api-keys?pageIndex=2"]);
  expect(resource("api-keys", "30")).not.toBeNull();
  expect(scrolled().find(([path]) => path === "api-keys")).toEqual(["api-keys", 390]);
});

it("keeps paging while the wanted ancestor is deeper than the next page", async () => {
  const key = lists["api-keys"].shift()!;
  const later = { ...key, id: "32", name: "密钥 C" };
  totals["api-keys"] = 150;
  positions.set("api-keys/30", 700);
  await render();
  vi.mocked(api)
    .mockResolvedValueOnce({ items: [later], totalCount: 150, pageIndex: 2 })
    .mockResolvedValueOnce({ items: [key], totalCount: 150, pageIndex: 3 });
  vi.mocked(api).mockClear();
  await locate("upstream-models", "40");
  expect(vi.mocked(api).mock.calls.map(([path]) => path))
    .toEqual(["/api-keys?pageIndex=2", "/api-keys?pageIndex=3"]);
  expect(resource("api-keys", "30")).not.toBeNull();
  expect(scrolled().find(([path]) => path === "api-keys")).toEqual(["api-keys", 290]);
});

it("warns once when an ancestor is missing and centers what it found", async () => {
  lists["api-keys"].shift();
  totals["api-keys"] = 100;
  positions.set("accounts/20", 500);
  positions.set("upstream-models/40", 700);
  await render();
  vi.mocked(api).mockClear();
  await locate("upstream-models", "40");
  expect(scrolled()).toEqual([["sites", 0], ["accounts", 90], ["api-keys", 0], ["upstream-models", 0]]);
  expect(toastInfo).toHaveBeenCalledTimes(1);
  expect(toastInfo).toHaveBeenCalledWith("未找到关联的站点、账号、API Key");
  expect(toastDanger).not.toHaveBeenCalled();
  // Only the single appended page can be requested; a missing total never loops forever.
  expect(vi.mocked(api).mock.calls.filter(([path]) => path.startsWith("/api-keys?"))).toHaveLength(1);
  expect(connected()).toEqual([]);
});

it("reports a failed page load instead of claiming the rows do not exist", async () => {
  lists["api-keys"].shift();
  totals["api-keys"] = 100;
  await render();
  vi.mocked(api).mockRejectedValueOnce(new Error("网络中断"));
  vi.mocked(api).mockClear();
  await locate("upstream-models", "40");
  expect(toastDanger).toHaveBeenCalledTimes(1);
  expect(toastDanger.mock.calls[0][0]).toContain("网络中断");
  expect(toastInfo).not.toHaveBeenCalled();
});

it("survives an in-row spinner while locating", async () => {
  const spinner = document.createElement("span");
  spinner.setAttribute("role", "status");
  await render();
  resource("sites", siteId).append(spinner);
  vi.mocked(api).mockClear();
  await locate("upstream-models", "40");
  expect(toastInfo).not.toHaveBeenCalled();
  expect(toastDanger).not.toHaveBeenCalled();
  expect(scrolled().some(([path]) => path === "sites")).toBe(true);
});
