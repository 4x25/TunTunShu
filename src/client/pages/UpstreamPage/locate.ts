import { createContext, useContext } from "react";

export const resourcePaths = [
  "sites",
  "accounts",
  "api-keys",
  "upstream-models",
] as const;
export type ResourcePath = (typeof resourcePaths)[number];

export type LocateTarget = {
  path: ResourcePath;
  id: string;
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
};

export type ListState = {
  /** Any request is in flight, including a background refresh that keeps rows visible. */
  busy: boolean;
  noMore: boolean;
  error: string;
  loadMore: () => Promise<unknown>;
};
export type ListHandle = { current: ListState };

export type ResourceLocate = {
  locate: (target: LocateTarget) => Promise<void>;
  pending: string | null;
  register: (path: ResourcePath, handle: ListHandle | null) => void;
};

export const LocateContext = createContext<ResourceLocate>({
  locate: async () => {},
  pending: null,
  register: () => {},
});

export function useResourceLocate() {
  return useContext(LocateContext);
}

export function chainOf(target: LocateTarget) {
  const index = resourcePaths.indexOf(target.path);
  if (index < 0) return [];
  const ids = [target.siteId, target.accountId, target.apiKeyId];
  const chain: { path: ResourcePath; id: string }[] = [];
  for (let step = 0; step <= index; step += 1) {
    const id = step === index ? target.id : ids[step];
    if (id) chain.push({ path: resourcePaths[step], id });
  }
  return chain;
}
