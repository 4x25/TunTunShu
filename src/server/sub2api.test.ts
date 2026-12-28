import { afterEach, expect, it, vi } from "vitest";
import { identifySite } from "../shared/upstream.ts";
import { FIXED_USER_AGENT } from "./request-headers.ts";
import * as sub from "./sub2api.ts";

const auth = { origin: "https://test.example", user_id: "7", access_token: "synthetic" };
const ok = (data: unknown) => Response.json({ code: 0, data });
const key = { id: 9, user_id: 7, key: "test-key", name: "test", group_id: 3, status: "active" };
const first = { items: [key], total: 2, page: 1, pages: 2, page_size: 1 };

afterEach(() => vi.unstubAllGlobals());

it("uses the browser's default User-Agent for both renewal and profile requests", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(ok({ access_token: "access", refresh_token: "refresh", expires_in: 3600 }))
    .mockResolvedValueOnce(ok({ id: 7, username: "example", balance: 1 }));
  vi.stubGlobal("fetch", fetch);
  await sub.rotate(auth.origin, "synthetic");
  await sub.profile(auth);
  expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("user-agent")))
    .toEqual([FIXED_USER_AGENT, FIXED_USER_AGENT]);
});

it("applies site request headers to Sub2API account requests", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(ok([]));
  vi.stubGlobal("fetch", fetch);
  await sub.keyGroups({ ...auth, request_headers: {
    Authorization: "Bearer override", "X-Test": "sub-header",
  } });
  const headers = new Headers(fetch.mock.calls[0][1]?.headers);
  expect(headers.get("authorization")).toBe("Bearer override");
  expect(headers.get("x-test")).toBe("sub-header");
});

it("checks Sub2API health using public settings without requiring /health", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(ok({
    site_name: "Legacy Sub", site_subtitle: "Sub site", api_base_url: "https://sub.example",
  }));
  vi.stubGlobal("fetch", fetch);
  await expect(sub.siteStatus({ origin: auth.origin })).resolves.toEqual({
    system_name: "Legacy Sub", quota_per_unit: 1_000_000, checkin_enabled: false,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(new URL(String(fetch.mock.calls[0][0])).pathname).toBe("/api/v1/settings/public");
});

it("recognizes both protocols from their public settings and ignores fallback HTML", async () => {
  const read = vi.fn()
    .mockResolvedValueOnce({ success: true, data: { system_name: "New", version: "1" } })
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ code: 0, data: {
      site_name: "Sub", site_subtitle: "Sub site", api_base_url: "https://sub.example",
    } });
  await expect(identifySite(read)).resolves.toEqual({ siteType: "new_api", name: "New" });
  await expect(identifySite(read)).resolves.toEqual({ siteType: "sub2api", name: "Sub" });
  expect(read.mock.calls.flat()).toEqual(["/api/status", "/api/status", "/api/v1/settings/public"]);
  await expect(identifySite(async path => path === "/api/status"
    ? null
    : { code: 0, data: {
      site_name: "Legacy Sub", api_base_url: "https://api.example", site_subtitle: "Legacy",
    } })).resolves.toEqual({ siteType: "sub2api", name: "Legacy Sub" });
  await expect(identifySite(async path => path === "/api/status"
    ? null
    : { code: 0, data: {
      site_name: "Incomplete Sub", site_subtitle: "Missing base URL",
    } })).resolves.toBeNull();
  await expect(identifySite(async () => ({ code: 1, data: { site_name: "Error", version: "1" } }))).resolves.toBeNull();
});

it("renews two hours early, at half-life for short tokens, or after 22 hours", () => {
  const hour = 3_600_000;
  for (const [lifetime, due] of [[24, 22], [48, 22], [6, 4], [1, 0.5]]) {
    const expires = new Date(lifetime * hour);
    expect(sub.renewalDue(expires, new Date(0), due * hour - 1)).toBe(false);
    expect(sub.renewalDue(expires, new Date(0), due * hour)).toBe(true);
  }
  expect(sub.renewalDue(null, null)).toBe(true);
});

