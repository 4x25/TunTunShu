// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { toast } from "@heroui/react";
import { afterEach, expect, it, vi } from "vitest";
import { api, tokenKey } from "../../lib/api";
import AppRoutes from "../../routes";
import { scriptVersion } from "../../../shared/script.ts";

vi.mock("../../lib/api", () => ({ api: vi.fn(), tokenKey: "tts-auth", logout: vi.fn() }));

const origin = "https://sub.example";
const site = { id: "9007199254740993", site_type: "sub2api", name: "Sub", origin, enabled: true, status: "healthy" };
const account = {
  id: "23", site_type: site.site_type, site_id: site.id, site_origin: origin, user_id: "7", name: "Me",
  enabled: true, status: "healthy", quota: "8125000", used_quota: "1234567", quota_per_unit: 1_000_000,
  site_checkin_enabled: false, checkin_status: "disabled",
};

const input = (type: string) => document.querySelector<HTMLInputElement>(`form input[type="${type}"]`)!;
const save = () => document.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
const change = (type: string, value: string) => act(async () => {
  const field = input(type);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

async function mount(path: string, updated = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("__TTS_UPSTREAM_LOGIN_SCRIPT__", scriptVersion);
  vi.spyOn(toast, "success").mockReturnValue("");
  let enrolled = false;
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (url === "/models") return [];
    if (url === `/sites/${site.id}?summary=true`) return site;
    if (url === "/sites/probe-name") return { siteType: site.site_type, name: site.name };
    if (url === "/sites" && options?.method === "POST") return { id: site.id };
    if (url === "/accounts" && options?.method === "POST") {
      enrolled = true;
      return { id: account.id, updated };
    }
    if (url === `/accounts/${account.id}/credentials`)
      return { origin, site_type: site.site_type, user_id: account.user_id, access_token: "synthetic+access/=x" };
    const items = enrolled && url.startsWith("/accounts?") ? [account] : [];
    return { items, totalCount: items.length, pageIndex: 1 };
  });
  const router = createMemoryRouter([{ path: "*", element: createElement(AppRoutes) }], { initialEntries: [path] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(RouterProvider, { router })));
  return { router, async close() {
    await act(async () => root.unmount());
    container.remove();
    router.dispose();
  } };
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(api).mockReset();
});

it("detects the type and name together, then saves the selection", async () => {
  localStorage.setItem(tokenKey, "test-admin");
  const page = await mount("/upstream");
  try {
    await act(async () => document.querySelector<HTMLButtonElement>('[data-resource-column="sites"] button')!.click());
    await change("url", origin);
    const detect = [...document.querySelectorAll<HTMLButtonElement>("form button")].find(item => item.textContent === "自动识别")!;
    await act(async () => detect.click());
    expect(document.querySelector<HTMLSelectElement>("form select")?.value).toBe("sub2api");
    expect(input("text").value).toBe(site.name);
    await act(async () => save().click());
    expect(vi.mocked(api).mock.calls.filter(([, options]) => options?.method === "POST")
      .map(([url, options]) => [url, JSON.parse(String(options?.body))])).toEqual([
      ["/sites/probe-name", { origin }],
      ["/sites", { name: "Sub", origin, siteType: "sub2api", remark: null }],
    ]);
  } finally {
    await page.close();
  }
});

it.each([false, true])("saves a Sub2API account without task polling (updated=%s)", async updated => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true })));
  const tab = { opener: window, document: document.implementation.createHTMLDocument(), location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
  const page = await mount(`/upstream?site=${site.id}&enroll=sub2api`, updated);
  try {
    expect(page.router.state.location.pathname).toBe("/login");
    await change("password", "test-admin");
    await act(async () => save().click());
    expect(document.querySelector("form")?.textContent).toContain("Refresh Token");
    await change("password", "synthetic-refresh");
    expect(document.querySelector("form")?.textContent).not.toMatch(/用户 ID|自动获取/);
    await act(async () => save().click());
    expect(page.router.state.location.search).toBe(`?site=${site.id}&account=${account.id}`);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith(updated ? "已更新" : "已录入");
    const row = document.querySelector('[data-resource-row="accounts"]')!;
    expect(row.textContent).toContain("余 $8.13 · 已用 $1.23");
    expect(row.querySelector<HTMLButtonElement>('button[aria-label="签到：未开放"]')?.disabled).toBe(true);
    await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="登录"]')!.click());
    expect(open).toHaveBeenCalledExactlyOnceWith("about:blank", "_blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).toHaveBeenCalledTimes(1);
    const target = new URL(tab.location.replace.mock.calls[0][0]);
    expect(target.origin + target.pathname + target.search).toBe(`${origin}/dashboard`);
    expect(target.hash).toMatch(/^#__tts_upstream_login__\?/);
    expect(Object.fromEntries(new URLSearchParams(target.hash.split("?")[1]))).toEqual({
      userId: "7", accessToken: "synthetic+access/=x", siteType: "sub2api", origin,
    });
    expect(vi.mocked(api).mock.calls.filter(([url]) => url.startsWith("/accounts") && !url.includes("?")))
      .toEqual([["/accounts", { method: "POST", body: JSON.stringify({
        name: null, siteId: site.id, siteOrigin: origin, refreshToken: "synthetic-refresh",
      }) }], [`/accounts/${account.id}/credentials`]]);
    expect(vi.mocked(api).mock.calls.some(([url]) => url.startsWith("/tasks/"))).toBe(false);
  } finally {
    await page.close();
  }
});
