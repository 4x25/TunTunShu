import { createContext, useContext } from "react";

export type LocateTarget = {
  path: string;
  id: string;
  siteId?: string;
  accountId?: string;
  apiKeyId?: string;
};

export type ResourceLocate = {
  locate: (target: LocateTarget) => Promise<void>;
  pending: string | null;
};

export const LocateContext = createContext<ResourceLocate>({
  locate: async () => {},
  pending: null,
});

export function useResourceLocate() {
  return useContext(LocateContext);
}
