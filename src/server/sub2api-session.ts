import { createHash } from "node:crypto";
import { createLimiter, limits } from "./concurrency.ts";
import { database } from "./db/client.ts";
import type { RequestHeaders } from "../shared/request-headers.ts";
import { activeRequestHeaders } from "./request-headers.ts";
import { requireTokenIdentity, UpstreamError, type AccountAuth } from "./newapi.ts";
import * as sub from "./sub2api.ts";

export type AccountSession = AccountAuth & {
  id: string;
  site_id: string;
  refresh_token: string | null;
  credential_version: string;
  access_token_expires_at: Date | null;
  token_refreshed_at: Date | null;
  auth_error: string | null;
};

type LockedSession = AccountSession & { refresh_token: string | null; refresh_retry_at: Date | null };

// Rotation holds a transaction across an upstream request. Queue before BEGIN
// so slow renewals leave connections for other work.
const withRotationSlot = createLimiter(Math.max(1, Math.floor(limits.DATABASE_POOL_SIZE / 2)));

export async function enrollSub(
  siteId: string, origin: string, refreshToken: string, name?: string | null, existing?: AccountSession,
) {
  const db = database();
  const fingerprint = createHash("sha256").update(`${origin}\0${refreshToken}`).digest("hex");
  const { pair, requestHeaders } = await withRotationSlot(() => db.begin(async tx => {
    const [site] = await tx<{ request_headers: RequestHeaders }[]>`select ${activeRequestHeaders(tx)} as request_headers
      from public.sites s where id=${siteId} and origin=${origin}
      and site_type='sub2api' for update`;
    if (!site) throw new UpstreamError(409, "site_changed", "站点已变更，请重新选择后提交");
    // Check before consuming the single-use refresh token.
    requireTokenIdentity(site);
    const requestHeaders = site.request_headers;
    await tx`delete from public.sub2api_enrollments where created_at < now()-interval '15 minutes'`;
    const [pending] = await tx<Awaited<ReturnType<typeof sub.rotate>>[]>`select access_token,refresh_token,
      token_refreshed_at,access_token_expires_at from public.sub2api_enrollments
      where site_id=${siteId} and fingerprint=${fingerprint}`;
    if (pending && pending.access_token_expires_at.getTime() > Date.now()) return { pair: pending, requestHeaders };
    const tokens = await sub.rotate(origin, pending?.refresh_token ?? refreshToken, requestHeaders);
    await tx`insert into public.sub2api_enrollments ${tx({ site_id: siteId, fingerprint, ...tokens })}
      on conflict(site_id,fingerprint) do update set ${tx(tokens)}`;
    return { pair: tokens, requestHeaders };
  }));
  // Retrying a failed identity lookup reuses the staged pair, without replacing a working account.
  const user = await sub.profile({ origin, access_token: pair.access_token, request_headers: requestHeaders });
  if (existing && user.id !== existing.user_id)
    throw new UpstreamError(409, "user_mismatch", "令牌所属用户不匹配，请为该用户新增账号");
  return db.begin(async tx => {
    const [site] = await tx`select id,custom_checkin_enabled from public.sites where id=${siteId} and origin=${origin}
      and site_type='sub2api' for update`;
    if (!site) throw new UpstreamError(409, "site_changed", "站点已变更，请重新选择后提交");
    const consumed = await tx`delete from public.sub2api_enrollments where site_id=${siteId}
      and fingerprint=${fingerprint} and access_token=${pair.access_token}`;
    if (!consumed.count) throw new UpstreamError(409, "account_changed", "凭据已变更，请重新检测账号");
    const values = { ...pair, quota: user.quota, status: "healthy", auth_error: null,
      refresh_retry_at: null, checkin_status: site.custom_checkin_enabled ? "unknown" : "disabled" };
    const [row] = existing
      ? await tx`update public.accounts set ${tx(values)},credential_version=credential_version+1,
          name=coalesce(${name ?? null},name) where id=${existing.id} and user_id=${user.id}
          and credential_version=${existing.credential_version} returning id`
      : await tx`insert into public.accounts ${tx({ site_id: siteId, user_id: user.id, name: name ?? user.username, ...values })}
          on conflict(site_id,user_id) do update set ${tx(values)},credential_version=public.accounts.credential_version+1,
          name=coalesce(${name ?? null},public.accounts.name) returning id,credential_version>0 as updated`;
    if (!row) throw new UpstreamError(409, "account_changed", "账号已变更，请重试");
    return { id: row.id as string, updated: existing != null || row.updated === true };
  });
}

