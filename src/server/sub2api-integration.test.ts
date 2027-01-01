import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "./db/client.ts";
import { today } from "./checkin.ts";
import { migrate } from "./db/migrate.ts";
import { isolatedPostgres, pgBin } from "./db/test-postgres.ts";
import { loadModelTarget } from "./model-target.ts";
import { resources } from "./resources.ts";
import { readSub, type AccountSession } from "./sub2api-session.ts";
import { findTask, withSite } from "./tasks.ts";

vi.mock("./db/client.ts", () => ({ database: vi.fn() }));

const origin = "https://synthetic.example";
const ok = (data: unknown) => Response.json({ code: 0, data });
const upstreamKey = { id: 20, user_id: 7, name: "Key", group_id: 12, status: "active", key: "synthetic-key" };
const user = { id: 7, username: "Test", balance: 8.125 };
const pair = (n: number) => ({ access_token: `jwt-${n}`, refresh_token: `rt-${n}`, expires_in: 86400 });

async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const reply = await resources.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  const data = await reply.json();
  expect(reply.status, JSON.stringify(data)).toBe(status);
  return data;
}

describe.skipIf(!pgBin)("Sub2API account lifecycle on PostgreSQL", () => {
  const db = isolatedPostgres();
  const fetch = vi.fn<typeof globalThis.fetch>();
  let keys: (typeof upstreamKey)[];
  let rotations: number;
  let failUsage: boolean;
  let incomplete: boolean;

  beforeAll(async () => {
    vi.mocked(database).mockReturnValue(db());
    await migrate(db());
  });
  beforeEach(async () => {
    await db()`truncate public.sites,public.system_task_logs restart identity cascade`;
    rotations = 0;
    incomplete = failUsage = false;
    keys = [upstreamKey];
    fetch.mockReset().mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      const headers = new Headers(options?.headers);
      const body = options?.body ? JSON.parse(String(options.body)) : undefined;
      const method = options?.method ?? "GET";
      if (path === "/api/v1/settings/public")
        return ok({ site_name: "Sub", site_subtitle: "Sub site", api_base_url: "https://sub.example" });
      if (path === "/api/v1/auth/refresh") {
        if (body.refresh_token !== `rt-${rotations}`) return Response.json({ code: 401 }, { status: 401 });
        return ok(pair(++rotations));
      }
      if (path === "/v1/models" && headers.get("Authorization") === `Bearer ${upstreamKey.key}`)
        return Response.json({ data: [{ id: "example-model" }] });
      if (headers.has("New-Api-User") || headers.get("Authorization") !== `Bearer jwt-${rotations}`)
        return Response.json({ code: 401 }, { status: 401 });
      if (path === "/api/v1/auth/me") return ok(user);
      if (path === "/api/v1/usage/dashboard/stats") return failUsage
        ? new Response(null, { status: 503 }) : ok({ total_actual_cost: 1.234567, total_cost: 9 });
      if (path === "/api/v1/groups/available") return ok([{ id: 12, name: "Premium" }]);
      if (path === "/api/v1/keys" && method === "GET") return ok({
        items: keys, total: keys.length + Number(incomplete), page: 1, page_size: 100, pages: 1,
      });
      if (path === "/api/v1/keys" && method === "POST") {
        if (!headers.get("Idempotency-Key"))
          return Response.json({ code: 400, reason: "IDEMPOTENCY_KEY_REQUIRED" }, { status: 400 });
        keys.push({ ...upstreamKey, ...body });
        return ok(keys.at(-1));
      }
      if (path === "/api/v1/keys/20") {
        if (method === "DELETE") return ok(keys.pop());
        if (method === "PUT") keys[0] = { ...keys[0], ...body };
        return ok(keys[0]);
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    vi.stubGlobal("fetch", fetch);
    await api("/sites", "POST", { origin, siteType: "sub2api", name: "Custom" });
    await withSite("1", async () => {});
  });
  afterEach(() => vi.unstubAllGlobals());

  async function enroll() {
    const result = await api("/accounts", "POST", { siteId: "1", refreshToken: `rt-${rotations}` });
    expect(result).not.toHaveProperty("taskId");
    await withSite("1", async () => {});
    return result;
  }

  async function batch(kind: string) {
    const { taskId } = await api(`/tasks/${kind}`, "POST", undefined, 202);
    await vi.waitFor(() => expect(findTask(taskId)?.done).toBe(true));
    return api(`/tasks/${taskId}`);
  }

  it("runs custom check-in on Sub2API with full records and current tokens, retains the draft when disabled", async () => {
    const source = `
      function verify(site: Site, account: Account) {
        if (site.name !== 'Custom' || site.remark !== 'example' || site.site_type !== 'sub2api' ||
            site.id !== account.site_id || !site.custom_checkin_enabled || !(site.created_at instanceof Date) ||
            account.name !== 'Test' || account.user_id !== '7' || account.quota !== '8125000' ||
            !account.access_token || !account.refresh_token || !(account.updated_at instanceof Date)) throw new Error('missing fields');
      }
      async function supportsCheckin(site: Site, account: Account) { verify(site, account); return true; }
      async function isCheckedIn(site: Site, account: Account) {
        verify(site, account);
        return account.checkin_status === 'checked';
      }
      async function checkin(site: Site, account: Account): Promise<CheckinResult> {
        verify(site, account);
        if (account.access_token !== 'jwt-2' || account.refresh_token !== 'rt-2') throw new Error('stale token');
        return {state:'checked', quota:502, message:'签到奖励已到账'};
      }`;
    await api("/sites/1", "PATCH", { customCheckinEnabled: true, customCheckinScript: source, remark: "example" });
    await withSite("1", async () => {});
    expect(await db()`select custom_checkin_supported from public.sites`).toEqual([{ custom_checkin_supported: null }]);
    await enroll();
    expect((await api("/accounts")).items[0]).toMatchObject({ site_checkin_enabled: true, checkin_status: "unchecked" });
    expect(await api("/sites/1/health-check", "POST")).toMatchObject({ ok: true });
    expect(await db()`select status_data->'checkin_enabled' as builtin,custom_checkin_supported from public.sites`)
      .toEqual([{ builtin: false, custom_checkin_supported: true }]);
    await db()`update public.accounts set access_token_expires_at=now()`;
    expect(await api("/accounts/1/checkin", "POST")).toMatchObject({ ok: true, message: "签到奖励已到账" });
    expect(rotations).toBe(2);
    expect(await batch("account-sync")).toMatchObject({ success: 1 });
    expect((await api("/accounts")).items[0]).toMatchObject({ checked_today: true, checkin_quota: "502", used_quota: "1234567" });
    expect(await batch("account-checkin")).toMatchObject({ skipped: 1 });
    await db()`update public.accounts set checkin_status='unchecked'`;
    expect(await batch("account-checkin")).toMatchObject({ success: 1 });
    await api("/sites", "POST", { origin, siteType: "sub2api", detectedName: "Quick entry" });
    await withSite("1", async () => {});
    expect(await api("/sites/1")).toMatchObject({ custom_checkin_enabled: true, custom_checkin_script: source });
    expect(await api("/sites/1?summary=true")).not.toHaveProperty("custom_checkin_script");
    expect((await api("/sites?includeRequestHeaders=true")).items[0]).not.toHaveProperty("custom_checkin_script");
    await api("/sites/1", "PATCH", { customCheckinEnabled: false });
    await withSite("1", async () => {});
    expect(await api("/sites/1")).toMatchObject({ custom_checkin_enabled: false, custom_checkin_script: source });
    expect((await api("/accounts")).items[0].site_checkin_enabled).toBe(false);
    expect(await api("/accounts/1/checkin", "POST")).toMatchObject({ skipped: true, checkinStatus: "disabled" });
  });

  it("uses the site's overrides for enrollment, renewal, Key operations and model sync, then clears them", async () => {
    const requestHeaders = { "X-Site": "synthetic-header", "User-Agent": "custom-client" };
    expect(await api("/sites/1")).toMatchObject({ request_headers: {}, request_headers_enabled: false });
    expect((await api("/sites?includeRequestHeaders=true")).items[0]).toMatchObject({
      id: "1", request_headers: {}, request_headers_enabled: false,
    });
    fetch.mockClear();
    await api("/sites/1", "PATCH", { requestHeaders });
    await withSite("1", async () => {});
    expect(fetch).toHaveBeenCalledTimes(1);
    await api("/sites/1", "PATCH", { enabled: false });
    await api("/sites", "POST", { origin, siteType: "sub2api", detectedName: "Quick entry" });
    await withSite("1", async () => {});
    expect(await api("/sites/1")).toMatchObject({ request_headers: requestHeaders, request_headers_enabled: true });
    expect(await api("/sites/1?summary=true")).not.toHaveProperty("request_headers");
    expect(await api("/sites/1?summary=true")).not.toHaveProperty("request_headers_enabled");
    const summary = (await api("/sites?siteQ=synthetic")).items[0];
    expect(summary).not.toHaveProperty("request_headers");
    expect(summary).not.toHaveProperty("request_headers_enabled");
    expect((await api("/sites?siteQ=synthetic&includeRequestHeaders=true")).items[0]).toMatchObject({
      id: "1", origin, request_headers: requestHeaders, request_headers_enabled: true,
    });
    await api("/sites/1", "PATCH", { origin: "https://other.example" }, 409);
    await enroll();
    expect((await api("/api-keys")).items[0].site_type).toBe("sub2api");
    await db()`update public.accounts set access_token_expires_at=now()`;
    await api("/accounts/1/groups");
    fetch.mockResolvedValueOnce(Response.json({
      error: { message: `rejected ${upstreamKey.key} synthetic-header` },
    }, { status: 503 }));
    const failure = await api("/api-keys/1/sync-models", "POST", undefined, 502);
    expect(failure.error).toContain("rejected");
    expect(JSON.stringify([failure, await db()`select message from public.system_task_logs`]))
      .not.toMatch(/synthetic-key|synthetic-header/);
    await api("/api-keys/1", "PATCH", { enabled: false });
    expect(rotations).toBe(2);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(expect.arrayContaining([
      "/api/v1/settings/public", "/api/v1/auth/refresh", "/api/v1/auth/me", "/api/v1/usage/dashboard/stats",
      "/api/v1/keys", "/api/v1/groups/available", "/api/v1/keys/20", "/v1/models",
    ]));
    for (const [url, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-site"), String(url)).toBe("synthetic-header");
      expect(headers.get("user-agent")).toBe("custom-client");
    }
    fetch.mockClear();
    await api("/sites/1", "PATCH", { requestHeaders: {} });
    await withSite("1", async () => {});
    expect((await api("/sites/1")).request_headers).toEqual({});
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).has("x-site")).toBe(false);
  });

  it("retains disabled settings without applying them to probes, enrollment, renewal, models or diagnostics", async () => {
    const requestHeaders = { "X-Site": "test-client", Authorization: "Bearer fixed" };
    const form = { origin, requestHeaders, requestHeadersEnabled: false };
    fetch.mockClear();
    expect(await api("/sites/probe-name", "POST", form)).toMatchObject({ siteType: "sub2api" });
    await api("/sites", "POST", form);
    await withSite("1", async () => {});
    await api("/sites", "POST", { origin, siteType: "sub2api", detectedName: "Quick entry" });
    await withSite("1", async () => {});
    expect(await api("/sites/1")).toMatchObject({ request_headers: requestHeaders, request_headers_enabled: false });
    await enroll();
    expect((await api("/sites?accountQ=Test&includeRequestHeaders=true")).items[0]).toMatchObject({
      id: "1", origin, request_headers: requestHeaders, request_headers_enabled: false,
    });
    const account = (await api("/accounts?includeRequestHeaders=true")).items[0];
    expect(account).not.toHaveProperty("request_headers");
    expect(account).not.toHaveProperty("request_headers_enabled");
    await db()`update public.accounts set access_token_expires_at=now()`;
    await api("/accounts/1/groups");
    expect(rotations).toBe(2);
    expect((await loadModelTarget("1")).requestHeaders).toEqual({});
    for (const [url, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("X-Site"), String(url)).toBe(false);
      expect(headers.get("Authorization"), String(url)).not.toBe("Bearer fixed");
    }
    for (const [method, requestHeadersEnabled] of [["PATCH", true], ["POST", false], ["POST", true], ["PATCH", false]] as const) {
      fetch.mockClear();
      if (method === "PATCH") await api("/sites/1", method, { requestHeadersEnabled });
      else await api("/sites", method, { origin, detectedName: "Sub", requestHeadersEnabled });
      await withSite("1", async () => {});
      expect(await api("/sites/1")).toMatchObject({ request_headers: requestHeaders, request_headers_enabled: requestHeadersEnabled });
      expect((await loadModelTarget("1")).requestHeaders).toEqual(requestHeadersEnabled ? requestHeaders : {});
      expect(fetch).toHaveBeenCalledTimes(1);
      for (const [, init] of fetch.mock.calls) {
        const headers = new Headers(init?.headers);
        expect(headers.has("X-Site")).toBe(requestHeadersEnabled);
        expect(headers.get("Authorization")).toBe(requestHeadersEnabled ? "Bearer fixed" : null);
      }
    }
  });

  it("does not replace a different user's credentials based on an overridden Authorization header", async () => {
    await enroll();
    const requestHeaders = { aUtHoRiZaTiOn: "Bearer nap_original" };
    await api("/sites/1", "PATCH", { requestHeaders });
    await withSite("1", async () => {});
    const dbClient = db();
    await dbClient`insert into public.sites(origin,name,site_type,request_headers,request_headers_enabled)
      values ('https://new.example','New','new_api',${dbClient.json(requestHeaders)},true)`;
    await dbClient`insert into public.accounts(site_id,user_id,name,access_token) values (2,'8','Existing','nap_original')`;
    fetch.mockClear();
    for (const [siteId, token] of [["1", { refreshToken: "rt-1" }], ["2", { accessToken: "nap_other" }]] as const) {
      expect(await api("/accounts", "POST", { siteId, ...token }, 409)).toMatchObject({ code: "identity_overridden" });
      expect(await api(`/accounts/${siteId}`, "PATCH", token, 409)).toMatchObject({ code: "identity_overridden" });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(await dbClient`select user_id,access_token,refresh_token from public.accounts order by id`).toEqual([
      { user_id: "7", access_token: "jwt-1", refresh_token: "rt-1" },
      { user_id: "8", access_token: "nap_original", refresh_token: null },
    ]);
  });

  it("passes draft headers to detection and keeps New API errors and task logs free of header values", async () => {
    const origin = "https://new.example";
    const requestHeaders = { "X-Site": "synthetic-header" };
    fetch.mockClear().mockImplementation(async url => {
      const { pathname } = new URL(String(url));
      if (pathname === "/api/status") return Response.json({ success: true, data: { system_name: "New", version: "1" } });
      if (pathname === "/api/perf-metrics/summary") return Response.json({ success: true, data: { models: [] } });
      return Response.json({ success: false, message: "rejected synthetic-header", code: "synthetic-header" });
    });
    expect(await api("/sites/probe-name", "POST", { origin, requestHeaders })).toEqual({ siteType: "new_api", name: "New" });
    const { id } = await api("/sites", "POST", { origin, requestHeaders });
    await withSite(id, async () => {});
    expect((await api(`/sites/${id}`)).request_headers).toEqual(requestHeaders);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [, init] of fetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-site")).toBe("synthetic-header");
      expect(headers.has("authorization")).toBe(false);
    }
    await api("/accounts", "POST", { siteId: id, userId: "8", accessToken: "synthetic-pat" });
    await withSite(id, async () => {});
    const result = await api("/accounts/1/sync", "POST");
    expect(result.error).toContain("rejected");
    expect(JSON.stringify([result, await api("/accounts"), await db()`select message from public.system_task_logs`]))
      .not.toContain("synthetic-header");
    for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get("x-site")).toBe("synthetic-header");
  });

  it("commits the rotated pair before failed reads, preserves snapshots and never checks in", async () => {
    expect(await enroll()).toMatchObject({ id: "1", updated: false });
    const { items } = await api("/accounts");
    expect(items).toMatchObject([{ name: "Test", site_type: "sub2api", quota: "8125000", used_quota: "1234567",
      quota_per_unit: 1000000, site_checkin_enabled: false, status: "healthy" }]);
    expect(JSON.stringify(items)).not.toMatch(/rt-1|jwt-1/);
    expect((await api("/upstream-models")).items).toMatchObject([{ name: "example-model", perf: { state: "unsupported" } }]);
    await db()`update public.accounts set access_token_expires_at=now(), token_refreshed_at=now()-interval '1 day'`;
    keys = [];
    incomplete = failUsage = true;
    expect(await batch("site-check")).toMatchObject({ success: 1 });
    expect(await batch("account-sync?skipModels=true")).toMatchObject({ failed: 1 });
    expect(await db()`select access_token,refresh_token,status,used_quota from public.accounts`)
      .toEqual([{ access_token: "jwt-2", refresh_token: "rt-2", status: "healthy", used_quota: "1234567" }]);
    fetch.mockClear();
    expect(await batch("account-checkin")).toMatchObject({ skipped: 1 });
    expect(await api("/accounts/1/checkin", "POST")).toMatchObject({ skipped: true, checkinStatus: "disabled" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(rotations).toBe(2);
    expect(JSON.stringify(await db()`select message from public.system_task_logs`)).not.toMatch(/jwt-|rt-|synthetic-key/);
  });

  it("does not create default API Keys in the service when enrolling an account", async () => {
    keys = [];
    const result = await api("/accounts", "POST", { siteId: "1", refreshToken: "rt-0" });
    expect(result).toMatchObject({ id: "1", updated: false });
    expect(result).not.toHaveProperty("taskId");
    await withSite("1", async () => {});
    expect(keys).toEqual([]);
    expect((await api("/api-keys")).totalCount).toBe(0);
    expect((await api("/upstream-models")).totalCount).toBe(0);

    const updated = await api("/accounts/1", "PATCH", { refreshToken: "rt-1" });
    expect(updated).toMatchObject({ id: "1" });
    expect(updated).not.toHaveProperty("taskId");
    await withSite("1", async () => {});
  });

  it("serializes rotation across workers, handles an early expiry and pauses after a lost response", async () => {
    await enroll();
    await db()`update public.accounts set access_token_expires_at=now()`;
    const [account] = await db()<AccountSession[]>`select a.*,s.origin from public.accounts a join public.sites s on s.id=a.site_id`;
    const read = () => readSub(account, async current => current.access_token);
    expect(await Promise.all([read(), read()])).toEqual(["jwt-2", "jwt-2"]);
    expect(rotations).toBe(2);
    fetch.mockResolvedValueOnce(Response.json({ code: "TOKEN_EXPIRED", message: "Token has expired" }, { status: 401 }));
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: true });
    expect(rotations).toBe(3);
    await db()`update public.accounts set access_token_expires_at=now()`;
    fetch.mockClear().mockRejectedValueOnce(new Error("timeout"));
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: false });
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    await db()`update public.accounts set refresh_retry_at=null`;
    fetch.mockResolvedValueOnce(Response.json({ code: 401, reason: "REFRESH_TOKEN_INVALID" }, { status: 401 }));
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: false, error: expect.stringContaining("登录失败，需人工处理") });
    expect((await api("/accounts")).items).toMatchObject([{ status: "invalid", auth_error: "manual_required" }]);
    await api("/accounts/1/sync", "POST");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps newly configured keys when a second process finishes an older inventory", async () => {
    await enroll();
    let started!: () => void;
    let release!: () => void;
    const inventoryStarted = new Promise<void>(resolve => { started = resolve; });
    const inventoryGate = new Promise<void>(resolve => { release = resolve; });
    const upstream = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      if (new URL(String(url)).pathname === "/api/v1/keys" && options?.method !== "POST") {
        const stale = [...keys];
        started();
        await inventoryGate;
        return ok({ items: stale, total: stale.length, page: 1, pages: 1, page_size: 100 });
      }
      return upstream(url, options);
    });
    const pendingSync = api("/accounts/1/sync", "POST");
    await inventoryStarted;
    keys.push({ ...upstreamKey, id: 21, key: "concurrent-key", name: "Concurrent" });
    await db().begin(async tx => {
      await tx`insert into public.api_keys(account_id,upstream_token_id,name,key,upstream_status)
        values (1,21,'Concurrent','concurrent-key',1)`;
      await tx`update public.accounts set key_snapshot_version=key_snapshot_version+1 where id=1`;
    });
    release();
    expect(await pendingSync).toMatchObject({ ok: false });
    expect(await db()`select upstream_token_id,key from public.api_keys order by upstream_token_id`)
      .toContainEqual({ upstream_token_id: "21", key: "concurrent-key" });
  });

  it("deletes missing Sub2API models and keeps local settings for the remaining models", async () => {
    await enroll();
    fetch.mockResolvedValueOnce(Response.json({ data: [{ id: "example-model" }, { id: "removed-model" }] }));
    expect(await api("/api-keys/1/sync-models", "POST")).toMatchObject({ count: 2 });
    const [mapped] = await db()`insert into public.models(name) values ('mapped') returning id`;
    await db()`update public.upstream_models set model_id=${mapped.id},endpoint_type='claude_messages',enabled=false`;

    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect(await db()`select name,model_id,endpoint_type,enabled,status from public.upstream_models`)
      .toEqual([{ name: "example-model", model_id: mapped.id, endpoint_type: "claude_messages", enabled: false, status: "healthy" }]);
  });

  it("clears only the synced Sub2API Key's models on a valid empty list", async () => {
    await enroll();
    await db()`insert into public.api_keys(account_id,name,key,upstream_status) values (1,'Other','other-key',1)`;
    await db()`insert into public.upstream_models(api_key_id,name) values (2,'example-model')`;

    fetch.mockResolvedValueOnce(Response.json({ data: [] }));
    expect(await api("/api-keys/1/sync-models", "POST")).toMatchObject({ count: 0, models: [] });
    expect(await db()`select api_key_id,name from public.upstream_models`)
      .toEqual([{ api_key_id: "2", name: "example-model" }]);
  });

  it("preserves Sub2API models when the upstream request fails or the list is invalid", async () => {
    await enroll();
    for (const response of [Response.json({ data: [] }, { status: 503 }), Response.json({ data: [{}] })]) {
      fetch.mockResolvedValueOnce(response);
      await api("/api-keys/1/sync-models", "POST", undefined, 502);
      expect(await db()`select name,status from public.upstream_models`)
        .toEqual([{ name: "example-model", status: "healthy" }]);
    }
  });

  it("serves a valid Sub2API access token even inside the scheduled renewal window", async () => {
    await enroll();
    fetch.mockClear();
    await db()`update public.accounts set token_refreshed_at=now()-interval '23 hours',access_token_expires_at=now()+interval '1 hour'`;
    expect(await api("/accounts/1/credentials")).toEqual({
      origin, site_type: "sub2api", user_id: "7", access_token: "jwt-1",
    });
    await db()`update public.accounts set access_token_expires_at=now()-interval '1 second'`;
    await api("/accounts/1/credentials", "GET", undefined, 409);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("routes Key mutations by account and defers model discovery when requested", async () => {
    keys = [];
    await enroll();
    expect(await api("/accounts/1/groups")).toEqual({ groups: [{ id: "12", name: "Premium" }] });
    const { id } = await api("/api-keys", "POST", { accountId: "1", group: "12" }, 201);
    expect(await api(`/api-keys/${id}`)).toMatchObject({ group: "12", name: "DEFAULT - Premium" });
    await api(`/api-keys/${id}`, "PATCH", { group: "12", name: "Renamed" });
    await api(`/api-keys/${id}`, "PATCH", { enabled: false });
    expect((await api("/api-keys")).items).toMatchObject([{ name: "Renamed", enabled: false }]);
    expect(await batch("key-model-sync")).toMatchObject({ total: 0 });
    await api(`/api-keys/${id}`, "DELETE");
    expect(keys).toEqual([]);
    keys.push(upstreamKey);
    expect(await batch("account-sync?skipModels=true")).toMatchObject({ success: 1 });
    expect((await api("/upstream-models")).items).toEqual([]);
    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect((await api("/upstream-models")).items).toHaveLength(1);
    expect(rotations).toBe(1);
  });

  it("refuses Sub2API Key mutations when the upstream secret differs from the local snapshot", async () => {
    await enroll();
    const upstream = fetch.getMockImplementation()!;
    const writes: string[] = [];
    fetch.mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      const method = options?.method ?? "GET";
      if (path === "/api/v1/keys/20") {
        if (method !== "GET") writes.push(method);
        return ok({ ...upstreamKey, key: "different-secret" });
      }
      return upstream(url, options);
    });
    await api("/api-keys/1", "PATCH", { enabled: false }, 409);
    await api("/api-keys/1", "PATCH", { group: "12", name: "Changed" }, 409);
    await api("/api-keys/1", "DELETE", undefined, 409);
    expect(writes).toEqual([]);
    expect(await db()`select key,upstream_status from public.api_keys where id=1`)
      .toEqual([{ key: "synthetic-key", upstream_status: 1 }]);
  });

  it("keeps a populated site bound to the origin its accounts were enrolled against", async () => {
    await enroll();
    await api("/sites/1", "PATCH", { name: "Edited", origin: `${origin}/`, siteType: "sub2api" });
    await withSite("1", async () => {});
    fetch.mockClear();
    await api("/sites/1", "PATCH", { origin: "https://other.example", name: "Other" }, 409);
    expect(await api("/sites/1")).toMatchObject({ origin, name: "Edited" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects enrollment from a stale account dialog before contacting a changed site", async () => {
    const site = await api("/sites/1");
    await api("/sites/1", "PATCH", { origin: "https://other.example" });
    await withSite("1", async () => {});
    fetch.mockClear();
    await api("/accounts", "POST", { siteId: site.id, siteOrigin: site.origin, refreshToken: "rt-0" }, 409);
    expect(fetch).not.toHaveBeenCalled();
    expect((await api("/accounts")).totalCount).toBe(0);
  });

  it("rejects edits from a site list row whose origin has since changed", async () => {
    const [site] = (await api("/sites?includeRequestHeaders=true")).items;
    const updatedOrigin = "https://other.example";
    await api("/sites/1", "PATCH", { origin: updatedOrigin, expectedOrigin: site.origin });
    await withSite("1", async () => {});
    fetch.mockClear();
    await api("/sites/1", "PATCH", { origin: site.origin, expectedOrigin: site.origin, requestHeaders: { "X-Site": "old" } }, 409);
    expect(await api("/sites/1")).toMatchObject({ origin: updatedOrigin, request_headers: {} });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a New API credential update based on a stale account version", async () => {
    const newOrigin = "https://new.example";
    await db()`insert into public.sites(origin,name,site_type) values (${newOrigin},'New','new_api')`;
    await db()`insert into public.accounts(site_id,user_id,name,access_token)
      values (2,'8','Existing','initial-pat')`;
    let probeStarted!: () => void;
    let finishProbe!: () => void;
    const probeGate = new Promise<void>(resolve => { finishProbe = resolve; });
    const started = new Promise<void>(resolve => { probeStarted = resolve; });
    const upstream = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      const { origin, pathname } = new URL(String(url));
      if (origin === newOrigin && pathname === "/api/user/self") {
        probeStarted();
        await probeGate;
        return Response.json({ success: true, data: { id: 9, username: "Changed", quota: 0, used_quota: 0 } });
      }
      return upstream(url, options);
    });
    const pending = resources.request("/accounts/1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: "9", accessToken: "first-pat" }),
    });
    await started;
    await db()`update public.accounts set user_id='10',access_token='second-pat',
      credential_version=credential_version+1 where id=1`;
    finishProbe();
    const reply = await pending;
    expect(reply.status).toBe(409);
    expect(await db()`select user_id,access_token,credential_version from public.accounts where id=1`)
      .toEqual([{ user_id: "10", access_token: "second-pat", credential_version: "1" }]);
  });

  it("uses New API credentials and named groups alongside Sub2API and skips today's completed check-ins", async () => {
    await enroll();
    const subFetch = fetch.getMockImplementation()!;
    const newOrigin = "https://new.example";
    const calls: string[] = [];
    fetch.mockImplementation(async (url, options) => {
      const { origin, pathname } = new URL(String(url));
      if (origin !== newOrigin) return subFetch(url, options);
      const reply = (data: unknown) => Response.json({ success: true, data });
      if (pathname === "/api/status") return reply({ system_name: "New", version: "1", checkin_enabled: true });
      const headers = new Headers(options?.headers);
      if (headers.get("Authorization") !== "Bearer synthetic-pat" || headers.get("New-Api-User") !== "8")
        return new Response(null, { status: 401 });
      calls.push(pathname);
      if (pathname === "/api/user/self") return reply({ id: 8, username: "Other", quota: 500000, used_quota: 3000 });
      if (pathname === "/api/user/checkin") return reply({ stats: { checked_in_today: true, records: [{ checkin_date: today() }] } });
      if (pathname === "/api/token/") return reply({ items: [], total: 0 });
      if (pathname === "/api/user/self/groups") return reply({ vip: {}, auto: {} });
      return new Response(null, { status: 404 });
    });
    const { id: siteId } = await api("/sites", "POST", { origin: newOrigin });
    expect(await api(`/sites/${siteId}`)).toMatchObject({ name: "New", site_type: "new_api" });
    const { id } = await api("/accounts", "POST", { siteId, userId: "8", accessToken: "synthetic-pat" });
    await withSite(siteId, async () => {});
    expect(await api(`/accounts/${id}/groups`)).toEqual({ groups: [{ id: "vip", name: "vip" }] });
    expect(await batch("account-sync?skipModels=true")).toMatchObject({ total: 2, success: 2 });
    expect(calls).toContain("/api/user/checkin");
    expect((await api(`/accounts?siteId=${siteId}`)).items).toMatchObject([{ name: "Other", checked_today: true }]);
    fetch.mockClear();
    expect(await batch("account-checkin")).toMatchObject({ total: 2, skipped: 2 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
