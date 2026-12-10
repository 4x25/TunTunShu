import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listTokens,
  newApi,
  originInput,
  revealKeys,
  setUpstreamKeyEnabled,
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
    await newApi("https://upstream.example", "/api/user/self", {
      origin: "https://upstream.example",
      access_token: "nap_synthetic",
    });
    await newApi("https://upstream.example", "/api/user/self", auth);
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
