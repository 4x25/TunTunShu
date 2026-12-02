import { expect, it } from "vitest";
import { rowPerf } from "./perf.ts";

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
