// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import { usePage, type UpstreamListCache } from "./usePage";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

it("keeps the loaded pages visible until a silent refresh completes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const request = vi.mocked(api);
  const cache: UpstreamListCache = new Map();
  let page!: ReturnType<typeof usePage>;
  function List({
    silentRevision = 0,
    query = "",
  }: { silentRevision?: number; query?: string }) {
    page = usePage("api-keys", query, null, 0, silentRevision, cache);
    return null;
  }
  function result(pageIndex: number, name: string) {
    return {
      pageIndex,
      totalCount: 100,
      items: Array.from({ length: 50 }, (_, index) => ({
        id: String((pageIndex - 1) * 50 + index + 1),
        name,
        enabled: true,
        status: "healthy",
      })),
    };
  }

  try {
    request
      .mockResolvedValueOnce(result(1, "old first page"))
      .mockResolvedValueOnce(result(2, "old second page"));
    await act(async () => root.render(createElement(List, { silentRevision: 0 })));
    await act(async () => page.loadMore());
    const original = page.data;
    expect(original?.list).toHaveLength(100);

    let resolveNextPage!: (value: ReturnType<typeof result>) => void;
    const nextPage = new Promise<ReturnType<typeof result>>((resolve) => {
      resolveNextPage = resolve;
    });
    request
      .mockResolvedValueOnce(result(1, "new first page"))
      .mockReturnValueOnce(nextPage);
    await act(async () => root.render(createElement(List, { silentRevision: 1 })));
    expect(request).toHaveBeenLastCalledWith("/api-keys?pageIndex=2", {
      signal: expect.any(AbortSignal),
    });
    expect(page.loading).toBe(false);
    expect(page.data).toBe(original);

    await act(async () => resolveNextPage(result(2, "new second page")));
    const refreshed = page.data;
    expect(refreshed?.list).toHaveLength(100);
    expect(refreshed?.list[0].name).toBe("new first page");
    expect(refreshed?.list[50].name).toBe("new second page");

    request.mockRejectedValueOnce(new Error("Network error"));
    await act(async () => root.render(createElement(List, { silentRevision: 2 })));
    expect(page.data).toBe(refreshed);
    expect(page.error).toBe("");

    let resolveFiltered!: (value: ReturnType<typeof result>) => void;
    request.mockReturnValueOnce(new Promise((resolve) => {
      resolveFiltered = resolve;
    }));
    await act(async () => root.render(createElement(List, { query: "siteId=10" })));
    expect(page.loading).toBe(true);
    expect(page.data).toBeUndefined();

    await act(async () => root.render(null));
    request.mockRejectedValueOnce(new Error("Network error"));
    await act(async () => root.render(createElement(List)));
    expect(page.loading).toBe(false);
    expect(page.data).toBe(refreshed);
    expect(page.error).toBe("");
    await act(async () => resolveFiltered(result(1, "other site")));
    expect(page.data).toBe(refreshed);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
