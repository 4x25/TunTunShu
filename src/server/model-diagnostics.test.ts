import { afterEach, expect, test, vi } from "vitest";
import { adminApi } from "./auth.ts";
import { resources } from "./resources.ts";
import { TEST_IMAGES } from "./model-test-images.ts";
import { fingerprintStreamType, type EndpointType, type FingerprintEvent, type FingerprintResult, type TestResult } from "../shared/model-diagnostics.ts";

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

function request(path: string, body?: object, accept = "application/json") {
  return app.request(`/upstream-models/${modelId}/${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer test-admin", "Content-Type": "application/json", Accept: accept },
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
  expect(result.samples.every((sample) => sample.firstTextMs === null && sample.estimatedRate)).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

test("指纹响应在结束前报告三个样本的进度，并返回最终用量指标", async () => {
  target();
  let finish!: () => void;
  const waitToFinish = new Promise<void>((resolve) => { finish = resolve; });
  const encoder = new TextEncoder();
  const chunk = (delta: object, finishReason: string | null = null) => ({
    id: "synthetic-stream",
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
  const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(encoder.encode(event(chunk({ role: "assistant", content: "22, " }))));
        await waitToFinish;
        controller.enqueue(encoder.encode(
          event(chunk({ content: "42, 18" })) +
          event(chunk({}, "stop")) +
          event({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 } }) +
          "data: [DONE]\n\n",
        ));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  ));
  vi.stubGlobal("fetch", fetchMock);

  const response = await request("fingerprint", undefined, fingerprintStreamType);
  expect(response.headers.get("Content-Type")).toContain(fingerprintStreamType);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const live = new Set<number>();
  let data = "";
  const events: FingerprintEvent[] = [];
  try {
    while (live.size < 3) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      data += decoder.decode(value, { stream: true });
      const lines = data.split("\n");
      data = lines.pop() ?? "";
      for (const line of lines) {
        const update: FingerprintEvent = JSON.parse(line);
        events.push(update);
        if (update.type === "sample" && !update.sample.done && update.sample.parsedNumbers > 0) {
          expect(update.sample.firstTextMs).toBeGreaterThanOrEqual(0);
          live.add(update.sample.index);
        }
      }
    }
    expect(events.every((update) => update.type === "sample" && !update.sample.done)).toBe(true);
    finish();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      data += decoder.decode(value, { stream: true });
    }
    const remaining: FingerprintEvent[] = data.trim().split("\n").map((line) => JSON.parse(line));
    const completed = remaining.flatMap((update) => update.type === "sample" && update.sample.done ? [update.sample] : []);
    expect(completed).toHaveLength(3);
    for (const sample of completed) {
      expect(sample).toMatchObject({ parsedNumbers: 3, estimatedRate: false, accepted: false });
      expect(sample.tokensPerSecond).toBeGreaterThan(0);
      expect(sample.latencyMs).toBeGreaterThanOrEqual(sample.firstTextMs!);
    }
    expect(remaining.at(-1)).toMatchObject({ type: "result", result: { claimedModel: "test-model" } });
  } finally {
    finish();
    await reader.cancel();
  }
});
