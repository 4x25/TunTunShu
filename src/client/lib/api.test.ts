// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { api, logout, tokenKey } from "./api";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("clears the local bearer before navigating to the login page", () => {
  localStorage.setItem(tokenKey, "test-key");
  const replace = vi.fn(() =>
    expect(localStorage.getItem(tokenKey)).toBeNull(),
  );
  vi.stubGlobal("location", { replace });
  logout();
  expect(replace).toHaveBeenCalledWith("/#/login");
});

it("clears the matching bearer on a 401", async () => {
  localStorage.setItem(tokenKey, "old-key");
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ error: "Unauthorized" }, { status: 401 }),
      ),
  );
  await expect(api("/auth/me")).rejects.toThrow("Unauthorized");
  expect(localStorage.getItem(tokenKey)).toBeNull();
  expect(replace).toHaveBeenCalledOnce();
});
