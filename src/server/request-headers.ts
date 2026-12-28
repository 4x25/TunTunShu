import type { Sql, TransactionSql } from "postgres";
import type { RequestHeaders } from "../shared/request-headers.ts";

export const FIXED_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export type SiteRequest = { origin: string; request_headers?: RequestHeaders };

// Only the edit form needs the stored values when overrides are switched off.
export function activeRequestHeaders(sql: Sql | TransactionSql) {
  return sql`case when s.request_headers_enabled then s.request_headers else '{}'::jsonb end`;
}

// Apply at the last step, after the client has generated its own protocol and auth headers.
export function applyRequestHeaders(headers: Headers, overrides?: RequestHeaders) {
  headers.set("User-Agent", FIXED_USER_AGENT);
  for (const [name, value] of Object.entries(overrides ?? {})) headers.set(name, value);
  return headers;
}

// An upstream may echo the trimmed header, its URL-encoded form, or just the credential.
export function redactUpstream(value: string, overrides?: RequestHeaders, credential?: string, kind: "error" | "reply" = "error") {
  const secrets = new Set<string>();
  function add(raw: string) {
    const secret = raw.trim();
    if (!secret) return;
    secrets.add(secret);
    const encoded = encodeURIComponent(secret);
    secrets.add(encoded);
    secrets.add(encoded.replaceAll("%20", "+"));
    secrets.add(JSON.stringify(secret).slice(1, -1));
  }
  if (credential) add(credential);
  for (const [name, content] of Object.entries(overrides ?? {})) {
    // Short preferences such as DNT: 1 and Accept-Language: en also occur in ordinary model output.
    if (kind === "reply" && content.trim().length < 4 && !/auth|cookie|key|token|secret|pass|session/i.test(name)) continue;
    add(content);
    if (/^(?:proxy-)?authorization$/i.test(name)) add(content.trim().replace(/^\S+\s+/, ""));
    if (/^cookie$/i.test(name)) {
      for (const pair of content.split(";")) add(pair.slice(pair.indexOf("=") + 1));
    }
  }
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    value = value.replaceAll(secret, "[已隐藏]");
  return value;
}
