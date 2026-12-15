// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { tts } from "./tts-client.ts";
import { completeSub2ApiLogin } from "./sub2api-login.ts";

vi.mock("./tts-client.ts", () => ({ tts: vi.fn() }));

const origin = "https://sub.example";
const ticket = "a".repeat(43);

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.mocked(tts).mockReset();
});

it("verifies and persists the selected account session before opening its dashboard", async () => {
  const replace = vi.fn();
  const fetch = vi.fn(async () => Response.json({ code: 0, data: {
    id: 7, username: "selected", role: "user", balance: 2, run_mode: "standard",
  } }));
  vi.stubGlobal("location", { origin, replace });
  vi.stubGlobal("fetch", fetch);
  vi.mocked(tts).mockResolvedValue({ status: 200, json: {
    origin, userId: "7", accessToken: "jwt-selected", refreshToken: "rt-selected",
    expiresAt: Date.now() + 3_600_000,
  } });

  await completeSub2ApiLogin(ticket);

  expect(tts).toHaveBeenCalledWith("POST", "/api/userscript/sub2api-login/redeem", { ticket });
  expect(fetch).toHaveBeenCalledWith(`${origin}/api/v1/auth/me`, expect.objectContaining({
    headers: { Authorization: "Bearer jwt-selected", "Cache-Control": "no-store" },
    credentials: "omit", redirect: "error", cache: "no-store",
  }));
  expect(localStorage.getItem("auth_token")).toBe("jwt-selected");
  expect(localStorage.getItem("refresh_token")).toBe("rt-selected");
  expect(JSON.parse(localStorage.getItem("auth_user")!)).toEqual({
    id: 7, username: "selected", role: "user", balance: 2,
  });
  expect(localStorage.getItem("token_expires_at")).not.toBeNull();
  expect(replace).toHaveBeenCalledWith(`${origin}/dashboard`);
});

it("does not persist credentials issued for another origin", async () => {
  const fetch = vi.fn();
  const replace = vi.fn();
  vi.stubGlobal("location", { origin, replace });
  vi.stubGlobal("fetch", fetch);
  vi.mocked(tts).mockResolvedValue({ status: 200, json: {
    origin: "https://other.example", userId: "7", accessToken: "jwt", refreshToken: "rt",
    expiresAt: Date.now() + 3_600_000,
  } });

  await expect(completeSub2ApiLogin(ticket)).rejects.toThrow("不匹配");
  expect(fetch).not.toHaveBeenCalled();
  expect(localStorage.getItem("auth_token")).toBeNull();
  expect(replace).not.toHaveBeenCalled();
});
