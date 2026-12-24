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

it.each(["签到功能未启用", "Check-in feature is not enabled"])("checks the feature flag before redaction: %s", async message => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ success: false, message: "Turnstile token required" }),
    )
    .mockResolvedValueOnce(
      Response.json({ success: false, message }),
    );
  vi.stubGlobal("fetch", fetch);
  await expect(
    directCheckin({
      origin: "https://new-api.example",
      user_id: "1",
      access_token: "test",
      request_headers: { "X-Site": "checkin-override", "Accept-Language": "en" },
    }),
  ).resolves.toEqual({ state: "disabled" });
  for (const [, init] of fetch.mock.calls) expect(init.headers.get("x-site")).toBe("checkin-override");
  expect(fetch.mock.calls.map((call) => call[1].method)).toEqual([
    "POST",
    "GET",
  ]);
});

it("surfaces the upstream failure detail with the token redacted", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(
    new Response(
      JSON.stringify({ success: false, message: "token test invalid: session-abc" }),
      { status: 500 },
    ),
  );
  vi.stubGlobal("fetch", fetch);
  await expect(
    directCheckin({
      origin: "https://new-api.example",
      user_id: "1",
      access_token: "test",
      request_headers: { Cookie: "sid=session-abc" },
    }),
  ).resolves.toEqual({ state: "failed", message: "token [已隐藏] invalid: [已隐藏]" });
});

it("uses the configured day across time zones", () => {
  const instant = new Date("2026-12-02T16:00:00Z");
  expect(today(instant, "Asia/Shanghai")).toBe("2026-12-03");
  expect(today(instant, "UTC")).toBe("2026-12-02");
});
