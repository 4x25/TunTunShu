import OpenAI from 'openai'
import { describe, expect, it, vi } from 'vitest'
import { createGatewayApp } from '../index.ts'

const model = 'cloudflare/clef'
const embeddingModel = 'Pro/BAAI/bge-m3'
const usage = { input_tokens: 337, output_tokens: 0 }
const predicate = { type: 'predicate', instructions: 'Is a refund requested?' } as const
const decision = { model, input: 'Please refund the extra charge.', questions: [predicate] }
const noul = { type: 'noul', noul: 0.9911 }
const vector = 'P0CvuyKk3zyqKxG9'
const floats = [-0.00534823490306735, 0.027299944311380386, -0.03544203191995621]

function embeddingList(...vectors: (number[] | string)[]) {
  return {
    object: 'list', model: embeddingModel, usage: { prompt_tokens: 3, total_tokens: 3 },
    data: vectors.map((embedding, index) => ({ index, object: 'embedding', embedding })),
  }
}

function gateway(env: Record<string, string> = {}) {
  const upstream = vi.fn<typeof fetch>()
  const app = createGatewayApp({ fetch: upstream, env })
  const client = new OpenAI({
    baseURL: 'https://gateway.example/emrank/v1', apiKey: 'sdk-test', maxRetries: 0,
    fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === 'data:,') return new Response('')
      return app.fetch(new Request(input, init))
    }, { Response }),
  })
  function post(path: string, body: unknown) {
    return app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  }
  function sent(index = 0) {
    const [url, init] = upstream.mock.calls[index]
    return {
      url, method: init?.method, auth: new Headers(init?.headers).get('authorization'),
      body: init?.body && JSON.parse(String(init.body)),
    }
  }
  return { app, client, post, upstream, sent }
}

describe('EMRank 模型发现与网关路由', () => {
  it('SDK 动态获取该凭据下的决策与嵌入模型，保留上游 ID 和归属', async () => {
    const { client, app, upstream, sent } = gateway()
    upstream.mockResolvedValueOnce(Response.json({ object: 'list', data: [
      { id: embeddingModel, kind: 'embedding', created: 1797185899, owned_by: 'Pro', default_dimensions: 1024 },
      { id: model, kind: 'decision', created: 1791720503, owned_by: 'cloudflare' },
      { id: 'unrelated', kind: 'rerank' }, { kind: 'decision' }, null,
    ] }))
    expect((await client.models.list()).data).toEqual([
      { id: embeddingModel, object: 'model', created: 1797185899, owned_by: 'Pro' },
      { id: model, object: 'model', created: 1791720503, owned_by: 'cloudflare' },
    ])
    expect(sent()).toMatchObject({ method: 'GET', url: 'https://emrank.tech/v1/models', auth: 'Bearer sdk-test' })
    upstream.mockResolvedValueOnce(Response.json({ data: [{ id: 'future/clef', kind: 'decision' }] }))
    const res = await app.request('/emrank/models', { headers: { 'x-api-key': 'other-test' } })
    expect((await res.json()).data).toEqual([{ id: 'future/clef', object: 'model', created: 0, owned_by: 'provider' }])
    expect(sent(1).auth).toBe('Bearer other-test')
  })

  it('模型列表沿用上游 401，决策沿用限流提示和自定义 URL', async () => {
    const { app, post, upstream, sent } = gateway({ EMRANK_BASE_URL: 'https://env.example' })
    upstream.mockResolvedValueOnce(Response.json({ error: { message: 'Bad key', code: 'invalid_api_key' } }, { status: 401 }))
    expect((await app.request('/emrank/v1/models')).status).toBe(401)
    expect(sent().url).toBe('https://env.example/v1/models')
    upstream.mockResolvedValueOnce(Response.json({ error: { message: 'Busy' } }, {
      status: 429, headers: { 'retry-after': '10', 'set-cookie': 'ignored' },
    }))
    const res = await post('/emrank/https://other.example/api?tenant=t/decisions', decision)
    expect(sent(1).url).toBe('https://other.example/api/systemone?tenant=t')
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('10')
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await res.json()).toMatchObject({ error: { code: 'rate_limit_exceeded', message: 'Busy' } })
  })

  it.each(['decisions', 'embeddings'])('限制 %s 方法及供应商能力', async (endpoint) => {
    const { app, post, upstream } = gateway()
    expect((await app.request(`/emrank/v1/${endpoint}`)).status).toBe(405)
    const custom = await post(`/emrank/https://custom.example/v1/videos/${endpoint}`, {})
    expect(custom.status).toBe(400)
    expect(await custom.json()).toMatchObject({ error: { param: 'model' } })
    const res = await post(`/ifm/v1/${endpoint}`, {})
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { code: 'unsupported_endpoint' } })
    expect(upstream).not.toHaveBeenCalled()
  })
})

