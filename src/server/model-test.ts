import { jsonSchema, streamText, tool, type ToolSet } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { database } from "./db/client.ts";
import { originInput } from "./newapi.ts";
import { applyRequestHeaders, redactUpstream } from "./request-headers.ts";
import type { TestKind, TestResult, TestToolCall } from "../shared/model-diagnostics.ts";
import type { ModelTarget } from "./model-target.ts";
import { TEST_IMAGES, type TestImage } from "./model-test-images.ts";

// ── 小工具 ────────────────────────────────────────────────────────────
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}
function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
function randCode(len: number): string {
  let s = "";
  for (let i = 0; i < len; i++) s += randInt(0, 9);
  return s;
}
/** 归一化:小写 + 去空白,用于宽松包含匹配。 */
function norm(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "");
}
/**
 * base64(无前缀)→ 字节。AI SDK 的 file 部件传二进制时,各 provider 会自行编码为
 * data URL / base64 source / inline_data;若直接传裸 base64 字符串,OpenAI provider
 * 会把它当作 URL 原样下发,导致上游报「URL must be ... data or file URL」。
 */
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
/** 由 base64 魔数嗅探图片 MIME,用于补 data URL 前缀。 */
function sniffImageMime(b64: string): string {
  if (b64.startsWith("/9j/")) return "image/jpeg";
  if (b64.startsWith("R0lGOD")) return "image/gif";
  if (b64.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

/** OpenAI Chat 的内联图片有时只包含裸 base64，发送前补成合法的 data URL。 */
function repairImageUrls(body: RequestInit["body"]) {
  if (typeof body !== "string" || !body.includes('"image_url"')) return body;
  try {
    const obj = JSON.parse(body);
    let changed = false;
    for (const message of obj?.messages ?? []) {
      if (!Array.isArray(message?.content)) continue;
      for (const part of message.content) {
        const url = part?.image_url?.url;
        if (part?.type === "image_url" && typeof url === "string" && !/^(https?:|data:|file:)/i.test(url)) {
          part.image_url.url = `data:${sniffImageMime(url)};base64,${url}`;
          changed = true;
        }
      }
    }
    if (changed) return JSON.stringify(obj);
  } catch {
    // 解析失败则原样发送
  }
  return body;
}

// ── 按端点类型构造 AI SDK 语言模型(baseURL=上游 origin, apiKey=上游 key) ──
export function buildModel(target: ModelTarget) {
  const { endpointType: ep, origin, apiKey: key, upstreamName: name, requestHeaders } = target;
  const base = originInput.parse(origin);
  const upstreamFetch: typeof globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin !== base) throw new Error("模型请求地址与站点不匹配");
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    return fetch(input, {
      ...init,
      body: ep === "openai_chat" ? repairImageUrls(init?.body) : init?.body,
      headers: applyRequestHeaders(headers, requestHeaders),
      redirect: "error",
    });
  };
  // new-api 各格式端点通常都接受 Bearer;Anthropic/Gemini provider 默认分别发
  // x-api-key / x-goog-api-key,这里再补 Authorization 兜底。
  const headers = { Authorization: `Bearer ${key}` };
  switch (ep) {
    case "openai_chat":
      return createOpenAI({ baseURL: `${base}/v1`, apiKey: key, fetch: upstreamFetch }).chat(name);
    case "openai_responses":
      return createOpenAI({ baseURL: `${base}/v1`, apiKey: key, fetch: upstreamFetch })
        .responses(name);
    case "claude_messages":
      return createAnthropic({ baseURL: `${base}/v1`, apiKey: key, headers, fetch: upstreamFetch })
        .languageModel(name);
    case "gemini_generate":
      return createGoogleGenerativeAI({
        baseURL: `${base}/v1beta`,
        apiKey: key,
        headers,
        fetch: upstreamFetch,
      }).languageModel(name);
    default: {
      const _exhaustive: never = ep;
      throw new Error(`未知端点类型: ${_exhaustive}`);
    }
  }
}

type Model = ReturnType<typeof buildModel>;
interface DiagnosticInput {
  prompt: string;
  image?: TestImage;
  tools?: ToolSet;
}
interface CaseOut {
  text: string;
  toolCalls: TestToolCall[];
}
interface CaseSpec extends DiagnosticInput {
  judge: (out: CaseOut) => { pass: boolean; reason: string };
}

const MAX_OUTPUT_TOKENS = 300;

