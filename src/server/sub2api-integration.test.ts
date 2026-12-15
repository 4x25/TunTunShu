import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { database } from "./db/client.ts";
import { today } from "./checkin.ts";
import { migrate } from "./db/migrate.ts";
import { isolatedPostgres, pgBin } from "./db/test-postgres.ts";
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
    await db()`truncate tts.sites,tts.system_task_logs restart identity cascade`;
    rotations = 0;
    incomplete = failUsage = false;
    keys = [upstreamKey];
    fetch.mockReset().mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      const headers = new Headers(options?.headers);
      const body = options?.body ? JSON.parse(String(options.body)) : undefined;
      const method = options?.method ?? "GET";
      if (path === "/health") return Response.json({ status: "ok" });
      if (path === "/api/v1/settings/public") return ok({ site_name: "Sub", version: "1" });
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

  async function enroll(quickEntry = false) {
    const result = await api("/accounts", "POST", { siteId: "1", refreshToken: `rt-${rotations}`, quickEntry });
    await withSite("1", async () => {});
    expect(await api(`/tasks/${result.taskId}`)).toMatchObject({ total: 1, done: true, success: 1 });
    return result;
  }

  async function batch(kind: string) {
    const { taskId } = await api(`/tasks/${kind}`, "POST", undefined, 202);
    await vi.waitFor(() => expect(findTask(taskId)?.done).toBe(true));
    return api(`/tasks/${taskId}`);
  }

  it("commits the rotated pair before failed reads, preserves snapshots and never checks in", async () => {
    expect(await enroll()).toMatchObject({ id: "1", updated: false });
    const { items } = await api("/accounts");
    expect(items).toMatchObject([{ name: "Test", site_type: "sub2api", quota: "8125000", used_quota: "1234567",
      quota_per_unit: 1000000, site_checkin_enabled: false, status: "healthy" }]);
    expect(JSON.stringify([items, await api("/accounts/1/credentials")])).not.toMatch(/rt-1|jwt-1/);
    expect((await api("/upstream-models")).items).toMatchObject([{ name: "example-model", perf: { state: "unsupported" } }]);
    await db()`update tts.accounts set access_token_expires_at=now(), token_refreshed_at=now()-interval '1 day'`;
    keys = [];
    incomplete = failUsage = true;
    expect(await batch("site-check")).toMatchObject({ success: 1 });
    expect(await batch("account-sync?skipModels=true")).toMatchObject({ failed: 1 });
    expect(await db()`select access_token,refresh_token,status,used_quota from tts.accounts`)
      .toEqual([{ access_token: "jwt-2", refresh_token: "rt-2", status: "healthy", used_quota: "1234567" }]);
    fetch.mockClear();
    expect(await batch("account-checkin")).toMatchObject({ skipped: 1 });
    expect(await api("/accounts/1/checkin", "POST")).toMatchObject({ skipped: true, checkinStatus: "disabled" });
    expect(fetch).not.toHaveBeenCalled();
    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(rotations).toBe(2);
    expect(JSON.stringify(await db()`select message from tts.system_task_logs`)).not.toMatch(/jwt-|rt-|synthetic-key/);
  });

  it("reuses the staged enrollment on retry, verifies replacements and creates defaults only on empty quick entry", async () => {
    keys = [];
    fetch.mockResolvedValueOnce(ok(pair(1))).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await api("/accounts", "POST", { siteId: "1", refreshToken: "rt-0" }, 502);
    rotations = 1;
    expect(await api("/accounts", "POST", { siteId: "1", refreshToken: "rt-0", quickEntry: true }))
      .toMatchObject({ id: "1", updated: false });
    await withSite("1", async () => {});
    expect(keys).toMatchObject([{ group_id: 12, name: "DEFAULT - Premium" }]);
    await api("/accounts/1", "PATCH", { name: "Custom account" });
    expect(await enroll(true)).toMatchObject({ id: "1", updated: true });
    expect(keys).toHaveLength(1);
    expect((await api("/accounts")).items).toMatchObject([{ name: "Custom account" }]);
    fetch.mockResolvedValueOnce(ok(pair(3))).mockResolvedValueOnce(ok({ ...user, id: 8 }));
    await api("/accounts/1", "PATCH", { refreshToken: "different-user" }, 409);
    expect(await db()`select refresh_token from tts.accounts`).toEqual([{ refresh_token: "rt-2" }]);
    await api("/sites/1", "PATCH", { siteType: "new_api" }, 409);
  });

  it("serializes rotation across workers, handles an early expiry and pauses after a lost response", async () => {
    await enroll();
    await db()`update tts.accounts set access_token_expires_at=now()`;
    const [account] = await db()<AccountSession[]>`select a.*,s.origin from tts.accounts a join tts.sites s on s.id=a.site_id`;
    const read = () => readSub(account, async current => current.access_token);
    expect(await Promise.all([read(), read()])).toEqual(["jwt-2", "jwt-2"]);
    expect(rotations).toBe(2);
    fetch.mockResolvedValueOnce(Response.json({ code: "TOKEN_EXPIRED", message: "Token has expired" }, { status: 401 }));
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: true });
    expect(rotations).toBe(3);
    await db()`update tts.accounts set access_token_expires_at=now()`;
    fetch.mockClear().mockRejectedValueOnce(new Error("timeout"));
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: false });
    expect(await api("/accounts/1/sync", "POST")).toMatchObject({ ok: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    await db()`update tts.accounts set refresh_retry_at=null`;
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
      await tx`insert into tts.api_keys(account_id,upstream_token_id,name,key,upstream_status)
        values (1,21,'Concurrent','concurrent-key',1)`;
      await tx`update tts.accounts set key_snapshot_version=key_snapshot_version+1 where id=1`;
    });
    release();
    expect(await pendingSync).toMatchObject({ ok: false });
    expect(await db()`select upstream_token_id,key from tts.api_keys order by upstream_token_id`)
      .toContainEqual({ upstream_token_id: "21", key: "concurrent-key" });
  });

  it("retains Sub2API model mapping and local preferences while models temporarily disappear", async () => {
    await enroll();
    let visible = true;
    const upstream = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, options) => {
      if (new URL(String(url)).pathname === "/v1/models")
        return Response.json({ data: visible ? [{ id: "example-model" }] : [] });
      return upstream(url, options);
    });
    await db()`insert into tts.models(name) values ('mapped') on conflict do nothing`;
    await db()`update tts.upstream_models set model_id=(select id from tts.models where name='mapped'),
      endpoint_type='claude_messages',enabled=false where name='example-model'`;
    visible = false;
    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect(await db()`select u.name,u.model_id,u.endpoint_type,u.enabled,u.status from tts.upstream_models u`)
      .toEqual([{ name: "example-model", model_id: "1", endpoint_type: "claude_messages", enabled: false, status: "unavailable" }]);
    visible = true;
    expect(await batch("key-model-sync")).toMatchObject({ success: 1 });
    expect(await db()`select u.name,u.model_id,u.endpoint_type,u.enabled,u.status from tts.upstream_models u`)
      .toEqual([{ name: "example-model", model_id: "1", endpoint_type: "claude_messages", enabled: false, status: "healthy" }]);
  });

  it("redeems a short-lived, one-time Sub2API login ticket for the selected account", async () => {
    await enroll();
    const { ticket } = await api("/accounts/1/login-ticket", "POST") as { ticket: string };
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await api("/userscript/sub2api-login/redeem", "POST", { ticket }))
      .toMatchObject({ origin, userId: "7", accessToken: "jwt-1", refreshToken: "rt-1" });
    await api("/userscript/sub2api-login/redeem", "POST", { ticket }, 400);

    const expired = await api("/accounts/1/login-ticket", "POST") as { ticket: string };
    const ticketHash = createHash("sha256").update(expired.ticket).digest("hex");
    await db()`update tts.sub2api_login_tickets set expires_at=now()-interval '1 second' where ticket_hash=${ticketHash}`;
    await api("/userscript/sub2api-login/redeem", "POST", expired, 400);
    expect(await db()`select count(*)::int as count from tts.sub2api_login_tickets`).toEqual([{ count: 0 }]);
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
    expect(await db()`select key,upstream_status from tts.api_keys where id=1`)
      .toEqual([{ key: "synthetic-key", upstream_status: 1 }]);
  });

  it.each([false, true])("reports rejected default Key writes and imports successful groups (partial=%s)", async partial => {
    keys = [];
    const upstream = fetch.getMockImplementation()!;
    const operations = new Set<string>();
    fetch.mockImplementation(async (url, options) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/v1/groups/available" && partial)
        return ok([{ id: 12, name: "Premium" }, { id: 13, name: "Other" }]);
      if (path === "/api/v1/keys" && options?.method === "POST") {
        const operation = new Headers(options.headers).get("Idempotency-Key");
        if (operation) operations.add(operation);
        if (!partial || JSON.parse(String(options.body)).group_id === 13)
          return Response.json({ code: 400, reason: "API_KEY_UNAVAILABLE" }, { status: 400 });
      }
      return upstream(url, options);
    });
    const { taskId } = await api("/accounts", "POST", { siteId: "1", refreshToken: "rt-0", quickEntry: true });
    await withSite("1", async () => {});
    expect(await api(`/tasks/${taskId}`)).toMatchObject({ done: true, failed: 1, success: 0 });
    expect((await api("/accounts")).totalCount).toBe(1);
    expect(operations.size).toBe(partial ? 2 : 1);
    expect((await api("/api-keys")).totalCount).toBe(partial ? 1 : 0);
    expect((await api("/upstream-models")).totalCount).toBe(partial ? 1 : 0);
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

  it("rejects a New API credential update based on a stale account version", async () => {
    const newOrigin = "https://new.example";
    await db()`insert into tts.sites(origin,name,site_type) values (${newOrigin},'New','new_api')`;
    await db()`insert into tts.accounts(site_id,user_id,name,access_token)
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
    await db()`update tts.accounts set user_id='10',access_token='second-pat',
      credential_version=credential_version+1 where id=1`;
    finishProbe();
    const reply = await pending;
    expect(reply.status).toBe(409);
    expect(await db()`select user_id,access_token,credential_version from tts.accounts where id=1`)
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
