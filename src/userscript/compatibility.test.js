// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { installUpstreamLogin } from "./upstream-login.js";
import { scopedTokenCheck } from "./access-token.js";
import { tokenFingerprint } from "./catalog.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("advertises the version without applying the upstream session hooks on a normal page", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  installUpstreamLogin(null);
  expect(globalThis.__TTS_UPSTREAM_LOGIN_SCRIPT__).toBe("3.0.0");
  expect(globalThis.fetch).toBe(fetch);
  expect(fetch).not.toHaveBeenCalled();
});

it("reuses a scoped PAT only when every grant is present and it never expires", async () => {
  const auth = { userId: "1", dashboardToken: "synthetic-session" };
  const token = "nap_synthetic";
  const entry = {
    token_ref: tokenFingerprint(token),
    scopes: ["profile:read", "api_key:write"],
    expires_at: 0,
  };
  const response = (item) =>
    Response.json({ success: true, data: { items: [item] } });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(response(entry))
      .mockResolvedValueOnce(response({ ...entry, scopes: ["profile:read"] }))
      .mockResolvedValueOnce(response({ ...entry, expires_at: 1 })),
  );
  const grants = ["profile:read", "api_key:write"];
  await expect(scopedTokenCheck(auth, token, grants)).resolves.toMatchObject({
    ok: true,
  });
  await expect(scopedTokenCheck(auth, token, grants)).resolves.toMatchObject({
    ok: false,
  });
  await expect(scopedTokenCheck(auth, token, grants)).resolves.toMatchObject({
    ok: false,
  });
});