export async function ensureSubSession<T extends AccountSession>(account: T, rejected = false): Promise<T> {
  if (account.auth_error === "manual_required") throw sub.loginFailed();
  if (!rejected && account.access_token &&
      !sub.renewalDue(account.access_token_expires_at, account.token_refreshed_at)) return account;

  // A second worker must see the committed pair before deciding whether to rotate.
  // Finish this transaction before doing any profile, Key or model work.
  const result = await withRotationSlot(() => database().begin(async tx => {
    const [row] = await tx<LockedSession[]>`select a.access_token,a.refresh_token,a.refresh_retry_at,
      a.auth_error,a.token_refreshed_at,a.access_token_expires_at,${activeRequestHeaders(tx)} as request_headers
      from public.accounts a join public.sites s on s.id=a.site_id
      where a.id=${account.id} and a.user_id=${account.user_id} and s.origin=${account.origin}
        and s.site_type='sub2api' and a.credential_version=${account.credential_version} for update of a`;
    if (!row) throw new Error("账号已变更，请重新同步");
    if (row.auth_error === "manual_required" || !row.refresh_token) throw sub.loginFailed();
    const current = {
      access_token: row.access_token, refresh_token: row.refresh_token,
      token_refreshed_at: row.token_refreshed_at,
      access_token_expires_at: row.access_token_expires_at,
    };
    if (row.access_token && (!rejected || account.access_token !== row.access_token) &&
        !sub.renewalDue(row.access_token_expires_at, row.token_refreshed_at)) return current;
    if (row.refresh_retry_at && row.refresh_retry_at.getTime() > Date.now())
      throw new UpstreamError(503, "unavailable", "上次续期未成功，请稍后再试");
    let pair;
    try {
      pair = await sub.rotate(account.origin, row.refresh_token, row.request_headers);
    } catch (error) {
      // A lost response may already have consumed the token. Do not retry it on the spot.
      const failure = error instanceof UpstreamError ? error : new UpstreamError(502, "unavailable", "上游续期失败");
      if (failure.code === "manual_required") {
        await tx`update public.accounts set status='invalid',auth_error='manual_required' where id=${account.id}`;
      } else {
        await tx`update public.accounts set refresh_retry_at=now()+interval '5 minutes' where id=${account.id}`;
      }
      return { failure };
    }
    await tx`update public.accounts set ${tx(pair)},refresh_retry_at=null,auth_error=null where id=${account.id}`;
    return {
      access_token: pair.access_token, refresh_token: pair.refresh_token,
      token_refreshed_at: pair.token_refreshed_at,
      access_token_expires_at: pair.access_token_expires_at,
    };
  }));
  if ("failure" in result) throw result.failure;
  return { ...account, ...result, auth_error: null };
}

// Only read operations can be replayed. A write uses the session returned by verification.
export async function readSub<T extends AccountSession, R>(account: T, read: (session: T) => Promise<R>) {
  let current = await ensureSubSession(account);
  try {
    try {
      return await read(current);
    } catch (error) {
      if (!(error instanceof UpstreamError) || error.code !== "jwt_expired" ||
          current.access_token !== account.access_token) throw error;
      current = await ensureSubSession(current, true);
      return await read(current);
    }
  } catch (error) {
    if (error instanceof UpstreamError && error.code === "manual_required") {
      await database()`update public.accounts set status='invalid',auth_error='manual_required'
        where id=${account.id} and credential_version=${account.credential_version} and access_token=${current.access_token}`;
    }
    throw error;
  }
}
