import { expect, it, vi } from "vitest";
import { fetchPerf, rowPerf } from "./perf.ts";

it("keeps site overrides while dropping account credentials on the anonymous retry", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { models: [] } }));
  vi.stubGlobal("fetch", fetch);
  try {
    const origin = "https://new-api.example";
    await expect(fetchPerf({ origin, request_headers: { "X-Site": "test" } }, {
      user_id: "12", access_token: "pat",
    })).resolves.toMatchObject({ state: "ok" });
    expect(fetch.mock.calls.map(([, init]) => {
      const headers = new Headers(init?.headers);
      return [headers.get("x-site"), headers.get("authorization"), headers.get("new-api-user")];
    })).toEqual([["test", "Bearer pat", "12"], ["test", null, null]]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("projects recent hours and preserves gaps", () => {
  const row = rowPerf(
    {
      state: "ok",
      data: {
        window_end: 10800,
        models: [
          {
            model_name: "m",
            success_rate: 97,
            avg_latency_ms: 125,
            avg_tps: 20,
            recent_success_series: [
              { ts: 3600, success_rate: 92 },
              { ts: 10800, success_rate: 100 },
            ],
          },
        ],
      },
    },
    "m",
  );
  expect(row.slots).toEqual([92, null, 100]);
});

it("right aligns imported non-timestamped data", () => {
  expect(
    rowPerf(
      {
        ok: true,
        models: [
          {
            model_name: "m",
            success_rate: 80,
            avg_latency_ms: 200,
            avg_tps: 15,
            recent_success_rates: [80, 95],
          },
        ],
      },
      "m",
    ),
  ).toMatchObject({ state: "ok", slots: [null, 80, 95], legacy: true });
});
