// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { TTS_UPSTREAM_UI as capsule } from "./capsule.ts";
import { installUpstreamLogin } from "./upstream-login.ts";

const credentials = {
  userId: "7", accessToken: "synthetic+access/=x", siteType: "sub2api", origin: location.origin,
};

function openLogin(params: Record<string, string>, fetch: typeof globalThis.fetch, ui: typeof capsule | null = null) {
  history.replaceState(null, "", `/dashboard?from=admin#__tts_upstream_login__?${new URLSearchParams(params)}`);
  vi.stubGlobal("stop", vi.fn());
  vi.stubGlobal("fetch", fetch);
  const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
  expect(installUpstreamLogin(ui)).toBe(true);
  expect(location.pathname + location.search + location.hash).toBe("/dashboard?from=admin");
  return replace;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(globalThis, "__TTS_UPSTREAM_LOGIN_SCRIPT__");
  history.replaceState(null, "", "/");
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

it("cleans the fragment before the only Sub2API request and keeps the normal login intact", async () => {
  localStorage.setItem("auth_token", "old-access");
  localStorage.setItem("auth_user", JSON.stringify({ id: 4 }));
  localStorage.setItem("refresh_token", "old-refresh");
  localStorage.setItem("token_expires_at", "123");
  localStorage.setItem("pending_auth_session", "old-pending");
  sessionStorage.setItem("refresh_token", "stale-refresh");
  sessionStorage.setItem("token_expires_at", "1");
  sessionStorage.setItem("pending_auth_session", "stale-pending");
  sessionStorage.setItem("auth_expired", "1");
  const fetch = vi.fn(async () => {
    expect(location.hash).toBe("");
    expect(localStorage.getItem("auth_token")).toBe("old-access");
    return Response.json({ code: 0, data: { id: 7, username: "selected", role: "user", run_mode: "standard" } });
  });
  const root = document.documentElement;
  root.remove();
  try {
    const replace = openLogin(credentials, fetch, capsule);
    expect(document.documentElement.textContent).toContain("验证令牌");
    await vi.waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`${location.origin}/dashboard`));
    expect(document.documentElement.textContent).toContain("免登完成");
  } finally {
    document.documentElement?.remove();
    document.appendChild(root);
  }

  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${location.origin}/api/v1/auth/me`, expect.objectContaining({
    headers: expect.objectContaining({ Authorization: `Bearer ${credentials.accessToken}` }),
    method: "GET", credentials: "omit", redirect: "error", cache: "no-store",
  }));
  expect(localStorage.getItem("auth_token")).toBe("old-access");
  expect(localStorage.getItem("auth_user")).toBe(JSON.stringify({ id: 4 }));
  expect(localStorage.getItem("refresh_token")).toBe("old-refresh");
  expect(localStorage.getItem("token_expires_at")).toBe("123");
  expect(localStorage.getItem("pending_auth_session")).toBe("old-pending");
  expect(sessionStorage.getItem("auth_token")).toBe(credentials.accessToken);
  expect(JSON.parse(sessionStorage.getItem("auth_user")!)).toEqual({ id: 7, username: "selected", role: "user" });
  expect(sessionStorage.getItem("refresh_token")).toBeNull();
  expect(sessionStorage.getItem("token_expires_at")).toBeNull();
  expect(sessionStorage.getItem("pending_auth_session")).toBeNull();
  expect(sessionStorage.getItem("auth_expired")).toBeNull();
});

it("isolates two same-origin Sub2API tabs across reloads, profile changes and logout", async () => {
  const shared = localStorage;
  shared.setItem("auth_token", "normal");
  shared.setItem("theme", "light");

  function loadPage(tab: Storage) {
    // 新文档启动时先恢复浏览器提供的共享 localStorage。
    vi.stubGlobal("localStorage", shared);
    vi.stubGlobal("sessionStorage", tab);
    installUpstreamLogin(null);
    return localStorage;
  }

  async function login(id: number) {
    const tab = new Storage();
    loadPage(tab);
    expect(localStorage).toBe(shared);
    const fetch = vi.fn(async () => Response.json({ code: 0, data: { id } }));
    const replace = openLogin({ ...credentials, userId: String(id), accessToken: `test-${id}` }, fetch);
    await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
    replace.mockRestore();
    expect(loadPage(tab)).toBe(tab);
    expect(globalThis.fetch).toBe(fetch);
    expect(fetch).toHaveBeenCalledOnce();
    return tab;
  }

  const a = await login(7);
  const b = await login(8);
  b.setItem("theme", "dark");
  b.setItem("auth_user", JSON.stringify({ id: 8, username: "updated" }));
  expect(loadPage(a).getItem("auth_token")).toBe("test-7");
  expect(localStorage.getItem("auth_user")).toBe(JSON.stringify({ id: 7 }));
  expect(localStorage.getItem("theme")).toBeNull();
  localStorage.removeItem("auth_token");
  localStorage.removeItem("auth_user");
  expect(loadPage(a).getItem("auth_token")).toBeNull();
  expect(loadPage(b).getItem("auth_token")).toBe("test-8");
  expect(localStorage.getItem("auth_user")).toBe(JSON.stringify({ id: 8, username: "updated" }));
  expect(localStorage.getItem("theme")).toBe("dark");
  expect(loadPage(new Storage()).getItem("auth_token")).toBe("normal");
  expect(localStorage.getItem("theme")).toBe("light");
});

it("keeps the tab's Sub2API token visible to same-origin embedded frames", () => {
  const shared = localStorage;
  shared.setItem("auth_token", "other-tab-access");
  const tab = new Storage();
  tab.setItem("tts-upstream-login", JSON.stringify({
    siteType: "sub2api", origin: location.origin,
  }));
  tab.setItem("auth_token", "selected-tab-access");
  vi.stubGlobal("localStorage", shared);
  vi.stubGlobal("sessionStorage", tab);

  expect(installUpstreamLogin(null)).toBe(true);
  expect(localStorage).toBe(tab);
  expect(localStorage.getItem("auth_token")).toBe("selected-tab-access");
  expect(shared.getItem("auth_token")).toBe("other-tab-access");
});

it("stops the page if the browser refuses tab isolation", async () => {
  const replace = openLogin(credentials, async () => Response.json({ code: 0, data: { id: 7 } }));
  await vi.waitFor(() => expect(replace).toHaveBeenCalledOnce());
  const stop = vi.fn();
  const page = { stop, fetch, XMLHttpRequest, Storage, sessionStorage };
  Object.defineProperty(page, "localStorage", { value: localStorage, configurable: false });
  vi.stubGlobal("unsafeWindow", page);
  expect(installUpstreamLogin(null)).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(document.body.textContent).toContain("无法隔离");
});

it.each([
  { origin: "https://other.example" }, { userId: "0" }, { accessToken: "bad\nheader" }, { siteType: "unknown" },
])("clears a malformed or redirected login link without sending credentials: %o", async invalid => {
  const fetch = vi.fn();
  const replace = openLogin({ ...credentials, ...invalid }, fetch);
  await vi.waitFor(() => expect(document.body.textContent).toContain("免登失败"));
  expect(fetch).not.toHaveBeenCalled();
  expect(localStorage.getItem("auth_token")).toBeNull();
  expect(sessionStorage.getItem("auth_token")).toBeNull();
  expect(sessionStorage.getItem("tts-upstream-login")).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it.each([200, 401])("preserves the old session if the selected user cannot be verified (HTTP %s)", async status => {
  localStorage.setItem("auth_user", JSON.stringify({ id: 4 }));
  localStorage.setItem("auth_token", "old-access");
  localStorage.setItem("refresh_token", "old-refresh");
  localStorage.setItem("pending_auth_session", "old-pending");
  const fetch = vi.fn(async () => Response.json({ code: 0, data: { id: 4 } }, { status }));
  const replace = openLogin(credentials, fetch);
  await vi.waitFor(() => expect(document.body.textContent).toContain("免登失败"));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(replace).not.toHaveBeenCalled();
  expect(localStorage.getItem("auth_user")).toBe(JSON.stringify({ id: 4 }));
  expect(localStorage.getItem("auth_token")).toBe("old-access");
  expect(localStorage.getItem("refresh_token")).toBe("old-refresh");
  expect(localStorage.getItem("pending_auth_session")).toBe("old-pending");
  expect(sessionStorage.getItem("auth_token")).toBeNull();
  expect(sessionStorage.getItem("tts-upstream-login")).toBeNull();
});

it("keeps the original New API fragment working with its tab-local PAT session", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { id: 8, username: "other", role: 1 } }));
  const replace = openLogin({ userId: "8", accessToken: "synthetic-pat" }, fetch);
  await vi.waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`${location.origin}/profile`));
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/api/user/auth/logout", "/api/user/self",
  ]);
  expect(JSON.parse(sessionStorage.getItem("tts-upstream-login")!)).toMatchObject({
    phase: "active", userId: "8", accessToken: "synthetic-pat",
  });
  expect(localStorage.getItem("auth_token")).toBeNull();
});
