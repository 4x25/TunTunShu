import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { errors, GatewayError, gatewayErrorBody } from './errors.ts'
import { errorResponse, gatewayErrorResponse, internalErrorResponse } from './http.ts'
import { endpointMethods, isPassthroughRequest, matchApiRoute, resolveBaseUrl, type GatewayRouteMatch } from './router.ts'
import { envPrefix, getProvider } from './providers/registry.ts'
import { buildUpstreamHeaders, DEFAULT_TIMEOUT_MS, providerEnv } from './upstream.ts'
import { handleModels } from './handlers/models.ts'
import { handleJsonEndpoint } from './handlers/json.ts'
import { handleChat } from './handlers/chat.ts'
import { handleImages } from './handlers/images.ts'
import { handleVideoContent, handleVideoCreate, handleVideoTask } from './handlers/video.ts'
import { handlePassthrough } from './handlers/passthrough.ts'
import type { ApiRequestContext } from './handlers/types.ts'
import { log } from '../logging.ts'

export interface GatewayOptions {
  /** 依赖注入的 fetch（测试用），默认 globalThis.fetch */
  fetch?: typeof fetch
  /** 依赖注入的环境变量（测试用），默认读取 c.env + process.env */
  env?: Record<string, string | undefined>
}

export function createGatewayApp(options: GatewayOptions = {}): Hono {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis)

  const app = new Hono()

  // 独立部署时也开放任意 origin 的 CORS（HonoX 集成时由外层中间件统一处理预检）。
  // 透传路径的 OPTIONS 要原样转发，不能被预检短路；其他方法仍走正常 CORS。
  const corsMiddleware = cors()
  app.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS' && isPassthroughRequest(c.req.url)) return next()
    return corsMiddleware(c, next)
  })

  app.all('*', async (c) => {
    const requestId = `gw-${crypto.randomUUID()}`
    const started = performance.now()
    const route = matchApiRoute(c.req.url, c.req.method)
    let response: Response
    try {
      response = await dispatch(c, route, fetchImpl, options.env)
    } catch (e) {
      response = renderError(e)
    }
    log({
      level: response.status >= 500 ? 'error' : response.status >= 400 ? 'warn' : 'info',
      source: 'gateway',
      event: 'request.completed',
      requestId,
      context: {
        method: c.req.method,
        provider: route && getProvider(route.providerId)?.id,
        endpoint: route?.kind,
        status: response.status,
        durationMs: Math.round(performance.now() - started),
      },
    })
    return withRequestId(response, requestId)
  })

  return app
}

async function dispatch(
  c: Context,
  match: GatewayRouteMatch | null,
  fetchImpl: typeof fetch,
  envOverride?: Record<string, string | undefined>,
): Promise<Response> {
  if (!match) throw errors.unknownEndpoint(c.req.path)

  const provider = getProvider(match.providerId)
  if (!provider) throw errors.unknownProvider(match.providerId)

  const env = envOverride ? { ...envOverride } : providerEnv(c.env)
  const timeoutMs = parseTimeout(env.UPSTREAM_TIMEOUT_MS)

  // 调试供应商：任意端点 / 方法原样转发，不做任何网关处理
  if (match.kind === 'passthrough') {
    if (!provider.passthrough) throw errors.unknownEndpoint(c.req.path)
    return handlePassthrough({ c, provider, match, env, fetch: fetchImpl, timeoutMs })
  }

  // 方法校验（OPTIONS 预检已由 cors 中间件处理）
  const allowed = endpointMethods(match.kind)
  if (!allowed.includes(c.req.method)) {
    return errorResponse(
      gatewayErrorBody(errors.methodNotAllowed([...allowed, 'OPTIONS'])),
      405,
      { allow: [...allowed, 'OPTIONS'].join(', ') },
    )
  }

  // baseUrl 解析：/<provider>/v1 -> env/默认；/<provider>/<任意URL> -> 原样使用
  const envBaseUrl = env[`${envPrefix(provider.id)}_BASE_URL`]
  const resolved = resolveBaseUrl(match.prefix, {
    defaultBaseUrl: provider.defaultBaseUrl,
    versionPath: provider.versionPath,
    envBaseUrl,
  })
  if (!resolved) throw errors.invalidBaseUrl(match.prefix)

  // 认证：客户端 Authorization > 客户端 x-api-key > ${PROVIDER}_API_KEY_FOR_DEV
  const { headers, credential } = buildUpstreamHeaders(
    provider,
    c.req.header('authorization') ?? null,
    c.req.header('x-api-key') ?? null,
    env,
    'json',
  )

  const req: ApiRequestContext = {
    c,
    provider,
    match,
    upstream: {
      baseUrl: resolved.baseUrl,
      credential,
      env,
      fetch: fetchImpl,
      signal: c.req.raw.signal,
    },
    headers,
    timeoutMs,
    baseUrlSource: resolved.source,
  }

  switch (match.kind) {
    case 'models':
      return handleModels(req)
    case 'decisions':
    case 'embeddings':
      return handleJsonEndpoint(req, match.kind)
    case 'chat.completions':
      return handleChat(req)
    case 'images.generations':
      return handleImages(req, 'generations')
    case 'images.edits':
      return handleImages(req, 'edits')
    case 'videos.create':
      return handleVideoCreate(req)
    case 'videos.retrieve':
      return handleVideoTask(req)
    case 'videos.content':
      return handleVideoContent(req)
  }
}

/** 网关中间件：路径命中已知端点时交给网关子应用，否则放行给 HonoX 页面路由 */
export function gateway(options: GatewayOptions = {}): MiddlewareHandler {
  const api = createGatewayApp(options)
  return async (c, next) => {
    if (!matchApiRoute(c.req.url, c.req.method)) return next()
    return api.fetch(c.req.raw, c.env)
  }
}

function parseTimeout(raw: string | undefined): number {
  const value = Number(raw)
  if (Number.isFinite(value) && value >= 1000) return value
  return DEFAULT_TIMEOUT_MS
}

function withRequestId(response: Response, requestId: string): Response {
  const headers = new Headers(response.headers)
  headers.set('x-tts-request-id', requestId)
  // 上游已提供时保留，方便透传调试与上游日志对账。
  if (!headers.has('x-request-id')) headers.set('x-request-id', requestId)
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function renderError(e: unknown): Response {
  if (e instanceof GatewayError) return gatewayErrorResponse(e)
  return internalErrorResponse()
}
