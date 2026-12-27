// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { detectUpstream, runQuickEntry } from "./quick-entry.ts";
import { ensureSub2ApiKeys } from "./sub2api.ts";
import { toast } from "./toast.ts";

vi.mock("./config.ts", () => ({ config: { baseUrl: "https://admin.example", key: "synthetic" } }));
vi.mock("./toast.ts", () => ({ toast: vi.fn() }));
vi.mock("./capsule.ts", () => ({ TTS_UPSTREAM_UI: { progress: vi.fn(), showIdle: vi.fn() } }));

const user = { id: 7, username: "Sub User", role: "user" };
const apiKey = (id: number, groupId: number) => ({
  id, user_id: user.id, group_id: groupId, name: `DEFAULT - Group ${groupId}`,
  status: "active", key: `sub-key-${id}`,
});
const ok = (data: unknown) => Response.json({ code: 0, data });

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("creates Sub2API keys, saves the site and account, and stays on the current page", async () => {
  localStorage.setItem("auth_token", "synthetic-access");
  localStorage.setItem("refresh_token", "synthetic-refresh");
  localStorage.setItem("auth_user", JSON.stringify(user));
  const keys: ReturnType<typeof apiKey>[] = [];
  let idempotency = 0;
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname === "/api/status") return Response.json({ success: false });
    if (url.pathname === "/api/v1/settings/public")
      return ok({ site_name: "Sub", site_subtitle: "Sub site", api_base_url: "https://sub.example" });
    if (url.pathname === "/api/v1/auth/me") return ok(user);
    if (url.pathname === "/api/v1/groups/available")
      return ok([
        { id: 12, name: "Group 12", status: "active" },
        { id: 13, name: "Group 13", status: "active" },
        { id: 14, name: "Disabled", status: "inactive" },
      ]);
    if (url.pathname === "/api/v1/keys" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      keys.push(apiKey(keys.length + 1, body.group_id));
      return ok(keys.at(-1));
    }
    if (url.pathname === "/api/v1/keys" && init?.method !== "POST")
      return ok({
        items: keys,
        total: keys.length,
        page: Number(url.searchParams.get("page")),
        page_size: 100,
        pages: keys.length ? 1 : 0,
      });
    throw new Error(`Unexpected upstream request: ${init?.method ?? "GET"} ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("crypto", { randomUUID: () => `synthetic-operation-${++idempotency}` });

  const ttsRequests: Array<{ method: string; path: string; body?: unknown }> = [];
  const request = vi.fn((options: {
    method: string;
    url: string;
    data?: string;
    onload: (response: { status: number; responseText: string }) => void;
  }) => {
    const url = new URL(options.url);
    const body = options.data ? JSON.parse(options.data) : undefined;
    ttsRequests.push({ method: options.method, path: url.pathname + url.search, body });
    let result: unknown;
    if (options.method === "GET" && url.pathname === "/api/sites")
      result = { items: [], pageIndex: 1, pageSize: 50, totalCount: 0 };
    else if (options.method === "POST" && url.pathname === "/api/sites") {
      result = { id: "9007199254740993" };
      localStorage.setItem("refresh_token", "rotated-refresh");
    } else if (options.method === "POST" && url.pathname === "/api/accounts")
      result = { id: "23", updated: false };
    else throw new Error(`Unexpected TunTunShu request: ${options.method} ${url.pathname}`);
    options.onload({ status: 200, responseText: JSON.stringify(result) });
  });
  const open = vi.fn();
  vi.stubGlobal("GM_xmlhttpRequest", request);
  vi.stubGlobal("GM_openInTab", open);

  const site = await detectUpstream();
  expect(site).toEqual({ siteType: "sub2api", name: "Sub" });
  await runQuickEntry(site!);

  expect(keys).toHaveLength(2);
  expect(ttsRequests).toEqual([
    { method: "GET", path: `/api/sites?siteQ=${encodeURIComponent(location.origin)}&pageSize=50&pageIndex=1`, body: undefined },
    { method: "POST", path: "/api/sites", body: {
      origin: location.origin, siteType: "sub2api", detectedName: "Sub",
    } },
    { method: "POST", path: "/api/accounts", body: {
      siteId: "9007199254740993", siteOrigin: location.origin, refreshToken: "rotated-refresh",
    } },
  ]);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => [
    JSON.parse(String(init?.body)), new Headers(init?.headers).get("Idempotency-Key"),
  ])).toEqual([
    [{ name: "DEFAULT - Group 12", group_id: 12 }, "synthetic-operation-1"],
    [{ name: "DEFAULT - Group 13", group_id: 13 }, "synthetic-operation-2"],
  ]);
  expect(open).not.toHaveBeenCalled();
  expect(toast).toHaveBeenCalledExactlyOnceWith("已录入 · 已创建 2 个 API Key", true);
});

it("does not create default keys when the complete upstream list is non-empty", async () => {
  const fetch = vi.fn(async () => ok({
    items: [apiKey(1, 12)], total: 1, page: 1, page_size: 100, pages: 1,
  }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("location", { origin: "https://sub.example" });

  await expect(ensureSub2ApiKeys({
    accessToken: "synthetic-access", refreshToken: "synthetic-refresh", userId: "7",
  })).resolves.toEqual({ created: 0, existing: 1 });
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://sub.example/api/v1/keys?page=1&page_size=100",
    expect.objectContaining({ method: "GET" }),
  );
});

it("refuses to create keys when the upstream reports an incomplete empty snapshot", async () => {
  const fetch = vi.fn(async () => ok({
    items: [], total: 1, page: 1, page_size: 100, pages: 1,
  }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("location", { origin: "https://sub.example" });

  await expect(ensureSub2ApiKeys({
    accessToken: "synthetic-access", refreshToken: "synthetic-refresh", userId: "7",
  })).rejects.toThrow("列表不完整");
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    "https://sub.example/api/v1/keys?page=1&page_size=100",
    expect.objectContaining({ method: "GET" }),
  );
});
