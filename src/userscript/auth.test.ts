// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { napiRequest, resolveAuth } from "./auth.ts";
import { ensureApiKeys } from "./api-keys.ts";
import type { DashboardAuth } from "./types.ts";

const current = (): DashboardAuth => ({
  mode: "modern",
  userId: "17",
  user: { id: 17 },
  dashboardToken: "first-session",
  accessExpiresAt: 1234,
});
const success = (data: unknown) => Response.json({ success: true, data });
const refresh = (id: number) =>
  success({
    user: { id },
    access_token: "second-session",
    access_expires_at: 4321,
  });

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("validates an existing legacy login without refreshing a dashboard token", async () => {
  localStorage.setItem("user", JSON.stringify({ id: 17 }));
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(success({ id: 17, username: "legacy-user" }));
  vi.stubGlobal("fetch", fetch);
  await expect(resolveAuth()).resolves.toMatchObject({
    mode: "legacy",
    userId: "17",
    dashboardToken: null,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[0][0])).toBe(
    `${location.origin}/api/user/self`,
  );
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get("New-Api-User")).toBe(
    "17",
  );
});

it("retries once with a refreshed bearer for the same user", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ cancel });
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(body, { status: 401 }))
    .mockResolvedValueOnce(refresh(17))
    .mockResolvedValueOnce(success({ proof_token: "synthetic-proof" }));
  vi.stubGlobal("fetch", fetch);
  const auth = current();
  await expect(
    napiRequest("POST", "/api/verify", auth, {
      scope: "access_token.generate",
    }),
  ).resolves.toMatchObject({ status: 200 });
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(String(fetch.mock.calls[1][0])).toBe(
    `${location.origin}/api/user/auth/refresh`,
  );
  expect(
    new Headers(fetch.mock.calls[2][1]?.headers).get("Authorization"),
  ).toBe("Bearer second-session");
  expect(auth.dashboardToken).toBe("second-session");
  expect(cancel).toHaveBeenCalledOnce();
});

it("does not create a Key from an error response or an inconsistent empty count", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { success: true, data: { total: 0, items: [] } },
        { status: 502 },
      ),
    )
    .mockResolvedValueOnce(success({ total: 0, items: [{ id: 1 }] }));
  vi.stubGlobal("fetch", fetch);
  await ensureApiKeys(current());
  await ensureApiKeys(current());
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
    "GET",
    "GET",
  ]);
});

it("does not repeat a verification request when a refresh returns a different user", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(refresh(23));
  vi.stubGlobal("fetch", fetch);
  const auth = current();
  await expect(
    napiRequest("POST", "/api/verify", auth, {
      scope: "access_token.generate",
    }),
  ).rejects.toMatchObject({ kind: "not_logged_in" });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(auth.dashboardToken).toBe("first-session");
});