describe('OpenAI Decisions ↔ EMRank System One', () => {
  it('保留工具调用与执行结果的 ID 和完成状态，供模型判断任务进度', async () => {
    const { client, upstream, sent } = gateway()
    const input = [
      { type: 'function_call', call_id: 'a', name: 'lookup', arguments: '{}', id: 'one', status: 'completed' },
      { type: 'function_call_output', call_id: 'a', output: 'partial', id: 'two', status: 'incomplete' },
      { type: 'custom_tool_call', call_id: 'b', name: 'check', input: 'order', status: 'in_progress' },
      { type: 'custom_tool_call_output', call_id: 'b', output: 'pending', status: null },
    ] as const
    upstream.mockResolvedValueOnce(Response.json({ model, usage, answers: { q0: noul } }))
    await client.decisions.create({ ...decision, input: [...input] })
    expect(sent().body.state).toEqual(input)
  })

  it('SDK 混合提问后按原顺序还原名称、布尔选项、评分标签、置信度和 token 数', async () => {
    const { client, upstream, sent } = gateway()
    upstream.mockResolvedValueOnce(Response.json({ model, usage, answers: {
      q2: { type: 'score', score: 1.6786, confidence: 0.3653, probabilities: { 0: 0.0411, 1: 0.2392, 2: 0.7197 },
        legend: { 0: 'Low: No rush', 1: 'Normal', 2: 'High' } },
      q0: noul,
      q1: { type: 'choice', choice: 'c1', confidence: 0.9741, probabilities: { c2: 0.005, c1: 0.9913, c0: 0.0037 } },
    } }))
    const result = await client.decisions.create({ ...decision, questions: [
      predicate,
      { type: 'choice', name: '退款', instructions: 'Issue a refund?', choices: [
        { value: 'true' }, { value: true, description: 'Approve' }, { value: false },
      ] },
      { type: 'score', name: 'priority', instructions: 'How urgent?', levels: [
        { label: 'Low', description: 'No rush' }, { label: 'Normal' }, { label: 'High' },
      ] },
    ] })
    expect(sent()).toEqual({ method: 'POST', url: 'https://emrank.tech/v1/systemone', auth: 'Bearer sdk-test', body: {
      model, state: decision.input, questions: {
        q0: { type: 'noul', instructions: predicate.instructions },
        q1: { type: 'choice', instructions: 'Issue a refund?', criteria: { c0: '"true"', c1: 'true: Approve', c2: 'false' } },
        q2: { type: 'score', instructions: 'How urgent?', criteria: ['Low: No rush', 'Normal', 'High'] },
      },
    } })
    expect(result).toEqual({ model, answers: [
      { type: 'predicate', name: null, probability: 0.9911 },
      { type: 'choice', name: '退款', choice: true, confidence: 0.9741, probabilities: [
        { value: 'true', probability: 0.0037 }, { value: true, probability: 0.9913 }, { value: false, probability: 0.005 },
      ] },
      { type: 'score', name: 'priority', score: 1.6786, confidence: 0.3653, probabilities: [
        { value: 0, label: 'Low', probability: 0.0411 }, { value: 1, label: 'Normal', probability: 0.2392 },
        { value: 2, label: 'High', probability: 0.7197 },
      ] },
    ], usage: { ...usage, total_tokens: 337, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 } } })
    expect(upstream).toHaveBeenCalledTimes(1)
  })

  it('按顺序提取消息、工具输出和指令里的图片，保留 JSON 内的同名普通字段', async () => {
    const { client, upstream, sent } = gateway()
    const data = { type: 'input_image', image_url: 'https://example.com/ordinary-data' }
    const image = (content: string) => ({ type: 'input_image' as const, image_url: `data:image/png;base64,${content}` })
    const images = [image('YQ=='), image('Yg=='), image('Yw==')]
    upstream.mockResolvedValueOnce(Response.json({ model: 'ollama/clef', usage, answers: { q0: noul } }))
    await client.decisions.create({ model: 'ollama/clef', input: [
      { role: 'developer', content: 'Check colors.' },
      { role: 'user', content: [{ type: 'input_json', data }, images[0]] },
      { type: 'function_call', name: 'lookup', call_id: 't1', arguments: '{}' },
      { type: 'function_call_output', call_id: 't1', output: [images[1]] },
    ], questions: [{ type: 'predicate', instructions: [{ type: 'input_text', text: 'Matches?' }, images[2]] }] })
    expect(sent().body).toEqual({ model: 'ollama/clef', images: images.map((i) => i.image_url), state: [
      { role: 'developer', content: 'Check colors.' },
      { role: 'user', content: [{ type: 'input_json', data }, { type: 'input_text', text: '[Image 1]' }] },
      { type: 'function_call', name: 'lookup', call_id: 't1', arguments: '{}' },
      { type: 'function_call_output', call_id: 't1', output: [{ type: 'input_text', text: '[Image 2]' }] },
    ], questions: { q0: { type: 'noul', instructions: 'Matches?\n[Image 3]' } } })
  })

  it.each([
    { stream: true }, { input: [] }, { questions: [] }, { questions: Array(65).fill(predicate) },
    { input: [{ type: 'function_call_output', call_id: 'missing', output: 'test' }] },
    { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/image.jpg' }] }] },
    { questions: [{ ...predicate, type: 'choice', choices: [{ value: false }, { value: false }] }] },
    { questions: [{ ...predicate, type: 'score', levels: [{ label: 'only' }] }] },
  ])('在转发前拒绝无法转换的决策请求 #%#', async (invalid) => {
    const { post, upstream } = gateway()
    const res = await post('/emrank/v1/decisions', { ...decision, ...invalid })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { type: 'invalid_request_error', param: expect.any(String) } })
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each([{ q1: noul }, { q0: { ...noul, noul: 1.2 } }, { q0: { type: 'choice', choice: 'a', confidence: 1, probabilities: { a: 1 } } }])(
    '上游缺失答案、越界或答错题型时返回网关错误 #%#', async (answers) => {
      const { client, upstream } = gateway()
      upstream.mockResolvedValueOnce(Response.json({ model, usage, answers }))
      await expect(client.decisions.create(decision)).rejects.toMatchObject({ status: 503, code: 'upstream_error' })
    },
  )
})

