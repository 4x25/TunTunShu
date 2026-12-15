import { selectableGroup } from "../../../shared/newapi";
import type { KeyGroup } from "../../../shared/upstream";
import { api } from "../../lib/api";

const groupLifetime = 5 * 60_000;

export function createKeyGroupCache() {
  // Local account IDs are unique across sites, even when no site filter is set.
  const entries = new Map<string, { request: Promise<KeyGroup[]>; expires: number }>();

  function load(accountId: string) {
    const cached = entries.get(accountId);
    if (cached && cached.expires > Date.now()) return cached.request;

    // The request belongs to the page, so closing one dialog won't cancel it for the next.
    const request = api<{ groups: KeyGroup[] }>(`/accounts/${accountId}/groups`)
      .then(({ groups }) => groups.filter(group => selectableGroup(group.id)))
      .catch((error) => {
        if (entries.get(accountId)?.request === request) entries.delete(accountId);
        throw error;
      });
    entries.set(accountId, { request, expires: Date.now() + groupLifetime });
    return request;
  }

  return { load, clear: () => entries.clear(), invalidate: (id: string) => entries.delete(id) };
}
