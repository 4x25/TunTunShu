import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "./db/client.ts";
import { migrate } from "./db/migrate.ts";
import { isolatedPostgres, pgBin } from "./db/test-postgres.ts";
import { resources } from "./resources.ts";
import { findTask, withSite } from "./tasks.ts";

vi.mock("./db/client.ts", () => ({ database: vi.fn() }));
vi.hoisted(() => {
  // Match isolatedPostgres and let all six renewals compete for slots.
  vi.stubEnv("DATABASE_POOL_SIZE", "5");
  vi.stubEnv("TASK_CONCURRENCY", "32");
  vi.stubEnv("ACCOUNT_SYNC_CONCURRENCY", "16");
});
afterAll(() => vi.unstubAllEnvs());

describe.skipIf(!pgBin)("批量任务与 PostgreSQL", () => {
  const db = isolatedPostgres();
  beforeAll(async () => {
    vi.mocked(database).mockReturnValue(db());
    await migrate(db());
  });
  beforeEach(async () => {
    await db()`truncate public.sites,public.system_task_logs restart identity cascade`;
  });
  afterEach(() => vi.unstubAllGlobals());

  async function batch(kind: string) {
    const reply = await resources.request(`/tasks/${kind}`, { method: "POST" });
    expect(reply.status).toBe(202);
    const { taskId } = await reply.json();
    await vi.waitFor(() => expect(findTask(taskId)?.done).toBe(true), { timeout: 10_000 });
    return findTask(taskId);
  }

  it("uses the custom New API script before native flags, skips duplicates and isolates script failures", async () => {
    const calls: string[] = [];
    const ok = (data: unknown) => Response.json({ success: true, data });
    const origin = "https://custom.example";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path === "/api/status") return ok({ version: "1", system_name: "New", checkin_enabled: false });
      if (path === "/api/perf-metrics/summary") return ok({ models: [] });
      if (path === "/api/user/self") return ok({ id: 2, username: "Account", quota: 1234, used_quota: 6 });
      if (path === "/api/token/") return ok({ items: [], total: 0 });
      if (path === "/reward" && init?.method === "POST") return ok({ amount: 45 });
      throw new Error("unexpected request");
    }));
    const send = async (path: string, body?: unknown, status = 200) => {
      const response = await resources.request(path, { method: path.startsWith("/sites/") ? "PATCH" : "POST", body: JSON.stringify(body) });
      const text = await response.text();
      let data: unknown;
      try { data = JSON.parse(text); } catch { throw new Error(`${path} returned ${response.status}: ${text}`); }
      expect(response.status, JSON.stringify(data)).toBe(status);
      return data;
    };
    const config = { origin, name: "New", customCheckinEnabled: true };
    await send("/sites", { ...config, customCheckinScript: "function checkin(){}" }, 400);
    expect(await db()`select id from public.sites`).toHaveLength(0);
    const customCheckinScript = `
      async function supportsCheckin(site: Site, account: Account) { return account.user_id === '2'; }
      async function isCheckedIn(site: Site, account: Account) { return account.checkin_status === 'checked'; }
      async function checkin(site: Site, account: Account) {
        const res = await fetch(site.origin + '/reward', { method: 'POST' });
        return { state:'checked', quota:(await res.json()).data.amount };
      }`;
    const { id: siteId } = await send("/sites", { ...config, customCheckinScript }) as { id: string };
    await withSite(siteId, async () => {});
    await db()`insert into public.accounts(site_id,user_id,name,access_token,enabled,checkin_status)
      values (${siteId},'1','Disabled','inactive',false,'disabled'),(${siteId},'2','Account','synthetic',true,'disabled')`;
    expect(await batch("site-check")).toMatchObject({ success: 1 });
    expect(await db()`select custom_checkin_supported from public.sites`).toEqual([{ custom_checkin_supported: true }]);
    expect(await batch("account-checkin")).toMatchObject({ success: 1 });
    expect(await send("/accounts/2/checkin")).toMatchObject({ skipped: true, checkinStatus: "checked" });
    expect(calls.filter(path => path === "/reward")).toHaveLength(1);
    expect(calls).not.toContain("/api/user/checkin");
    expect(await db()`select quota,checkin_quota from public.accounts where user_id='2'`).toEqual([{ quota: "1234", checkin_quota: "45" }]);
    await send(`/sites/${siteId}`, { name: "Oops", customCheckinScript: "function checkin( " }, 400);
    expect(await db()`select name from public.sites`).toEqual([{ name: "New" }]);
    await send(`/sites/${siteId}`, { customCheckinScript: customCheckinScript.replace("return account.checkin_status === 'checked'", "throw new Error(account.access_token)") });
    expect(await send("/accounts/2/sync")).toMatchObject({ ok: false, profileOk: true, error: expect.stringContaining("[已隐藏]") });
    expect(await send("/accounts/2/checkin")).toMatchObject({ ok: false, checkinStatus: "failed", message: expect.stringContaining("[已隐藏]") });
    expect(await db()`select status from public.accounts where user_id='2'`).toEqual([{ status: "healthy" }]);
    expect(JSON.stringify(await db()`select message from public.system_task_logs`)).not.toContain("synthetic");
    await send(`/sites/${siteId}`, { customCheckinEnabled: false });
    expect(await send("/accounts/2/checkin")).toMatchObject({ checkinStatus: "disabled" });
    expect(calls.filter(path => path === "/reward")).toHaveLength(1);
  });

  it("任务历史只保存本地结果摘要，上游返回的错误详情仅用于当次操作", async () => {
    await db()`insert into public.sites(origin,name) values ('https://site.example','New')`;
    await db()`insert into public.accounts(site_id,user_id,name,access_token) values (1,'1','Account','test')`;
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: false, message: "private-response" }, { status: 503 })));
    for (const path of ["/sites/1/health-check", "/accounts/1/sync", "/accounts/1/checkin"]) {
      const result = await resources.request(path, { method: "POST" });
      expect(result.status).toBe(200);
      expect(await result.text()).toContain("private-response");
    }
    expect(await db()`select status,message from public.system_task_logs order by id`).toEqual([
      { status: "failed", message: "站点检测失败" },
      { status: "failed", message: "profile=rejected keys=rejected" },
      { status: "failed", message: "上游签到失败" },
    ]);
  });

  it("75 个站点依次检测、同步账号、签到，按 Key 批量写入去重后的模型", async () => {
    await db()`insert into public.sites(origin,name) select 'https://site-'||i||'.example','New' from generate_series(1,75) i`;
    await db()`insert into public.accounts(site_id,user_id,name,access_token) select id,'1','Account','test' from public.sites`;
    const keys = [1, 2, 3].map(id => ({ id, name: `Key ${id}`, key: `test-${id}`, status: 1 }));
    const models = ["gpt-test", "claude-test", "gemini-test", 'other,"test"',
      ...Array.from({ length: 96 }, (_, i) => `model-${i}`), "gpt-test"];
    const checked = new Set<string>();
    const ok = (data: unknown) => Response.json({ success: true, data });
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      const { origin, pathname } = new URL(String(url));
      switch (pathname) {
        case "/api/status": return ok({ version: "1", system_name: "New", checkin_enabled: true });
        case "/api/perf-metrics/summary": return ok({ models: [] });
        case "/api/user/self": return ok({ id: 1, username: "Account", quota: 100, used_quota: 0 });
        case "/api/token/": return ok({ items: keys, total: keys.length });
        case "/api/user/checkin":
          if (init?.method === "POST") checked.add(origin);
          return ok({ stats: { checked_in_today: checked.has(origin) } });
        case "/v1/models": return Response.json({ data: models.map(id => ({ id })) });
        default: throw new Error(`Unexpected path: ${pathname}`);
      }
    });
    vi.stubGlobal("fetch", upstream);

    for (const kind of ["site-check", "account-sync?skipModels=true", "account-checkin"])
      expect(await batch(kind)).toMatchObject({ total: 75, success: 75 });
    expect(checked.size).toBe(75);
    expect(await db()`select id from public.upstream_models`).toHaveLength(0);
    expect(await batch("key-model-sync")).toMatchObject({ total: 225, success: 225 });
    expect(await db()`select count(*)::int as count from public.upstream_models`).toEqual([{ count: 22_500 }]);
    expect(await db()`select name,endpoint_type from public.upstream_models where api_key_id=1 and name not like 'model-%' order by name`)
      .toEqual([
        { name: "claude-test", endpoint_type: "claude_messages" },
        { name: "gemini-test", endpoint_type: "gemini_generate" },
        { name: "gpt-test", endpoint_type: "openai_responses" },
        { name: 'other,"test"', endpoint_type: "openai_chat" },
      ]);
    upstream.mockResolvedValueOnce(Response.json({ data: [] }));
    expect((await resources.request("/api-keys/1/sync-models", { method: "POST" })).status).toBe(200);
    expect(await db()`select count(*)::int as count from public.upstream_models`).toEqual([{ count: 22_400 }]);
  }, 30_000);

  it("Sub2API 同时续期时在开启事务前排队，其他查询仍能取得连接", async () => {
    await db()`insert into public.sites(origin,name,site_type)
      select 'https://site-'||i||'.example','Sub','sub2api' from generate_series(1,6) i`;
    await db()`insert into public.accounts(site_id,user_id,name,access_token,refresh_token)
      select id,'1','Account','test','refresh' from public.sites`;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const upstream = vi.fn(async () => {
      await gate;
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal("fetch", upstream);
    const pending = batch("account-sync");
    try {
      await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
      expect(await db()`select 1 as value`).toEqual([{ value: 1 }]);
    } finally {
      release();
    }
    expect(await pending).toMatchObject({ total: 6, failed: 6 });
    expect(upstream).toHaveBeenCalledTimes(6);
  });
});
