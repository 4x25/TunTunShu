import { useEffect, useState } from "react";
import { useInfiniteScroll } from "ahooks";
import { api } from "../../lib/api";

export interface Row {
  id: string;
  name: string;
  enabled: boolean;
  status: string;
  origin?: string;
  remark?: string;
  site_id?: string;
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

export function usePage(
  path: string,
  query: string,
  selected: string | null,
  revision: number,
) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [error, setError] = useState("");
  const scope = JSON.stringify([path, query, revision]);
  const page = useInfiniteScroll(
    async (previous) => {
      const params = new URLSearchParams(query);
      let index = (previous?.pageIndex ?? 0) + 1;
      const list: Row[] = [];
      let result: Page;
      do {
        params.set("pageIndex", String(index++));
        result = await api<Page>(`/${path}?${params}`);
        list.push(...result.items);
      } while (
        !previous &&
        selected &&
        !list.some((item) => item.id === selected) &&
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
      // Selection can guide pagination on load, but only the query determines the list.
      reloadDeps: [scope],
      isNoMore: (data) =>
        !!data && (data.exhausted || data.pageIndex * 50 >= data.totalCount),
      onError: (cause) =>
        setError(cause instanceof Error ? cause.message : "加载失败"),
      onSuccess: () => setError(""),
    },
  );
  const { data, loading, loadingMore, noMore, loadMore } = page;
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
  return { ...page, setTarget, error };
}
