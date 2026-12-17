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

function chunk(delta: object, finishReason: string | null = null) {
  return {
    id: "synthetic-stream",
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

function event(data: object) {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function chatResponse(...events: object[]) {
  return new Response(events.map(event).join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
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

test("对话、图像和工具测试均请求流式输出，拼合回复和工具参数后判定", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(chatResponse(chunk({ content: "2" }), chunk({ content: "0" }, "stop")))
    .mockResolvedValueOnce(chatResponse(chunk({ content: "红" }), chunk({ content: "色" }, "stop")))
    .mockResolvedValueOnce(chatResponse(
      chunk({ tool_calls: [{
        index: 0,
        id: "weather-call",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"北' },
      }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '京"}' } }] }),
      chunk({}, "tool_calls"),
    ));
  vi.stubGlobal("fetch", fetchMock);

  target();
  expect(await (await request("test", { kind: "chat" })).json()).toMatchObject({
    kind: "chat", pass: true, reply: "20",
  });
  target();
  expect(await (await request("test", { kind: "vision" })).json()).toMatchObject({
    kind: "vision", pass: true, reply: "红色", imageLabel: TEST_IMAGES[0].label,
  });
  target();
  expect(await (await request("test", { kind: "tool" })).json()).toMatchObject({
    kind: "tool", pass: true, toolCalls: [{ name: "get_weather", input: { city: "北京" } }],
  });
  expect(fetchMock).toHaveBeenCalledTimes(3);
  for (const [, init] of fetchMock.mock.calls) {
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: "test-model", stream: true });
  }
  const [url, init] = fetchMock.mock.calls[1];
  expect(String(url)).toBe("https://upstream.example/v1/chat/completions");
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${apiKey}`);
  expect(init?.redirect).toBe("error");
  expect(init?.body).toContain(`data:image/png;base64,${TEST_IMAGES[0].data}`);
});

test.each([
  ["openai_chat", "/v1/chat/completions"],
  ["openai_responses", "/v1/responses"],
  ["claude_messages", "/v1/messages"],
  ["gemini_generate", "/v1beta/models/test-model:streamGenerateContent"],
] as const)("%s 使用对应流式端点并脱敏上游错误", async (endpointType, path) => {
  target(endpointType);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({ error: { message: `Invalid key ${apiKey}` } }, { status: 400 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const out = await (await request("test", { kind: "chat" })).json() as TestResult;
  expect(out).toMatchObject({ endpointType, pass: false, httpStatus: 400 });
  expect(out.error).toBeTruthy();
  expect(out.error).not.toContain(apiKey);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0];
  const endpoint = new URL(String(url));
  expect(endpoint.pathname).toBe(path);
  if (endpointType === "gemini_generate") expect(endpoint.searchParams.get("alt")).toBe("sse");
  else expect(JSON.parse(String(init?.body)).stream).toBe(true);
});

test("流中途报错时即使已收到正确答案也返回脱敏的失败原因", async () => {
  target();
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(chatResponse(
    chunk({ content: "20" }),
    { error: { message: `上游中断 ${apiKey}` } },
  )));
  const out = await (await request("test", { kind: "chat" })).json() as TestResult;
  expect(out).toMatchObject({ pass: false, reason: "请求失败", reply: "" });
  expect(out.error).toContain("上游中断");
  expect(out.error).not.toContain(apiKey);
});

test("指纹验证使用三条流式采样，达到目标后主动停止并评分", async () => {
  target();
  const content = Array.from({ length: 332 }, (_, i) => (i * 61) % 355 + 1).join(", ") + ", ";
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => chatResponse(chunk({ content })));
  vi.stubGlobal("fetch", fetchMock);
  const response = await request("fingerprint");
  expect(response.status).toBe(200);
  const result = await response.json() as FingerprintResult;
  expect(result).toMatchObject({ claimedModel: "test-model", usedOutputs: 3, bankModelCount: 60 });
  expect(result.samples).toHaveLength(3);
  for (const sample of result.samples) {
    expect(sample.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(sample).toMatchObject({ accepted: true, capped: true, estimatedRate: true });
    expect(sample.error).toBeUndefined();
  }
  expect(fetchMock).toHaveBeenCalledTimes(3);
  for (const [, init] of fetchMock.mock.calls) expect(JSON.parse(String(init?.body)).stream).toBe(true);
});

test("指纹验证首包失败时每个样本只请求一次并保留脱敏的上游错误", async () => {
  target();
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({ error: { message: `网关错误 ${apiKey}` } }, { status: 503 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const result = await (await request("fingerprint")).json() as FingerprintResult;
  expect(fetchMock).toHaveBeenCalledTimes(3);
  for (const [, init] of fetchMock.mock.calls) expect(JSON.parse(String(init?.body)).stream).toBe(true);
  expect(result.usedOutputs).toBe(0);
  expect(result.samples).toHaveLength(3);
  for (const sample of result.samples) {
    expect(sample.error).toContain("503");
    expect(sample.error).toContain("网关错误");
  }
  expect(JSON.stringify(result)).not.toContain(apiKey);
});

test("指纹响应在结束前报告三个样本的进度，并返回最终用量指标", async () => {
  target();
  let finish!: () => void;
  const waitToFinish = new Promise<void>((resolve) => { finish = resolve; });
  const encoder = new TextEncoder();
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