/** 所有诊断都以流式请求上游，由 SDK 拼合文本和工具参数。 */
export async function streamDiagnostic(
  model: Model,
  { prompt, image, tools }: DiagnosticInput,
  options: {
    signal: AbortSignal;
    maxOutputTokens: number;
    onText?: (delta: string) => void;
  },
) {
  let streamError: unknown;
  const result = streamText({
    model,
    messages: [{
      role: "user",
      content: image ? [
        { type: "text", text: prompt },
        { type: "file", data: b64ToBytes(image.data), mediaType: image.mediaType },
      ] : prompt,
    }],
    tools,
    toolChoice: tools ? "auto" : undefined,
    maxOutputTokens: options.maxOutputTokens,
    maxRetries: 0,
    abortSignal: options.signal,
    onChunk: ({ chunk }) => {
      if (chunk.type === "text-delta") options.onText?.(chunk.text);
    },
    onError: ({ error }) => { streamError ??= error; },
  });
  // 首包失败时 SDK 可能只抛出“无输出”，流中途报错时也可能返回部分结果。
  // 两种情况都优先保留上游原始错误，交给调用方提取状态码并脱敏。
  const step = await Promise.resolve(result.finalStep).catch((error) => {
    throw streamError ?? error;
  });
  if (streamError != null) throw streamError;
  if (step.finishReason === "interrupted" || step.finishReason === "error") {
    throw new Error("流式输出未完整结束");
  }
  return step;
}

// ── 三类随机测试用例 ───────────────────────────────────────────────────
function buildCase(kind: TestKind): CaseSpec {
  if (kind === "chat") {
    if (Math.random() < 0.5) {
      const a = randInt(10, 99), b = randInt(10, 99);
      const expect = String(a + b);
      const prompt = pick([
        `请计算 ${a} + ${b}，只回答数字。`,
        `${a} 加 ${b} 等于多少？只给出数字。`,
        `算一下 ${a}+${b} 的结果（仅数字）。`,
      ]);
      return {
        prompt,
        judge: (out) => {
          const pass = norm(out.text).includes(norm(expect));
          return {
            pass,
            reason: pass
              ? `回复包含正确答案「${expect}」`
              : `回复未包含正确答案「${expect}」`,
          };
        },
      };
    }
    const code = randCode(6);
    const prompt = pick([
      `请原样返回这串验证码：${code}`,
      `复述这串字符（只回字符本身）：${code}`,
      `把下面的码原封不动重复一遍：${code}`,
    ]);
    return {
      prompt,
      judge: (out) => {
        const pass = norm(out.text).includes(norm(code));
        return {
          pass,
          reason: pass
            ? `回复包含验证码「${code}」`
            : `回复未包含验证码「${code}」`,
        };
      },
    };
  }

  if (kind === "vision") {
    const img = pick(TEST_IMAGES);
    const prompt = pick([
      "这张图片主要是什么颜色？用一个词回答。",
      "图中最醒目的颜色是什么？",
      "请说出图片里那个形状的颜色。",
      "看看这张图,它的主色调是？",
    ]);
    return {
      prompt,
      image: img,
      judge: (out) => {
        const hit = img.answers.find((a) => norm(out.text).includes(norm(a)));
        return {
          pass: !!hit,
          reason: hit
            ? `识别到颜色「${hit}」`
            : `未识别出预期颜色(应包含:${img.answers.join(" / ")})`,
        };
      },
    };
  }

  // kind === "tool"
  if (Math.random() < 0.5) {
    const city = pick(["北京", "上海", "东京", "巴黎", "纽约", "柏林", "杭州"]);
    const prompt = pick([
      `${city}现在天气怎么样？`,
      `帮我查一下${city}今天的天气。`,
      `${city}的实时天气如何？`,
    ]);
    const tools = {
      get_weather: tool({
        description: "查询指定城市的实时天气",
        inputSchema: jsonSchema({
          type: "object",
          properties: { city: { type: "string", description: "城市名称" } },
          required: ["city"],
          additionalProperties: false,
        }),
      }),
    };
    return {
      prompt,
      tools,
      judge: (out) => {
        const call = out.toolCalls.find((c) => c.name === "get_weather");
        if (!call) {
          return { pass: false, reason: "模型未发起 get_weather 工具调用" };
        }
        const cityArg = String(
          (call.input as { city?: unknown })?.city ?? "",
        );
        const argOk = norm(cityArg).includes(norm(city));
        return {
          pass: true,
          reason: argOk
            ? `已调用 get_weather,参数 city=${cityArg}`
            : `已调用 get_weather,但参数 city=「${cityArg}」与「${city}」不符`,
        };
      },
    };
  }
  const a = randInt(10, 99), b = randInt(10, 99);
  const prompt = pick([
    `请用工具计算 ${a} + ${b}。`,
    `用 add 工具算一下 ${a} 加 ${b}。`,
    `调用工具求 ${a}+${b} 的和。`,
  ]);
  const tools = {
    add: tool({
      description: "计算两个整数之和",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          a: { type: "number", description: "加数 a" },
          b: { type: "number", description: "加数 b" },
        },
        required: ["a", "b"],
        additionalProperties: false,
      }),
    }),
  };
  return {
    prompt,
    tools,
    judge: (out) => {
      const call = out.toolCalls.find((c) => c.name === "add");
      if (!call) return { pass: false, reason: "模型未发起 add 工具调用" };
      const arg = call.input as { a?: unknown; b?: unknown };
      const argOk = Number(arg?.a) === a && Number(arg?.b) === b;
      return {
        pass: true,
        reason: argOk
          ? `已调用 add,参数 a=${a}, b=${b}`
          : `已调用 add,但参数与期望(a=${a}, b=${b})不符`,
      };
    },
  };
}

