// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Outlet, RouterProvider } from "react-router";
import { toast } from "@heroui/react";
import { expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import UpstreamPage from "./index";
import { createKeyGroupCache } from "./keyGroups";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

const groups = (...names: string[]) => names.map(name => ({ id: name, name }));

it("shares pending group requests per account and retries after failure or expiry", async () => {
  const cache = createKeyGroupCache();
  const request = vi.mocked(api);
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    request.mockResolvedValueOnce({ groups: groups("a") })
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ groups: groups("b") })
      .mockResolvedValueOnce({ groups: groups("a2") })
      .mockResolvedValueOnce({ groups: groups("b2") });
    const first = cache.load("20");
    expect(cache.load("20")).toBe(first);
    await expect(cache.load("21")).rejects.toThrow("unavailable");
    await expect(cache.load("21")).resolves.toEqual(groups("b"));
    await expect(cache.load("20")).resolves.toEqual(groups("a"));
    cache.invalidate("20");
    await expect(cache.load("20")).resolves.toEqual(groups("a2"));
    await expect(cache.load("21")).resolves.toEqual(groups("b"));
    now.mockReturnValue(1000 + 5 * 60_000);
    await expect(cache.load("21")).resolves.toEqual(groups("b2"));
  } finally {
    now.mockRestore();
    request.mockReset();
  }
});

it("requires an account and a non-auto group, then selects the new key and follows its default name on edit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(toast, "success").mockReturnValue("");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const router = createMemoryRouter([
    { element: createElement(Outlet, { context: new Map() }), children: [
      { path: "/upstream", element: createElement(UpstreamPage) },
    ] },
  ], { initialEntries: ["/upstream"] });
  const key = { id: "9007199254740993", account_id: "20", name: "DEFAULT - vip", enabled: true, upstream_status: 1 };
  let created = false;
  vi.mocked(api).mockImplementation(async (path, options) => {
    if (path === "/models") return [];
    if (path === "/accounts/20/groups") return { groups: groups("auto", "vip", "regular") };
    if (path === "/api-keys" && options?.method === "POST") {
      created = true;
      return { id: key.id };
    }
    if (path === `/api-keys/${key.id}`) {
      if (options?.method === "DELETE") created = false;
      return { ...key, group: "vip" };
    }
    const items = created && path.startsWith("/api-keys?") ? [key] : [];
    return { items, totalCount: items.length, pageIndex: 1 };
  });
  const create = () => container.querySelector<HTMLButtonElement>('[data-resource-column="api-keys"] button')!;
  const save = () => document.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
  const name = () => document.querySelector<HTMLInputElement>('form input[type="text"]')!;
  async function choose(value: string) {
    const select = document.querySelector<HTMLSelectElement>("form select")!;
    expect([...select.options].map(item => item.value)).toEqual(["", "vip", "regular"]);
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  try {
    await act(async () => root.render(createElement(RouterProvider, { router })));
    expect(create().disabled).toBe(true);
    await act(async () => router.navigate("/upstream?account=20"));
    await act(async () => create().click());
    expect(save().disabled).toBe(true);
    await choose("vip");
    expect(name().placeholder).toBe(key.name);
    await act(async () => save().click());
    expect(api).toHaveBeenCalledWith("/api-keys", { method: "POST", body: JSON.stringify({ name: "", group: "vip", accountId: "20" }) });
    expect(router.state.location.search).toBe(`?account=20&key=${key.id}`);
    await act(async () => container.querySelector<HTMLButtonElement>('[data-resource-row="api-keys"] button[aria-label="编辑"]')!.click());
    const groupRequests = () => vi.mocked(api).mock.calls.filter(([path]) => path.endsWith("/groups"));
    expect(groupRequests()).toHaveLength(1);
    expect(name().placeholder).toBe(key.name);
    expect(name().value).toBe("");
    await choose("regular");
    expect(name().placeholder).toBe("DEFAULT - regular");
    await act(async () => save().click());
    expect(api).toHaveBeenCalledWith(`/api-keys/${key.id}`, { method: "PATCH", body: JSON.stringify({ name: "", group: "regular" }) });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-resource-row="api-keys"] button[aria-label="删除"]')!.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')]
      .find((button) => button.textContent === "删除")!;
    await act(async () => confirm.click());
    expect(router.state.location.search).toBe("?account=20");
    expect(container.querySelector('[data-resource-row="api-keys"]')).toBeNull();
    const refresh = [...container.querySelectorAll<HTMLButtonElement>("header button")]
      .find((button) => button.textContent.trim() === "刷新")!;
    await act(async () => refresh.click());
    await act(async () => create().click());
    expect(groupRequests()).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    router.dispose();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
