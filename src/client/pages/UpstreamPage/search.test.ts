// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import UpstreamPage from "./index";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

it("keeps rapid typing local and commits the full search after a pause", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const router = createMemoryRouter([
    { element: createElement(Outlet, { context: new Map() }), children: [
      { path: "/upstream", element: createElement(UpstreamPage) },
    ] },
  ], { initialEntries: ["/upstream?site=3&siteQ=old", "/upstream"] });
  vi.mocked(api).mockImplementation(async (path) => path === "/models"
    ? [] as never
    : { items: [], totalCount: 0, pageIndex: 1 } as never);
  const field = (name: string) => container.querySelector<HTMLInputElement>(`input[placeholder="搜索${name}"]`)!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  function type(name: string, value: string) {
    const input = field(name);
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }

  try {
    await act(async () => root.render(createElement(RouterProvider, { router })));
    vi.mocked(api).mockClear();
    for (const value of ["a", "as", "asd"]) {
      await act(async () => type("站点", value));
      expect(field("站点").value).toBe(value);
    }
    await act(async () => type("账号", "test"));
    expect(router.state.location.search).toBe("");
    expect(api).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(router.state.location.search).toBe("?siteQ=asd&accountQ=test");
    expect(api).toHaveBeenCalledWith("/sites?siteQ=asd&accountQ=test&includeRequestHeaders=true&pageIndex=1", expect.anything());

    await act(async () => type("站点", "pending"));
    const clear = [...container.querySelectorAll("button")].find((button) => button.textContent === "清除筛选")!;
    await act(async () => clear.click());
    expect(field("站点").value).toBe("");
    expect(field("账号").value).toBe("");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(router.state.location.search).toBe("");

    await act(async () => router.navigate(-1));
    expect(field("站点").value).toBe("old");
    expect(router.state.location.search).toBe("?site=3&siteQ=old");
  } finally {
    await act(async () => root.unmount());
    router.dispose();
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
