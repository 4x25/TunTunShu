import { z } from "zod";
import { newApi, UpstreamError, type AccountAuth } from "./newapi.ts";
import type { SiteRequest } from "./request-headers.ts";

const rate = z.number().min(0).max(100);
const metric = z.number().nonnegative();
const entry = z.object({
  model_name: z.string(),
  success_rate: rate,
  avg_latency_ms: metric,
  avg_tps: metric,
  recent_success_series: z
    .array(z.object({ ts: metric, success_rate: rate }))
    .optional(),
  recent_success_rates: z.array(rate).optional(),
});
const summary = z.object({
  models: z.array(entry),
  window_end: metric.optional(),
});
type Cache =
  | { state: "ok"; data: z.infer<typeof summary> }
  | { state: "unsupported" | "unauthorized" | "error" };
const path = "/api/perf-metrics/summary?hours=24";

export async function fetchPerf(site: SiteRequest, auth?: Pick<AccountAuth, "user_id" | "access_token">): Promise<Cache> {
  try {
    const data = await newApi({ ...site, ...auth }, path).catch((error) => {
      if (
        auth &&
        error instanceof UpstreamError &&
        [401, 403].includes(error.status)
      )
        return newApi(site, path);
      throw error;
    });
    return { state: "ok", data: summary.parse(data) };
  } catch (error) {
    if (error instanceof UpstreamError && [404, 405].includes(error.status))
      return { state: "unsupported" };
    if (error instanceof UpstreamError && [401, 403].includes(error.status))
      return { state: "unauthorized" };
    return { state: "error" };
  }
}

export function rowPerf(value: unknown, name: string) {
  const legacy = value && typeof value === "object" && "ok" in value;
  const shaped = legacy
    ? value.ok
      ? { state: "ok", data: value }
      : { state: "reason" in value ? value.reason : "error" }
    : value;
  const cache = z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("ok"), data: summary }),
      z.object({ state: z.enum(["unsupported", "unauthorized", "error"]) }),
    ])
    .safeParse(shaped).data;
  const slots: (number | null)[] = [null, null, null];
  if (!cache || cache.state !== "ok")
    return { state: cache?.state ?? (value ? "error" : "pending"), slots };
  const model = cache.data.models.find((row) => row.model_name === name);
  if (!model) return { state: "no_data", slots };
  const series = model.recent_success_series ?? [];
  if (series.length) {
    const hour = (ts: number) => Math.floor(ts / 3600);
    const end = hour(
      cache.data.window_end ?? Math.max(...series.map((point) => point.ts)),
    );
    for (const point of series) {
      const index = 2 + hour(point.ts) - end;
      if (index >= 0 && index < slots.length) slots[index] = point.success_rate;
    }
  } else {
    const rates = model.recent_success_rates?.slice(-3) ?? [];
    slots.splice(3 - rates.length, rates.length, ...rates);
  }
  return {
    state: "ok",
    slots,
    legacy: !series.length && !!model.recent_success_rates?.length,
    summary: {
      success_rate: model.success_rate,
      avg_latency_ms: model.avg_latency_ms,
      avg_tps: model.avg_tps,
    },
  };
}
