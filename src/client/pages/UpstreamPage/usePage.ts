import { useEffect, useRef, useState } from "react";
import { useInfiniteScroll } from "ahooks";
import { api } from "../../lib/api";
import type { RequestHeaders } from "../../../shared/request-headers";
import type { SiteType } from "../../../shared/upstream";

export interface Row {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
  origin?: string;
  remark?: string;
  request_headers?: RequestHeaders;
  request_headers_enabled?: boolean;
  custom_checkin_enabled?: boolean;
  has_custom_checkin_script?: boolean;
  site_id?: string;
  site_type?: SiteType;
  site_origin?: string;
  site_name?: string;
  account_id?: string;
  account_name?: string;
  api_key_id?: string;
  api_key_name?: string;
  user_id?: string;
  quota?: string;
  used_quota?: string;
  quota_per_unit?: number;
  auth_error?: string;
  checked_today?: boolean;
  checkin_status?: string;
  site_checkin_enabled?: boolean;
  checkin_message?: string;
  checkin_date?: string;
  checkin_quota?: string;
  masked_key?: string;
  upstream_status?: number;
  endpoint_type?: string;
  model_id?: string;
  mapped_name?: string;
  perf?: {
    state: string;
    slots: (number | null)[];
    summary?: { success_rate: number; avg_latency_ms: number; avg_tps: number };
  };
}

type Page = { items: Row[]; pageIndex: number; totalCount: number };
type ListSnapshot = {
  list: Row[];
  pageIndex: number;
  totalCount: number;
  exhausted: boolean;
  scope: string;
};
export type UpstreamListCache = Map<string, ListSnapshot>;
const maxCachedLists = 64;

export function usePage(
  path: string,
  query: string,
  selected: string | null,
  revision: number,
  silentRevision: number,
  cache: UpstreamListCache,
) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const request = useRef<{ signal: AbortSignal; background: boolean }>(null);
  const currentSnapshot = useRef<ListSnapshot>(undefined);
  const scope = JSON.stringify([path, query]);
  const page = useInfiniteScroll<ListSnapshot>(
    async (previous) => {
      const active = request.current;
      if (!active || (previous && previous.scope !== scope))
        throw new DOMException("List changed", "AbortError");
      const cached = previous ? undefined : currentSnapshot.current;
      active.background = !!cached;
      const params = new URLSearchParams(query);
      if (path === "sites") params.set("includeRequestHeaders", "true");
      let index = (previous?.pageIndex ?? 0) + 1;
      const list: Row[] = [];
      let result: Page;
      do {
        active.signal.throwIfAborted();
        params.set("pageIndex", String(index++));
        result = await api<Page>(`/${path}?${params}`, { signal: active.signal });
        list.push(...result.items);
      } while (
        !previous &&
        (result.pageIndex < (cached?.pageIndex ?? 1) ||
          (selected && !list.some((item) => item.id === selected))) &&
        list.length < result.totalCount &&
        result.items.length
      );
      return {
        list,
        pageIndex: result.pageIndex,
        totalCount: result.totalCount,
        exhausted: !result.items.length,
        scope,
      };
    },
    {
      target,
      manual: true,
      isNoMore: (data) =>
        !!data && (data.exhausted || data.pageIndex * 50 >= data.totalCount),
      onBefore: () => setFailure(undefined),
      onError: (cause) => {
        if (cause.name !== "AbortError" && !request.current?.background)
          setFailure({
            scope,
            message: cause instanceof Error ? cause.message : "加载失败",
          });
      },
    },
  );
  const { data, loading, loadingMore, noMore, loadMore, loadMoreAsync, mutate, reload } = page;
  const snapshot = data?.scope === scope ? data : cache.get(scope);
  const error = failure?.scope === scope ? failure.message : "";
  useEffect(() => {
    currentSnapshot.current = snapshot;
  }, [snapshot]);
  useEffect(() => {
    if (!data) return;
    cache.delete(data.scope);
    cache.set(data.scope, data);
    if (cache.size > maxCachedLists) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }, [cache, data]);
  useEffect(() => {
    const controller = new AbortController();
    request.current = { signal: controller.signal, background: false };
    mutate(currentSnapshot.current);
    reload();
    return () => controller.abort();
  }, [cache, scope, revision, silentRevision, mutate, reload]);
  useEffect(() => {
    // History can restore a selection beyond the pages currently in memory.
    if (
      selected &&
      data?.scope === scope &&
      !loading &&
      !loadingMore &&
      !noMore &&
      !error &&
      !data.list.some((row) => row.id === selected)
    ) {
      loadMore();
    }
  }, [selected, scope, data, loading, loadingMore, noMore, error, loadMore]);
  return {
    ...page,
    data: snapshot,
    loading: !snapshot && !error,
    loadingMore: data?.scope === scope && loadingMore,
    loadMore: () => {
      if (data?.scope === scope && !loading && !loadingMore) loadMore();
    },
    // The locator drives pagination itself, so it needs the real request state and a promise.
    state: {
      busy: loading || loadingMore,
      noMore,
      error,
      loadMore: async () => {
        if (loading || loadingMore || noMore) return;
        await loadMoreAsync();
      },
    },
    setTarget,
    error,
  };
}
