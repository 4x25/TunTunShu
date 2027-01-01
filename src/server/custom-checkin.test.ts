import { afterEach, expect, it, vi } from "vitest";
import { checkinExample } from "../shared/checkin-example.ts";
import type { Account, Site } from "../shared/checkin-script.d.ts";
import { compileCheckin, customCheckin, runCustomCheckin } from "./custom-checkin.ts";
import { today } from "./checkin.ts";

const site = {
  origin: "https://site.example", custom_checkin_script: checkinExample,
  request_headers_enabled: true, request_headers: { "X-Site": "synthetic-header" },
} as unknown as Site;
const account = { user_id: "123", access_token: "synthetic-access", refresh_token: "synthetic-refresh" } as Account;
afterEach(() => vi.unstubAllGlobals());

it("compiles TypeScript once, without executing it on save, and isolates variables between accounts", async () => {
  const init = vi.fn();
  vi.stubGlobal("onScriptLoad", init);
  const source = `onScriptLoad();
    let n: number = 0;
    const supportsCheckin: CheckinScript['supportsCheckin'] = async (site, account) => ++n === 1;
    const isCheckedIn = async (site: Site, account: Account) => n !== 1;
    async function checkin(site: Site, account: Account): Promise<CheckinResult> {
      return { state: 'checked', quota: n };
    }`;
  expect(await compileCheckin(source)).toBe(await compileCheckin(source));
  expect(init).not.toHaveBeenCalled();
  for (let i = 0; i < 2; i++) {
    const script = await customCheckin({ ...site, custom_checkin_script: source }, account);
    expect(await runCustomCheckin(script)).toMatchObject({ state: "checked", record: { quota_awarded: 1 } });
  }
  expect(init).toHaveBeenCalledTimes(2);
});

it("rejects malformed code, missing functions and invalid return values", async () => {
  await expect(compileCheckin("function (" )).rejects.toThrow("第 1 行");
  await expect(compileCheckin("function checkin() {}" )).rejects.toThrow("supportsCheckin、isCheckedIn");
  const script = await customCheckin({ ...site, custom_checkin_script: `
    function supportsCheckin() { return 'false'; }
    function isCheckedIn() { return null; }
    function checkin() { return {state:'checked', quota:1.5}; }
  ` }, account);
  await expect(script.supportsCheckin()).rejects.toThrow("boolean");
  await expect(script.isCheckedIn()).rejects.toThrow("boolean");
  await expect(script.checkin()).rejects.toThrow("CheckinResult");
});

it("runs the editor example with site overrides and checks for challenges without repeating writes", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const ok = (data: unknown) => Response.json({ success: true, data });
  const status = (checkin_enabled = true) => ok({ checkin_enabled });
  const snapshot = (checked_in_today = false) => ok({ stats: { checked_in_today } });
  const challenge = () => Response.json({ success: false, message: "captcha" });
  const script = await customCheckin(site, account);
  fetch.mockResolvedValueOnce(status()).mockResolvedValueOnce(snapshot()).mockResolvedValueOnce(ok({ quota_awarded: 34 }));
  expect(await runCustomCheckin(script)).toMatchObject({ state: "checked", record: { checkin_date: today(), quota_awarded: 34 } });
  for (const [, init] of fetch.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Site")).toBe("synthetic-header");
    expect(headers.get("Authorization")).toBe("Bearer synthetic-access");
    expect(headers.get("New-Api-User")).toBe("123");
  }
  for (const [next, state] of [[false, "disabled"], [true, "manual_required"]] as const) {
    fetch.mockReset().mockResolvedValueOnce(status()).mockResolvedValueOnce(snapshot())
      .mockResolvedValueOnce(challenge()).mockResolvedValueOnce(status(next));
    if (next) fetch.mockResolvedValueOnce(snapshot());
    expect(await runCustomCheckin(script)).toMatchObject({ state });
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  }
});

it("redacts secrets in script exceptions and messages", async () => {
  const script = await customCheckin({ ...site, custom_checkin_script: `
    function supportsCheckin() { return true; }
    function isCheckedIn(site, account) { throw new Error(account.refresh_token + ' ' + account.access_token); }
    function checkin(site, account) { return {state:'failed', message:site.request_headers['X-Site']}; }
  ` }, account);
  await expect(script.isCheckedIn()).rejects.toThrow("isCheckedIn：[已隐藏] [已隐藏]");
  expect(await script.checkin()).toMatchObject({ state: "failed", message: "[已隐藏]" });
});
