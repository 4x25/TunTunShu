import type { Decision } from 'openai/resources/decisions'
import { z } from 'zod'
import { errors } from '../errors.ts'
import { parseParams } from '../handlers/json.ts'
import { isRecord } from '../http.ts'
import type { JsonAdapter } from './types.ts'

const text = z.string().regex(/\S/)
const inputText = z.object({ type: z.literal('input_text'), text: z.string() })
const image = z.object({ type: z.literal('input_image'), image_url: text })
const json = z.object({
  type: z.literal('input_json'),
  data: z.custom((value) => isRecord(value) || (Array.isArray(value) && value.every(isRecord))),
})
const part = z.discriminatedUnion('type', [inputText, image, json])
const outputPart = z.discriminatedUnion('type', [
  z.object({ type: z.literal('output_text'), text: z.string() }),
  z.object({ type: z.literal('refusal'), refusal: z.string() }),
])
const message = { type: z.literal('message').optional() }
const toolItem = {
  call_id: text,
  id: z.string().nullish(),
  status: z.enum(['in_progress', 'completed', 'incomplete']).nullish(),
}
const call = { ...toolItem, name: text, namespace: z.string().nullish() }
const inputItem = z.union([
  z.object({ ...message, role: z.literal('user'), content: z.union([text, z.array(part).min(1)]) }),
  z.object({ ...message, role: z.enum(['system', 'developer']), content: z.union([text, z.array(inputText).min(1)]) }),
  z.object({ ...message, role: z.literal('assistant'), content: z.union([text, z.array(outputPart).min(1)]),
    phase: z.enum(['commentary', 'final_answer']).nullish() }),
  z.object({ type: z.literal('function_call'), ...call, arguments: z.string() }),
  z.object({ type: z.literal('custom_tool_call'), ...call, input: z.string() }),
  z.object({ type: z.enum(['function_call_output', 'custom_tool_call_output']), ...toolItem,
    output: z.union([z.string(), z.array(z.union([inputText, image])).min(1)]) }),
])

const question = {
  name: text.optional(),
  instructions: z.union([text, z.array(part).min(1)]),
}
const choice = z.object({ value: z.union([text, z.boolean()]), description: z.string().optional() })
const level = z.object({ label: text, description: z.string().optional() })
const decisionRequest = z.object({
  model: text,
  input: z.union([text, z.array(inputItem).min(1)]),
  questions: z.array(z.discriminatedUnion('type', [
    z.object({ ...question, type: z.literal('predicate') }),
    z.object({ ...question, type: z.literal('choice'), choices: z.array(choice).min(2).max(255) }),
    z.object({ ...question, type: z.literal('score'), levels: z.array(level).min(2).max(10) }),
  ])).min(1).max(64),
})
type DecisionRequest = z.infer<typeof decisionRequest>
type Question = DecisionRequest['questions'][number]

// Clef 的 images 是请求级数组。按出现顺序提取图片，在原位置保留引用，JSON 内的数据原样保留。
function extractImage(item: z.infer<typeof part>, images: string[], param: string) {
  if (item.type !== 'input_image') return item
  const prefix = /^data:image\/(png|jpeg|webp);base64,/i.exec(item.image_url)
  if (!prefix || item.image_url.length === prefix[0].length || !z.base64().safeParse(item.image_url.slice(prefix[0].length)).success) {
    throw errors.badRequest('EMRank requires a Base64 PNG, JPEG or WebP data URL.', `${param}.image_url`)
  }
  if (images.length >= 4) throw errors.badRequest('EMRank accepts at most 4 images.', param)
  images.push(item.image_url)
  return { type: 'input_text' as const, text: `[Image ${images.length}]` }
}

function state(input: DecisionRequest['input'], images: string[]) {
  if (typeof input === 'string') return input
  const calls = new Map<string, string>()
  return input.map((item, i) => {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      calls.set(item.call_id, item.type)
    } else if ('output' in item) {
      if (item.type !== `${calls.get(item.call_id)}_output`) {
        throw errors.badRequest('Tool output must match a preceding call.', `input.${i}.call_id`)
      }
      if (Array.isArray(item.output)) {
        return { ...item, output: item.output.map((p, j) => extractImage(p, images, `input.${i}.output.${j}`)) }
      }
    } else if (item.role === 'user' && Array.isArray(item.content)) {
      return { ...item, content: item.content.map((p, j) => extractImage(p, images, `input.${i}.content.${j}`)) }
    }
    return item
  })
}