it("requires a successful envelope and never echoes credentials on authentication failure", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 1, reason: "REFRESH_TOKEN_INVALID", message: "synthetic" }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: {} }, { status: 429 }))
    .mockResolvedValueOnce(ok({ requires_2fa: true }))
    .mockResolvedValueOnce(Response.json({ code: 403, reason: "CAPTCHA_REQUIRED" }, { status: 403 }));
  vi.stubGlobal("fetch", fetch);
  await expect(sub.rotate(auth.origin, "synthetic")).rejects.toThrow("登录失败，需人工处理");
  await expect(sub.rotate(auth.origin, "synthetic")).rejects.toMatchObject({ code: "unavailable" });
  await expect(sub.rotate(auth.origin, "synthetic")).rejects.toMatchObject({ code: "manual_required" });
  await expect(sub.rotate(auth.origin, "synthetic")).rejects.toMatchObject({ code: "manual_required" });
});

it("reports IP/UA session binding failures with an actionable code", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(
    { code: 401, reason: "SESSION_BINDING_MISMATCH" },
    { status: 401 },
  )));
  await expect(sub.rotate(auth.origin, "synthetic")).rejects.toMatchObject({
    status: 409,
    code: "session_binding_mismatch",
    message: expect.stringContaining("会话 IP/UA 不匹配"),
  });
});

it.each([{ code: "TOKEN_EXPIRED" }, { code: 401, reason: "TOKEN_EXPIRED" }])(
  "treats explicit JWT expiry as recoverable for reads only: %j", async error => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(error, { status: 401 })));
    await expect(sub.usage(auth)).rejects.toMatchObject({ code: "jwt_expired" });
    await expect(sub.rotate(auth.origin, "synthetic")).rejects.toMatchObject({ code: "manual_required" });
  },
);

it("keeps expired and exhausted keys but rejects incomplete, repeated or foreign pages", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const second = { ...key, id: 10, key: "test-key-2", status: "expired" };
  for (const items of [[], [key], [{ ...second, key: "***" }], [{ ...second, user_id: 8 }]]) {
    fetch.mockResolvedValueOnce(ok(first)).mockResolvedValueOnce(ok({ ...first, page: 2, items }));
    await expect(sub.listTokens(auth)).rejects.toThrow();
  }
  fetch.mockResolvedValueOnce(ok({ ...first, items: [{ ...key, status: "quota_exhausted" }] }))
    .mockResolvedValueOnce(ok({ ...first, page: 2, items: [second] }));
  await expect(sub.listTokens(auth)).resolves.toMatchObject([{ status: 4 }, { status: 3 }]);
});

it("uses available numeric groups, preserves other Key settings and verifies the resulting status", async () => {
  const groups = [{ id: 3, name: "Premium" }, { id: 4, name: "Offline", status: "disabled" }];
  const fetch = vi.fn()
    .mockResolvedValueOnce(ok(groups)).mockResolvedValueOnce(ok(key))
    .mockResolvedValueOnce(ok(groups)).mockResolvedValueOnce(ok(key))
    .mockResolvedValueOnce(ok({ ...key, status: "disabled" }))
    .mockResolvedValueOnce(ok(key)).mockResolvedValueOnce(ok(groups));
  vi.stubGlobal("fetch", fetch);
  await sub.createKey(auth, { group: "3" });
  await sub.updateKey(auth, "9", { group: "3", name: "Renamed" });
  await expect(sub.updateKey(auth, "9", { enabled: false })).resolves.toMatchObject({ status: 2 });
  await expect(sub.updateKey(auth, "9", { enabled: false })).rejects.toThrow("不同的 Key 状态");
  await expect(sub.createKey(auth, { group: "4" })).rejects.toThrow("可用的分组");
  expect(fetch.mock.calls.filter(([, options]) => options.body).map(([, options]) => JSON.parse(options.body))).toEqual([
    { group_id: 3, name: "DEFAULT - Premium" }, { group_id: 3, name: "Renamed" },
    { status: "inactive" }, { status: "inactive" },
  ]);
});
