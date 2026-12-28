import { afterEach, expect, test, vi } from "vitest";
import { log, logger, pendingLogs, subscribeLogs } from "./logging.ts";

afterEach(() => vi.unstubAllEnvs());

test("应用日志会递归脱敏凭据和带凭据的 URL", () => {
  const entry = log({
    level: "error",
    source: "server",
    event: "synthetic.redaction",
    message: "Authorization: Bearer secret-token https://example.test/path?access_token=private",
    context: {
      password: "private-password",
      nested: { refresh_token: "private-refresh" },
      url: "https://user:password@example.test/?token=private",
    },
  });
  const serialized = JSON.stringify(entry);
  expect(serialized).not.toContain("private-password");
  expect(serialized).not.toContain("private-refresh");
  expect(serialized).not.toContain("private-token");
  expect(serialized).not.toContain("private");
  expect(serialized).toContain("[redacted]");
});

test("实时订阅与持久化队列共享脱敏结果，保留可定位事件的元数据", () => {
  vi.stubEnv("TTS_LOG_LEVEL", "debug");
  const receive = vi.fn();
  const remove = subscribeLogs(receive);
  try {
    const entry = logger.debug("browser", "operation.key", {
      siteId: "9007199254740993", accountId: "123", browserSessionId: "session-1", durationMs: 20,
      url: "https://hidden:user@example.test:8443/hidden-path?code=hidden-code#hidden-fragment",
      nested: [
        { key: "hidden-key", code: "KeyH", text: "hidden-text", unmodifiedText: "hidden-text" },
        { Cookie: "hidden-cookie", localStorage: { user: "hidden-user" }, SESSIONSTORAGE: "hidden-state" },
        { "x-api-key": "hidden-api-key", AUTH_KEY: "hidden-admin", credentials: "hidden-credentials" },
        { payload: "hidden-payload", post_data: "hidden-post", requestBody: "hidden-request", headers: { foo: "hidden-header" } },
        { clipboard: "hidden-clipboard", input: "hidden-input", params: { value: "hidden-params" } },
        { debug: "Basic hidden-auth", trace: "localStorage.setItem('a', 'hidden')", other: "eyJhidden.abc.xyz" },
        { error: Object.assign(new Error("hidden-message"), { detail: "hidden-db" }), buffer: Buffer.from("hidden") },
      ],
    });
    expect(receive).toHaveBeenCalledExactlyOnceWith(entry);
    expect(pendingLogs().at(-1)).toBe(entry);
    expect(JSON.stringify(entry)).not.toMatch(/hidden|KeyH/);
    expect(entry).toMatchObject({
      event: "operation.key", site_id: "9007199254740993", account_id: "123", browser_session_id: "session-1",
      context: { durationMs: 20, url: "https://example.test:8443" },
    });
  } finally {
    remove();
  }
});

test("最低级别同时应用于队列和实时流，订阅回调失败不会干扰应用", () => {
  vi.stubEnv("TTS_LOG_LEVEL", "warn");
  const before = pendingLogs().length;
  const broken = subscribeLogs(() => { throw new Error("subscriber offline"); });
  const receive = vi.fn();
  const remove = subscribeLogs(receive);
  try {
    logger.info("server", "filtered");
    const error = logger.error("database", "migration.failed");
    expect(receive).toHaveBeenCalledExactlyOnceWith(error);
    expect(pendingLogs().length).toBe(before + 1);
  } finally {
    remove();
    broken();
  }
});
