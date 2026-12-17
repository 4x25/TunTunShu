import { jsonResponse, isRecord } from '../http.ts'
import type { ModelListContext } from '../providers/types.ts'
import { callUpstream, parseJsonBody } from '../upstream.ts'
import { errors } from '../errors.ts'
import type { ApiRequestContext } from './types.ts'
import type { ModelInfo, ModelListResponse } from '../types.ts'

export async function handleModels(req: ApiRequestContext): Promise<Response> {
  const { provider, upstream } = req

  const models = Array.isArray(provider.models) ? provider.models
    : await provider.models({ ...upstream, headers: req.headers, timeoutMs: req.timeoutMs })

  if (!Array.isArray(models)) {
    throw errors.upstreamError('Provider model list function returned a non-array value.')
  }

  const body: ModelListResponse = {
    object: 'list',
    data: models
      .filter((m) => isRecord(m) && typeof m.id === 'string')
      .map((m) => ({
        id: (m as { id: string }).id,
        object: 'model' as const,
        created: typeof m.created === 'number' ? m.created : 0,
        owned_by: typeof m.ownedBy === 'string' ? m.ownedBy : 'provider',
      })),
  }
  return jsonResponse(body)
}

/** 动态列表沿用本网关请求的鉴权和超时，先按上游元数据筛选再归一化。 */
export async function fetchUpstreamModels(
  upstream: ModelListContext,
  include: (model: Record<string, unknown>) => boolean,
): Promise<ModelInfo[]> {
  const res = await callUpstream({
    ctx: upstream,
    timeoutMs: upstream.timeoutMs,
    errorContext: 'models',
    request: { path: '/models', method: 'GET', headers: upstream.headers },
  })
  const parsed = await parseJsonBody(res)
  if (!isRecord(parsed) || !Array.isArray(parsed.data)) {
    throw errors.upstreamError('Upstream /models returned a malformed response.')
  }
  return parsed.data.flatMap((m) => {
    if (!isRecord(m) || typeof m.id !== 'string' || !m.id.trim() || !include(m)) return []
    return [{
      id: m.id,
      created: typeof m.created === 'number' ? m.created : undefined,
      ownedBy: typeof m.owned_by === 'string' ? m.owned_by : undefined,
    }]
  })
}