export async function resolveUpstreamTimeoutMs(): Promise<number> {
  const rows = await database()<{ value: string }[]>`
    select value from public.system_settings
    where key = 'upstream_header_timeout_seconds' limit 1
  `;
  const n = Number(rows[0]?.value ?? 60);
  const sec = Number.isFinite(n) && n > 0 ? Math.min(n, 600) : 60;
  return Math.max(sec, 15) * 1000;
}

export function redactSecret(value: string, target: ModelTarget): string {
  return redactUpstream(value, target.requestHeaders, target.apiKey, "reply");
}

export function describeError(
  err: unknown,
  target: ModelTarget,
): { message: string; httpStatus?: number } {
  const e = err as {
    name?: string;
    message?: string;
    statusCode?: number;
    responseBody?: string;
  };
  if (e?.name === "TimeoutError" || e?.name === "AbortError") {
    return { message: "请求超时" };
  }
  const status = typeof e?.statusCode === "number" ? e.statusCode : undefined;
  const body = typeof e?.responseBody === "string"
    ? redactUpstream(e.responseBody, target.requestHeaders, target.apiKey).slice(0, 300)
    : "";
  const base = redactUpstream(e?.message ?? String(err), target.requestHeaders, target.apiKey);
  const message = [status, base, body && `| ${body}`]
    .filter(Boolean).join(" ").slice(0, 400);
  return { message, httpStatus: status };
}

function redactToolInput(value: unknown, target: ModelTarget): unknown {
  if (typeof value === "string") return redactSecret(value, target);
  if (Array.isArray(value)) return value.map((item) => redactToolInput(item, target));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      redactSecret(key, target),
      redactToolInput(item, target),
    ]));
  }
  return value;
}

/** 对某个上游模型按其 endpoint_type 直连上游发起一次测试。 */
export async function testUpstreamModel(
  target: ModelTarget,
  kind: TestKind,
  signal: AbortSignal,
): Promise<TestResult> {
  const { endpointType } = target;
  const spec = buildCase(kind);
  const timeoutMs = await resolveUpstreamTimeoutMs();
  const startedAt = Date.now();
  try {
    const model = buildModel(target);
    const step = await streamDiagnostic(model, spec, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    });
    const out: CaseOut = {
      text: step.text,
      toolCalls: step.toolCalls.map(({ toolName, input }) => ({ name: toolName, input })),
    };
    const { pass, reason } = spec.judge(out);
    return {
      endpointType,
      kind,
      prompt: spec.prompt,
      imageLabel: spec.image?.label,
      reply: redactSecret(out.text, target),
      toolCalls: out.toolCalls.map(({ name, input }) => ({
        name: redactSecret(name, target),
        input: redactToolInput(input, target),
      })),
      pass,
      reason: redactSecret(reason, target),
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const { message, httpStatus } = describeError(err, target);
    return {
      endpointType,
      kind,
      prompt: spec.prompt,
      imageLabel: spec.image?.label,
      reply: "",
      toolCalls: [],
      pass: false,
      reason: "请求失败",
      latencyMs: Date.now() - startedAt,
      httpStatus,
      error: message,
    };
  }
}
