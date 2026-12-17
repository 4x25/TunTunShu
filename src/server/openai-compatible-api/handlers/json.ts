import type { ZodType } from 'zod'
import { errors } from '../errors.ts'
import { jsonResponse, readMediaInput } from '../http.ts'
import { callUpstream, parseJsonBody } from '../upstream.ts'
import type { ApiRequestContext } from './types.ts'

/** 用供应商的请求 schema 做白名单过滤，保留 OpenAI 错误中的参数位置。 */
export function parseParams<T>(schema: ZodType<T>, body: Record<string, unknown>): T {
  const result = schema.safeParse(body)
  if (result.success) return result.data
  const issue = result.error.issues[0]
  const param = issue.path.join('.')
  throw errors.badRequest(`Invalid parameter '${param}'. ${issue.message}`, param)
}

export async function handleJsonEndpoint(req: ApiRequestContext, kind: 'decisions' | 'embeddings'): Promise<Response> {
  const { provider, upstream, timeoutMs, headers } = req
  const adapter = provider[kind]
  if (!adapter) throw errors.unsupportedEndpoint(provider.id, kind)

  const body = await readMediaInput(req.c.req.raw, adapter.maxRequestBytes)
  if (body instanceof FormData) throw errors.invalidJson()
  if (typeof body.model !== 'string' || !body.model.trim()) throw errors.missingModel()
  if (body.stream === true) throw errors.badRequest(`Streaming is not supported for ${kind}.`, 'stream')

  const { json, transformResponse } = adapter.prepare(body)
  const res = await callUpstream({
    ctx: upstream, timeoutMs, errorContext: kind,
    request: { path: adapter.path, headers, json },
  })
  return jsonResponse(transformResponse(await parseJsonBody(res)))
}
