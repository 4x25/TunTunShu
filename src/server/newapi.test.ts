import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKey,
  deleteKey,
  keyDetail,
  keyGroups,
  keySettings,
  listTokens,
  newApi,
  originInput,
  revealKeys,
  setUpstreamKeyEnabled,
  updateKey,
} from "./newapi.ts";
import { isScopedAccessToken } from "../shared/newapi.ts";

const auth = {
  origin: "https://upstream.example",
  access_token: "test-token",
  user_id: "17",
};
const ok = (data: unknown) => Response.json({ success: true, data });

afterEach(() => vi.unstubAllGlobals());

describe("new-api", () => {
  it("applies site request headers after generated authentication and User-Agent headers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(ok({ id: 17 }));
    vi.stubGlobal("fetch", fetch);
    await newApi({
      ...auth,
      request_headers: { authorization: "Bearer override", "User-Agent": "custom-agent", "X-Test": "1" },
    }, "/api/user/self");
    const headers = new Headers(fetch.mock.calls[0][1]?.headers);
    expect(headers.get("authorization")).toBe("Bearer override");
    expect(headers.get("user-agent")).toBe("custom-agent");
    expect(headers.get("x-test")).toBe("1");
    expect(headers.get("new-api-user")).toBe(auth.user_id);
  });

  it("only accepts selectable groups from the account and respects the upstream byte limit", async () => {
    const fetch = vi.fn(async () => ok({ auto: {}, "": {}, vip: {} }));
    vi.stubGlobal("fetch", fetch);
    await expect(keyGroups(auth)).resolves.toEqual(["vip"]);
    for (const group of ["auto", " ", "unavailable"]) {
      await expect(keySettings(auth, { group })).rejects.toThrow("可用的分组");
    }
    await expect(keySettings(auth, { group: "vip", name: "名".repeat(17) })).rejects.toThrow("50 字节");
  });

  it("identifies a new default key among existing namesakes when POST returns no ID", async () => {
    const existing = { name: "DEFAULT - vip", id: 7, group: "vip", status: 1 };
    const fetch = vi.fn()
      .mockResolvedValueOnce(ok({ vip: {} }))
      .mockResolvedValueOnce(ok({ items: [existing], total: 1 }))
      .mockResolvedValueOnce(ok(undefined))
      .mockResolvedValueOnce(ok({ items: [existing, { ...existing, id: 9, key: "****" }], total: 2 }))
      .mockResolvedValueOnce(ok({ keys: { 9: "test-new" } }));
    vi.stubGlobal("fetch", fetch);
    const settings = await keySettings(auth, { name: "  ", group: "vip" });
    await expect(createKey(auth, settings)).resolves.toMatchObject({ id: 9, key: "test-new" });
    expect(fetch.mock.calls[2][0]).toBe(`${auth.origin}/api/token/`);
    expect(fetch.mock.calls[2][1].method).toBe("POST");
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
      name: "DEFAULT - vip", group: "vip", expired_time: -1, unlimited_quota: true,
      remain_quota: 0, allow_user_quota_query: true,
    });
    expect(JSON.parse(fetch.mock.calls[4][1].body)).toEqual({ ids: [9] });
  });

  it("does not select a key if concurrent creations cannot be distinguished", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(ok({ vip: {} }))
      .mockResolvedValueOnce(ok({ items: [], total: 0 }))
      .mockResolvedValueOnce(ok(undefined))
      .mockResolvedValueOnce(ok({ items: [5, 6].map(id => ({ id, name: "DEFAULT - vip", status: 1 })), total: 2 }));
    vi.stubGlobal("fetch", fetch);
    await expect(createKey(auth, await keySettings(auth, { group: "vip" }))).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("preserves model and IP restrictions on edit and sends no status or secret", async () => {
    const restrictions = { model_limits_enabled: true, model_limits: "alpha,beta", allow_ips: "192.0.2.1" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(ok({ vip: {} }))
      .mockResolvedValueOnce(ok({ id: 9, group: "auto", name: "old", status: 2, key: "****",
        allow_user_quota_query: false, expired_time: 99, unlimited_quota: false, ...restrictions }))
      .mockResolvedValueOnce(ok(undefined))
      .mockResolvedValueOnce(Response.json({ success: false, message: "delete rejected" }));
    vi.stubGlobal("fetch", fetch);
    const settings = await keySettings(auth, { name: "  新名称 ", group: "vip" });
    await updateKey(auth, await keyDetail(auth, "9"), settings);
    expect(fetch.mock.calls[2][0]).toBe(`${auth.origin}/api/token/`);
    expect(fetch.mock.calls[2][1].method).toBe("PUT");
    expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({
      id: 9, name: "新名称", group: "vip", ...restrictions, expired_time: -1,
      unlimited_quota: true, remain_quota: 0, allow_user_quota_query: true,
    });
    await expect(deleteKey(auth, "9")).rejects.toThrow("delete rejected");
    expect(fetch).toHaveBeenLastCalledWith(`${auth.origin}/api/token/9`, expect.objectContaining({ method: "DELETE" }));
  });

  it("normalizes a pure origin and rejects credentials and paths", () => {
    expect(originInput.parse(" https://Example.com:443/ ")).toBe(
      "https://example.com",
    );
    for (const origin of [
      "https://name:pass@example.com",
      "https://example.com/site",
      "https://example.com/?a=1",
    ]) {
      expect(originInput.safeParse(origin).success).toBe(false);
    }
  });

  it("does not accept an incomplete Key snapshot as an empty list", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        ok({ items: [{ id: 1, name: "test", status: 1 }], total: 2 }),
      )
      .mockResolvedValueOnce(ok({ items: [], total: 2 }));
    vi.stubGlobal("fetch", fetch);
    await expect(listTokens(auth)).rejects.toThrow("列表不完整");
  });

  it("uses batch lookup and only falls back for an unsupported method or route", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(ok({ key: "synthetic-key" }));
    vi.stubGlobal("fetch", fetch);
    await expect(revealKeys(auth, [12])).resolves.toEqual(
      new Map([[12, "synthetic-key"]]),
    );
    expect(fetch.mock.calls.map((call) => [call[0], call[1].method])).toEqual([
      ["https://upstream.example/api/token/batch/keys", "POST"],
      ["https://upstream.example/api/token/12/key", "POST"],
      ["https://upstream.example/api/token/12/key", "GET"],
    ]);
  });

  it("recognizes scoped tokens and rejects legacy ones", () => {
    expect(isScopedAccessToken("nap_synthetic")).toBe(true);
    expect(isScopedAccessToken(" nap_synthetic ")).toBe(true);
    expect(isScopedAccessToken("legacy-token")).toBe(false);
    expect(isScopedAccessToken("")).toBe(false);
  });

  it("only sends New-Api-User when the token requires it", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok({ id: 7, username: "scoped" }))
      .mockResolvedValueOnce(ok({ id: 17, username: "legacy" }));
    vi.stubGlobal("fetch", fetch);
    await newApi({ origin: auth.origin, access_token: "nap_synthetic" }, "/api/user/self");
    await newApi(auth, "/api/user/self");
    expect(fetch.mock.calls[0][1].headers.has("new-api-user")).toBe(false);
    expect(fetch.mock.calls[1][1].headers.get("new-api-user")).toBe("17");
  });

  it("changes the upstream Key status and rejects a business error on HTTP 200", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(ok({ status: 2 }))
      .mockResolvedValueOnce(
        Response.json({ success: false, message: "Key quota exhausted" }),
      );
    vi.stubGlobal("fetch", fetch);
    await expect(setUpstreamKeyEnabled(auth, "23", false)).resolves.toBe(2);
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      "https://upstream.example/api/token/?status_only=true",
      expect.objectContaining({ method: "PUT", body: '{"id":23,"status":2}' }),
    );
    expect(fetch.mock.calls[0][1].headers.get("authorization")).toBe(
      "Bearer test-token",
    );
    await expect(setUpstreamKeyEnabled(auth, "23", true)).rejects.toThrow(
      "Key quota exhausted",
    );
  });
});
