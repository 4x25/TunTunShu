import { afterAll, expect, test, vi } from "vitest";
import { readFile } from "node:fs/promises";

vi.mock("./db/migrate.ts", () => ({ migrate: vi.fn() }));
vi.mock("./logging.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./logging.ts")>(), enableLogPersistence: vi.fn(),
}));
vi.mock("./env.ts", () => ({ readEnv: () => ({ AUTH_KEY: "test-admin" }) }));

vi.stubEnv("AUTH_KEY", "test-admin");
const { default: app } = await import("./dev.ts");
afterAll(() => vi.unstubAllEnvs());

test("开发入口的 public 静态文件支持缓存查询参数", async () => {
  const expected = await readFile("public/endpoint-icons-LICENSE.txt", "utf8");
  const response = await app.request("/endpoint-icons-LICENSE.txt?v=1");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/plain");
  expect(await response.text()).toBe(expected);
});

test("开发静态兜底之前仍由网关分流请求", async () => {
  const response = await app.request("/ifm/v1/models?version=1");
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ object: "list" });
  expect(response.headers.get("x-request-id")).toMatch(/^gw-/);
  const page = await app.request("/");
  expect(await page.text()).toContain('<script type="module" src="/@vite/client"></script>');
});
