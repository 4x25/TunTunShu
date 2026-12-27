export const siteTypes = ["new_api", "sub2api"] as const;
export type SiteType = (typeof siteTypes)[number];
export const siteLabels = { new_api: "New API", sub2api: "Sub2API" };
export type KeyGroup = { id: string; name: string };
export type SiteInfo = { siteType: SiteType; name: string | null };

export const subSettingsPath = "/api/v1/settings/public";

// Use the same destination for the editor's confirmation and the server's requests.
export function parseSiteOrigin(input: string) {
  try {
    const url = new URL(input.trim());
    if ((url.protocol === "https:" || url.protocol === "http:") && url.href === `${url.origin}/`)
      return url.origin;
  } catch {
    return undefined;
  }
}

export function enrollmentSite(search: URLSearchParams) {
  const site = search.get("site");
  return search.get("enroll") === "sub2api" && site && /^[1-9]\d{0,18}$/.test(site) ? site : null;
}

export function enrollmentQuery(site: string) {
  return `?${new URLSearchParams({ site, enroll: "sub2api" })}`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function subSettings(value: unknown) {
  const data = record(value);
  // These branding/base URL fields are shared by Sub2API releases and its forks;
  // version is intentionally not part of protocol detection.
  if (
    typeof data?.site_name !== "string" ||
    typeof data.site_subtitle !== "string" ||
    typeof data.api_base_url !== "string"
  )
    return null;
  const systemName = data.site_name.trim();
  return systemName ? { system_name: systemName } : null;
}

// The form and the userscript both infer the protocol and display name from one probe.
export async function identifySite(read: (path: string) => Promise<unknown>): Promise<SiteInfo | null> {
  const status = record(await read("/api/status").catch(() => null));
  const data = record(status?.data);
  if (
    status?.success === true && data &&
    ["system_name", "version", "start_time", "quota_per_unit"].filter(key => key in data).length >= 2
  ) {
    const name = typeof data.system_name === "string" ? data.system_name.trim() : "";
    return { siteType: "new_api", name: name || null };
  }
  const settings = record(await read(subSettingsPath).catch(() => null));
  const sub = settings?.code === 0 && subSettings(settings.data);
  return sub ? { siteType: "sub2api", name: sub.system_name || null } : null;
}
