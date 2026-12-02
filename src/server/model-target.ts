import { database } from "./db/client.ts";
import type { EndpointType } from "../shared/model-diagnostics.ts";

export async function loadModelTarget(id: string) {
  const [target] = await database()<{
    upstreamName: string;
    endpointType: EndpointType;
    apiKey: string;
    origin: string;
    mappedModel: string | null;
  }[]>`
    select u.name as "upstreamName", u.endpoint_type as "endpointType",
           k.key as "apiKey", s.origin, m.name as "mappedModel"
    from tts.upstream_models u
    join tts.api_keys k on k.id = u.api_key_id
    join tts.accounts a on a.id = k.account_id
    join tts.sites s on s.id = a.site_id
    left join tts.models m on m.id = u.model_id
    where u.id = ${id}
  `;
  return target;
}

export type ModelTarget = NonNullable<Awaited<ReturnType<typeof loadModelTarget>>>;
