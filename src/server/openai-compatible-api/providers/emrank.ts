import { z } from 'zod'
import { errors } from '../errors.ts'
import { parseParams } from '../handlers/json.ts'
import { fetchUpstreamModels } from '../handlers/models.ts'
import { systemOne } from './systemone.ts'
import type { Provider } from './types.ts'

const text = z.string().min(1)
const tokens = z.array(z.int().nonnegative()).min(1)
// EMRank 拒绝 user 等额外字段。维度由本次所选模型决定，交给上游校验。
const embeddingRequest = z.object({
  model: text,
  input: z.union([text, z.array(text).min(1), tokens, z.array(tokens).min(1)]),
  encoding_format: z.enum(['float', 'base64']).optional(),
  dimensions: z.int().positive().optional(),
})

const embeddingResponse = z.object({
  object: z.literal('list'),
  model: text,
  data: z.array(z.object({
    object: z.literal('embedding'),
    index: z.int().nonnegative(),
    embedding: z.union([z.array(z.number()).min(1), z.base64()]),
  })),
  usage: z.object({ prompt_tokens: z.int().nonnegative(), total_tokens: z.int().nonnegative() }),
})

function embeddings(raw: unknown, request: z.infer<typeof embeddingRequest>) {
  const { input, encoding_format = 'float' } = request
  // 单个 token 序列与单条文本都只生成一个向量。
  const count = typeof input === 'string' || typeof input[0] === 'number' ? 1 : input.length
  const response = embeddingResponse.safeParse(raw).data
  if (!response || response.data.length !== count) throw errors.upstreamError('Invalid embeddings response.')

  let dimensions = request.dimensions
  response.data.sort((a, b) => a.index - b.index)
  for (const [index, item] of response.data.entries()) {
    const vector = item.embedding
    // SDK 默认请求 Base64 编码的 Float32，网关保留原编码供 SDK 解码。
    const size = typeof vector === 'string' ? atob(vector).length / 4 : vector.length
    dimensions ??= size
    if (item.index !== index || (encoding_format === 'base64') !== (typeof vector === 'string')
      || !Number.isInteger(size) || size === 0 || size !== dimensions) {
      throw errors.upstreamError('Invalid embedding index, encoding or dimensions.')
    }
  }
  return response
}

export const emrank: Provider = {
  id: 'emrank',
  name: 'EMRank',
  defaultBaseUrl: 'https://emrank.tech/v1',
  models: (ctx) => fetchUpstreamModels(ctx, (model) => model.kind === 'decision' || model.kind === 'embedding'),
  decisions: systemOne,
  embeddings: {
    path: '/embeddings',
    prepare(body) {
      const json = parseParams(embeddingRequest, body)
      return { json, transformResponse: (raw) => embeddings(raw, json) }
    },
  },
}
