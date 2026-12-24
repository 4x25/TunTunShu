import { z } from "zod";
import { redactUpstream } from "./request-headers.ts";
import {
  checkinDisabled,
  newApi,
  parseJson,
  upstream,
  UpstreamError,
  type AccountAuth,
} from "./newapi.ts";

export function today(
  date = new Date(),
  timeZone = process.env.TZ ?? "Asia/Shanghai",
) {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const find = (name: string) =>
    parts.find((part) => part.type === name)?.value;
  return `${find("year")}-${find("month")}-${find("day")}`;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const record = z.object({
  checkin_date: date,
  quota_awarded: z.number().int().nullable().optional(),
});
const stats = z.object({
  stats: z.object({
    checked_in_today: z.boolean(),
    records: z.array(record).optional(),
  }),
});
const payload = z.object({
  success: z.boolean(),
  message: z.string().optional(),
  message_key: z.string().optional(),
});
function failureMessage(response: Response, body: string, auth: AccountAuth) {
  const parsed = payload.safeParse(parseJson(body)).data;
  const detail =
    parsed?.message ??
    parsed?.message_key ??
    `HTTP ${response.status}` +
      (body ? `：${body}` : "");
  return redactUpstream(detail, auth.request_headers, auth.access_token).replace(/\s+/g, " ").trim().slice(0, 300);
}

export async function checkinSnapshot(auth: AccountAuth) {
  try {
    const { stats: result } = stats.parse(
      await newApi(auth, "/api/user/checkin"),
    );
    return {
      state: result.checked_in_today
        ? ("checked" as const)
        : ("unchecked" as const),
      record: result.checked_in_today
        ? result.records?.toSorted((a, b) =>
            b.checkin_date.localeCompare(a.checkin_date),
          )[0]
        : undefined,
    };
  } catch (error) {
    if (
      error instanceof UpstreamError &&
      (error.status === 404 || error.code === "checkin_disabled")
    )
      return { state: "disabled" as const };
    return null;
  }
}

export function classifyCheckin(
  response: Response,
  body: string,
): "checked" | "disabled" | "manual_required" | "failed" {
  const parsed = payload.safeParse(parseJson(body)).data;
  const message = parsed?.message_key ?? parsed?.message ?? "";
  if (
    response.status === 404 ||
    (response.ok && parsed?.success === false && checkinDisabled.test(message))
  )
    return "disabled";
  if (
    response.ok &&
    (parsed?.success ||
      /已签到|已经签到|already checked in|already signed in/i.test(message))
  )
    return "checked";
  if (
    response.headers.get("cf-mitigated") === "challenge" ||
    /turnstile|captcha|验证码|人机验证/i.test(message) ||
    ([403, 429, 503].includes(response.status) &&
      (response.headers.has("cf-ray") ||
        /cloudflare/i.test(response.headers.get("server") ?? "")) &&
      /cf-chl-|challenge-platform/i.test(body))
  )
    return "manual_required";
  return "failed";
}

export type CheckinResult = {
  state: "checked" | "disabled" | "failed" | "manual_required";
  record?: z.infer<typeof record>;
  message?: string;
};

export async function directCheckin(auth: AccountAuth): Promise<CheckinResult> {
  try {
    const { response, body } = await upstream(
      auth,
      "/api/user/checkin",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${auth.access_token}`,
          "New-Api-User": auth.user_id,
        },
      },
    );
    const state = classifyCheckin(response, body);
    if (state === "failed" || state === "disabled")
      return {
        state,
        message: failureMessage(response, body, auth),
      };
    const snapshot = await checkinSnapshot(auth);
    if (snapshot?.state === "disabled") return { state: "disabled" as const };
    if (state === "manual_required" && snapshot?.state !== "checked")
      return { state };
    const data = z.object({ data: record }).safeParse(parseJson(body)).data;
    return {
      state: "checked" as const,
      record: snapshot?.record ??
        data?.data ?? { checkin_date: today(), quota_awarded: null },
    };
  } catch (error) {
    return {
      state: "failed" as const,
      message: error instanceof Error ? redactUpstream(error.message, auth.request_headers, auth.access_token).slice(0, 300) : "未知错误",
    };
  }
}