function describe(label: string, description?: string): string {
  return description ? `${label}: ${description}` : label
}

function systemOneQuestion(q: Question, i: number, images: string[]) {
  const instructions = typeof q.instructions === 'string' ? q.instructions : q.instructions.map((p, j) => {
    const item = extractImage(p, images, `questions.${i}.instructions.${j}`)
    return item.type === 'input_json' ? JSON.stringify(item.data) : item.text
  }).join('\n')
  if (q.type === 'predicate') return { type: 'noul', instructions }
  if (q.type === 'score') {
    return { type: 'score', instructions, criteria: q.levels.map((l) => describe(l.label, l.description)) }
  }

  // 选项值既可以是布尔值也可以是字符串，不能用 String(value) 作键。
  const values = new Set<string | boolean>()
  const criteria = Object.fromEntries(q.choices.map(({ value, description }, j) => {
    if (values.has(value)) throw errors.badRequest('Choice values must be unique.', `questions.${i}.choices.${j}.value`)
    values.add(value)
    return [`c${j}`, describe(JSON.stringify(value), description)]
  }))
  return { type: 'choice', instructions, criteria }
}

const probability = z.number().min(0).max(1)
const distribution = { probabilities: z.record(z.string(), probability), confidence: probability }
const answer = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noul'), noul: probability }),
  z.object({ type: z.literal('choice'), ...distribution, choice: text }),
  z.object({ type: z.literal('score'), ...distribution, score: z.number().nonnegative(), legend: z.record(z.string(), z.string()) }),
])
const systemOneResponse = z.object({
  model: text,
  answers: z.record(z.string(), answer),
  usage: z.object({ input_tokens: z.int().nonnegative(), output_tokens: z.int().nonnegative() }),
})

function malformed(): never {
  throw errors.upstreamError('Upstream /systemone returned a malformed response.')
}

function decisionAnswer(q: Question, a: z.infer<typeof answer> | undefined): Decision['answers'][number] {
  const name = q.name ?? null
  if (q.type === 'predicate' && a?.type === 'noul') {
    return { type: 'predicate', name, probability: a.noul }
  }
  if (q.type === 'choice' && a?.type === 'choice') {
    const index = q.choices.findIndex((_, j) => a.choice === `c${j}`)
    if (index === -1 || Object.keys(a.probabilities).length !== q.choices.length) malformed()
    const probabilities = q.choices.map(({ value }, j) => ({ value, probability: a.probabilities[`c${j}`] ?? malformed() }))
    return { type: 'choice', name, choice: q.choices[index].value, confidence: a.confidence, probabilities }
  }
  if (q.type === 'score' && a?.type === 'score') {
    if (a.score > q.levels.length - 1 || Object.keys(a.probabilities).length !== q.levels.length) malformed()
    const probabilities = q.levels.map(({ label }, value) => {
      if (a.legend[value] === undefined) malformed()
      return { label, value, probability: a.probabilities[value] ?? malformed() }
    })
    return { type: 'score', name, score: a.score, confidence: a.confidence, probabilities }
  }
  return malformed()
}

function decision(raw: unknown, questions: Question[]): Decision {
  const response = systemOneResponse.safeParse(raw).data
  if (!response || Object.keys(response.answers).length !== questions.length) malformed()
  const { input_tokens, output_tokens } = response.usage
  return {
    model: response.model,
    answers: questions.map((q, i) => decisionAnswer(q, response.answers[`q${i}`])),
    usage: {
      input_tokens, output_tokens, total_tokens: input_tokens + output_tokens,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  }
}

export const systemOne: JsonAdapter = {
  path: '/systemone',
  maxRequestBytes: 13 * 1024 * 1024,
  prepare(body) {
    const { model, input, questions } = parseParams(decisionRequest, body)
    const images: string[] = []
    const evidence = state(input, images)
    // 上游问题名有字符集限制，按下标关联可保留中文名、无名题和客户端顺序。
    const entries = questions.map((q, i) => [`q${i}`, systemOneQuestion(q, i, images)])
    return {
      json: { model, state: evidence, questions: Object.fromEntries(entries), ...(images.length ? { images } : {}) },
      transformResponse: (raw) => decision(raw, questions),
    }
  },
}
