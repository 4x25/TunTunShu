// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { scriptVersion } from "../shared/script.ts";
import { installUpstreamLogin } from "./upstream-login.ts";
import { scopedTokenCheck } from "./access-token.ts";
import { tokenFingerprint } from "./catalog.ts";
import type { DashboardAuth } from "./types.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("advertises the version without applying the upstream session hooks on a normal page", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  installUpstreamLogin(null);
  expect(Reflect.get(globalThis, "__TTS_UPSTREAM_LOGIN_SCRIPT__")).toBe(
    scriptVersion,
  );
  expect(globalThis.fetch).toBe(fetch);
  expect(fetch).not.toHaveBeenCalled();
});

it("reuses a scoped PAT only when every grant is present and it never expires", async () => {
  const auth: DashboardAuth = {
    mode: "modern",
    userId: "1",
    user: { id: 1 },
    dashboardToken: "synthetic-session",
    accessExpiresAt: 1234,
  };
  const token = "nap_synthetic";
  const entry = {
    token_ref: tokenFingerprint(token),
    scopes: ["profile:read", "api_key:write"],
    expires_at: 0,
  };
  const response = (item: typeof entry) =>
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
