import { database } from "./db/client.ts";
import { activeRequestHeaders } from "./request-headers.ts";
import type { EndpointType } from "../shared/model-diagnostics.ts";
import type { RequestHeaders } from "../shared/request-headers.ts";

export async function loadModelTarget(id: string) {
  const db = database();
  const [target] = await db<{
    upstreamName: string;
    endpointType: EndpointType;
    apiKey: string;
    origin: string;
    mappedModel: string | null;
    requestHeaders: RequestHeaders;
  }[]>`
    select u.name as "upstreamName", u.endpoint_type as "endpointType",
           k.key as "apiKey", s.origin, m.name as "mappedModel", ${activeRequestHeaders(db)} as "requestHeaders"
    from public.upstream_models u
    join public.api_keys k on k.id = u.api_key_id
    join public.accounts a on a.id = k.account_id
    join public.sites s on s.id = a.site_id
    left join public.models m on m.id = u.model_id
    where u.id = ${id}
  `;
  return target;
}

export type ModelTarget = NonNullable<Awaited<ReturnType<typeof loadModelTarget>>>;