describe('EMRank Embeddings', () => {
  it('SDK 自动解码默认 Base64，显式指定编码时保持原格式，过滤 user', async () => {
    const { client, upstream, sent } = gateway()
    upstream.mockResolvedValueOnce(Response.json(embeddingList(vector))).mockResolvedValueOnce(Response.json(embeddingList(vector)))
    const request = { model: embeddingModel, input: 'blue', user: 'local' }
    const result = await client.embeddings.create(request)
    expect(Array.from(result.data[0].embedding)).toEqual(floats)
    expect(sent()).toEqual({ url: 'https://emrank.tech/v1/embeddings', method: 'POST', auth: 'Bearer sdk-test',
      body: { model: embeddingModel, input: 'blue', encoding_format: 'base64' } })
    expect(await client.embeddings.create({ ...request, encoding_format: 'base64' })).toEqual(embeddingList(vector))
  })

  it.each([['blue', '红色'], [[100, 180], [22, 33]]])('批量传输 %j 时按 index 还原向量', async (first, second) => {
    const { post, upstream, sent } = gateway()
    const batch = embeddingList(floats, [0, 1, 2])
    upstream.mockResolvedValueOnce(Response.json({ ...batch, data: batch.data.toReversed() }))
    const body = { model: embeddingModel, input: [first, second], encoding_format: 'float', dimensions: 3 }
    const res = await post('/emrank/embeddings', { ...body, extra: 'drop' })
    expect(await res.json()).toEqual(batch)
    expect(sent().body).toEqual(body)
  })

  it('单个 token 序列得到一个向量，保留不支持的维度错误', async () => {
    const { post, upstream } = gateway()
    const body = { model: embeddingModel, input: [100, 180] }
    upstream.mockResolvedValueOnce(Response.json(embeddingList(floats)))
    expect(await (await post('/emrank/v1/embeddings', body)).json()).toEqual(embeddingList(floats))
    upstream.mockResolvedValueOnce(Response.json({ error: { message: 'Invalid dimensions', code: 'unsupported_capability' } }, { status: 400 }))
    const res = await post('/emrank/v1/embeddings', { ...body, dimensions: 512 })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { code: 'unsupported_capability' } })
  })

  it.each([[], ['text', 123], [-1], [[2.5]]])('拒绝空值或混合类型的输入 #%#', async (...input) => {
    const { post, upstream } = gateway()
    expect((await post('/emrank/v1/embeddings', { model: embeddingModel, input })).status).toBe(400)
    expect(upstream).not.toHaveBeenCalled()
  })

  it.each([embeddingList(floats), embeddingList(floats, []), embeddingList(floats, [1]), embeddingList(vector, vector)])(
    '拒绝数量、形状或编码不匹配的向量 #%#', async (response) => {
      const { post, upstream } = gateway()
      upstream.mockResolvedValueOnce(Response.json(response))
      const res = await post('/emrank/v1/embeddings', { model: embeddingModel, input: ['blue', 'red'] })
      expect(res.status).toBe(503)
      expect(await res.json()).toMatchObject({ error: { code: 'upstream_error' } })
    },
  )
})
