import { afterEach, expect, it, vi } from "vitest";
import { classifyCheckin, directCheckin, today } from "./checkin.ts";

afterEach(() => vi.unstubAllGlobals());

it("recognizes disabled, challenge, and unrelated HTML as distinct cases", () => {
  expect(
    classifyCheckin(
      new Response(),
      JSON.stringify({
        success: false,
        message_key: "Check-in feature is not enabled",
      }),
    ),
  ).toBe("disabled");
  expect(classifyCheckin(new Response(null, { status: 404 }), "")).toBe(
    "disabled",
  );
  expect(
    classifyCheckin(
      new Response(null, {
        status: 403,
        headers: { "cf-mitigated": "challenge" },
      }),
      "<html>",
    ),
  ).toBe("manual_required");
  expect(
    classifyCheckin(
      new Response(null, { status: 503 }),
      "<html>please wait</html>",
    ),
  ).toBe("failed");
});

it("checks the upstream feature flag before asking for manual verification", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ success: false, message: "Turnstile token required" }),
    )
    .mockResolvedValueOnce(
      Response.json({ success: false, message: "签到功能未启用" }),
    );
  vi.stubGlobal("fetch", fetch);
  await expect(
    directCheckin({
      origin: "https://new-api.example",
      user_id: "1",
      access_token: "test",
    }),
  ).resolves.toEqual({ state: "disabled" });
  expect(fetch.mock.calls.map((call) => call[1].method)).toEqual([
    "POST",
    "GET",
  ]);
});

it("surfaces the upstream failure detail with the token redacted", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(
    new Response(
      JSON.stringify({ success: false, message: "token test invalid" }),
      { status: 500 },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(
    directCheckin({
      origin: "https://new-api.example",
      user_id: "1",
      access_token: "test",
    }),
  ).resolves.toEqual({ state: "failed", message: "token [已隐藏] invalid" });
});

it("uses the configured day across time zones", () => {
  const instant = new Date("2026-12-02T16:00:00Z");
  expect(today(instant, "Asia/Shanghai")).toBe("2026-12-03");
  expect(today(instant, "UTC")).toBe("2026-12-02");
});
