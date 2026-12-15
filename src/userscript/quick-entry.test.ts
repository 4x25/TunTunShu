// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { detectUpstream, runQuickEntry } from "./quick-entry.ts";
import { toast } from "./toast.ts";

vi.mock("./config.ts", () => ({ config: { baseUrl: "https://admin.example", key: "synthetic" } }));
vi.mock("./toast.ts", () => ({ toast: vi.fn() }));
vi.mock("./capsule.ts", () => ({ TTS_UPSTREAM_UI: { progress: vi.fn(), showIdle: vi.fn() } }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("opens the Sub2API enrollment form with only the saved site ID and skips check-in", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(new Response("<html>SPA fallback</html>"))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { site_name: "Sub", version: "2" } }));
  const open = vi.fn();
  const request = vi.fn(options => options.onload({ status: 200, responseText: '{"id":"9007199254740993"}' }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("GM_xmlhttpRequest", request);
  vi.stubGlobal("GM_openInTab", open);

  const site = await detectUpstream();
  expect(site).toEqual({ siteType: "sub2api", name: "Sub" });
  await runQuickEntry(site!);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(1);
  const [{ url, data }] = request.mock.calls[0];
  expect(url).toBe("https://admin.example/api/sites");
  expect(JSON.parse(data)).toEqual({ origin: location.origin, siteType: "sub2api", detectedName: "Sub" });
  expect(open).toHaveBeenCalledWith("https://admin.example/#/upstream?site=9007199254740993&enroll=sub2api", { active: true });
  expect(toast).not.toHaveBeenCalled();
});
