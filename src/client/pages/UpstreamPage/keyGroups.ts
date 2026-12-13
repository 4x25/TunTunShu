import { selectableGroup } from "../../../shared/newapi";
import { api } from "../../lib/api";

const groupLifetime = 5 * 60_000;

export function createKeyGroupCache() {
  // Local account IDs are unique across sites, even when no site filter is set.
  const entries = new Map<string, { request: Promise<string[]>; expires: number }>();

  function load(accountId: string) {
    const cached = entries.get(accountId);
    if (cached && cached.expires > Date.now()) return cached.request;

    // The request belongs to the page, so closing one dialog won't cancel it for the next.
    const request = api<{ groups: string[] }>(`/accounts/${accountId}/groups`)
      .then(({ groups }) => groups.filter(selectableGroup))
      .catch((error) => {
        if (entries.get(accountId)?.request === request) entries.delete(accountId);
        throw error;
      });
    entries.set(accountId, { request, expires: Date.now() + groupLifetime });
    return request;
  }

  return { load, clear: () => entries.clear(), invalidate: (id: string) => entries.delete(id) };
}
