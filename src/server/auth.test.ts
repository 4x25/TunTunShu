import { describe, expect, it } from "vitest";
import { adminApi } from "./auth.ts";

describe("admin bearer", () => {
  it("guards direct requests and accepts the configured bearer", async () => {
    const app = adminApi("test-key").get("/health", (c) =>
      c.json({ status: "ok" }),
    );
    expect((await app.request("/health")).status).toBe(401);
    expect(
      (
        await app.request("/health", {
          headers: { Authorization: "Bearer test-key" },
        })
      ).status,
    ).toBe(200);
  });
  it("limits failed logins", async () => {
    const app = adminApi("test-key");
    const login = (authKey: string) =>
      app.request("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ authKey }),
      });
    expect((await login("test-key")).status).toBe(200);
    for (let i = 0; i < 10; i++)
      expect((await login("wrong")).status).toBe(401);
    expect((await login("wrong")).status).toBe(429);
  });
});
