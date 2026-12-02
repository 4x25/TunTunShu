import { afterEach, expect, test, vi } from "vitest";
import { adminApi } from "./auth.ts";
import { resources } from "./resources.ts";
import { TEST_IMAGES } from "./model-test-images.ts";
import type { EndpointType, FingerprintResult, TestResult } from "../shared/model-diagnostics.ts";

const query = vi.hoisted(() => vi.fn());
vi.mock("./db/client.ts", () => ({ database: () => query }));

const app = adminApi("test-admin").route("/", resources);
const modelId = "9223372036854775806";
const apiKey = "synthetic-key";

function target(endpointType: EndpointType = "openai_chat") {
  query.mockResolvedValueOnce([{
    upstreamName: "test-model",
    endpointType,
    apiKey,
    origin: "https://upstream.example",
    mappedModel: null,
  }]).mockResolvedValueOnce([]);
}

function request(path: string, body?: object) {
  return app.request(`/upstream-models/${modelId}/${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer test-admin", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function chatResponse(content: string | null, toolCalls?: object[]) {
  return Response.json({
    id: "synthetic-chat",
    object: "chat.completion",
    created: 1,
    model: "test-model",
    choices: [{
      index: 0,
      message: { role: "assistant", content, tool_calls: toolCalls },
      finish_reason: toolCalls ? "tool_calls" : "stop",
    }],
  });
}

afterEach(() => {
  query.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("模型诊断保留管理鉴权并拒绝不存在的模型", async () => {
  expect((await app.request(`/upstream-models/${modelId}/fingerprint`, { method: "POST" })).status).toBe(401);
  expect((await app.request("/upstream-models/invalid/fingerprint", {
    method: "POST",
    headers: { Authorization: "Bearer test-admin" },
  })).status).toBe(400);
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValueOnce([]);
  expect((await request("test", { kind: "chat" })).status).toBe(404);
  expect(query.mock.calls[0][1]).toBe(modelId);
});

test("对话、图像和工具测试从模型配置发请求并返回判定", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(chatResponse("20"))
    .mockResolvedValueOnce(chatResponse("红色"))
    .mockResolvedValueOnce(chatResponse(null, [{
      id: "weather-call",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"北京"}' },
    }]));
  vi.stubGlobal("fetch", fetchMock);

  target();
  expect(await (await request("test", { kind: "chat" })).json()).toMatchObject({ kind: "chat", pass: true });
  target();
  expect(await (await request("test", { kind: "vision" })).json()).toMatchObject({
    kind: "vision", pass: true, imageLabel: TEST_IMAGES[0].label,
  });
  target();
  expect(await (await request("test", { kind: "tool" })).json()).toMatchObject({
    kind: "tool", pass: true, toolCalls: [{ name: "get_weather", input: { city: "北京" } }],
  });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  const [url, init] = fetchMock.mock.calls[1];
  expect(String(url)).toBe("https://upstream.example/v1/chat/completions");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
  expect(init?.redirect).toBe("error");
  expect(init?.body).toContain(`data:image/png;base64,${TEST_IMAGES[0].data}`);
});

test.each([
  ["openai_responses", "/v1/responses"],
  ["claude_messages", "/v1/messages"],
  ["gemini_generate", "/v1beta/models/test-model:generateContent"],
] as const)("%s 使用对应端点并脱敏上游错误", async (endpointType, path) => {
  target(endpointType);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ error: { message: `Invalid key ${apiKey}` } }, { status: 400 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const out = await (await request("test", { kind: "chat" })).json() as TestResult;
  expect(out).toMatchObject({ endpointType, pass: false, httpStatus: 400 });
  expect(out.error).toBeTruthy();
  expect(out.error).not.toContain(apiKey);
  expect(new URL(String(fetchMock.mock.calls[0][0])).pathname).toBe(path);
});

test("指纹验证加载参考库并处理三条模拟采样", async () => {
  target();
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.stream) return Response.json({ error: { message: "不支持 SSE" } }, { status: 400 });
    return chatResponse(Array.from({ length: 332 }, (_, i) => (i * 61) % 355 + 1).join(", "));
  });
  vi.stubGlobal("fetch", fetchMock);
  const response = await request("fingerprint");
  expect(response.status).toBe(200);
  const result = await response.json() as FingerprintResult;
  expect(result).toMatchObject({ claimedModel: "test-model", usedOutputs: 3, bankModelCount: 60 });
  expect(result.samples).toHaveLength(3);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});
