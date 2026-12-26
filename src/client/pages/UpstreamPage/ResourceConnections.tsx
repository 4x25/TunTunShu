import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "@heroui/react";
import { NewAPI, Sub2API } from "@lobehub/icons";
import type { SiteType } from "../../../shared/upstream";
import {
  ancestorsOf,
  LocateContext,
  type ListHandle,
  type ResourceLocate,
  type ResourcePath,
} from "./locate";

const resources = [
  { path: "sites", title: "站点", id: "siteId", name: "siteName" },
  { path: "accounts", title: "账号", id: "accountId", name: "accountName" },
  { path: "api-keys", title: "API Key", id: "apiKeyId", name: "apiKeyName" },
  { path: "upstream-models", title: "上游模型", id: "upstreamModelId", name: "upstreamModelName" },
];
type Anchor = { left: number; right: number; y: number; atEdge?: boolean };
type Marker = { id: string; text: string; siteType?: SiteType; left: number; top: number; width: number };
const siteIcons = { new_api: NewAPI.Color, sub2api: Sub2API.Color };

export function ResourceConnections({ children }: { children: ReactNode }) {
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [markers, setMarkers] = useState<Marker[]>([]);
  const locateRef = useRef<ResourceLocate["locate"] | null>(null);
  const handles = useRef(new Map<ResourcePath, ListHandle>());
  const [pending, setPending] = useState<string | null>(null);
  const busy = useRef(false);
  const register = useCallback<ResourceLocate["register"]>((path, handle) => {
    if (handle) handles.current.set(path, handle);
    else handles.current.delete(path);
  }, []);
  const locate = useCallback<ResourceLocate["locate"]>(async (target) => {
    if (busy.current) return;
    busy.current = true;
    setPending(`${target.path}/${target.id}`);
    try {
      await locateRef.current?.(target);
    } finally {
      busy.current = false;
      setPending(null);
    }
  }, []);
  const value = useMemo(
    () => ({ locate, pending, register }),
    [locate, pending, register],
  );

  useEffect(() => {
    const root = container.current!;
    const layer = canvas.current!;
    const drawingContext = layer.getContext("2d");
    if (!drawingContext) return;
    const context = drawingContext;

    let pointer: { x: number; y: number } | null = null;
    let highlighted = new Set<HTMLElement>();
    let markerSnapshot = "";
    let frame = 0;
    let locating = 0;
    let locateActive = false;
    const resize = new ResizeObserver(schedule);
    const mutation = new MutationObserver(schedule);

    function schedule() {
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function rowIn(path: ResourcePath, id: string) {
      return root.querySelector<HTMLElement>(
        `[data-resource-column="${path}"] [data-resource-row="${path}"][data-resource-id="${id}"]`,
      );
    }

    function nextFrame() {
      return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }

    // Rows outside the loaded pages only arrive through the column's own pagination.
    async function loadUntilVisible(targets: { path: ResourcePath; id: string }[], signal: number) {
      const deadline = Date.now() + 8000;
      while (locating === signal && Date.now() < deadline) {
        const missing = targets.filter(({ path, id }) => !rowIn(path, id));
        if (!missing.length) return { missing };
        const states = [...new Set(missing.map(({ path }) => path))]
          .map((path) => [path, handles.current.get(path)] as const)
          .filter((entry): entry is [ResourcePath, ListHandle] => !!entry[1]);
        if (!states.length) return { missing };
        const failed = states.find(([, handle]) => handle.current.error);
        if (failed) return { missing, error: failed[1].current.error };
        // A request already in flight will render more rows on its own.
        if (states.some(([, handle]) => handle.current.busy)) {
          await nextFrame();
          continue;
        }
        const pageable = states.filter(([, handle]) => !handle.current.noMore);
        if (!pageable.length) return { missing };
        const results = await Promise.allSettled(
          pageable.map(([, handle]) => handle.current.loadMore()),
        );
        const rejection = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (rejection)
          return {
            missing,
            error:
              rejection.reason instanceof Error
                ? rejection.reason.message
                : "加载失败",
          };
        await nextFrame();
      }
      return { missing: targets.filter(({ path, id }) => !rowIn(path, id)) };
    }

    async function centerRows(rows: HTMLElement[], behavior: ScrollBehavior) {
      await nextFrame();
      for (const row of rows) {
        const list = row.closest<HTMLElement>("[data-resource-list]");
        if (!list) continue;
        const rowRect = row.getBoundingClientRect();
        const listRect = list.getBoundingClientRect();
        const top =
          list.scrollTop +
          (rowRect.top - listRect.top) -
          (list.clientHeight - rowRect.height) / 2;
        const max = Math.max(0, list.scrollHeight - list.clientHeight);
        list.scrollTo({ top: Math.max(0, Math.min(top, max)), behavior });
      }
    }

    locateRef.current = async (target) => {
      const signal = ++locating;
      const chain = ancestorsOf(target);
      if (!chain.length) return;
      locateActive = true;
      try {
        // A stale pointer would highlight whatever row lands under the cursor after scrolling.
        pointer = null;
        schedule();
        const { missing, error } = await loadUntilVisible(chain, signal);
        if (locating !== signal) return;
        const rows = chain
          .map(({ path, id }) => rowIn(path, id))
          .filter((row): row is HTMLElement => !!row);
        const reduce =
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        await centerRows(rows, reduce ? "auto" : "smooth");
        if (locating !== signal) return;
        if (error) toast.danger(`关联项加载失败：${error}`);
        else if (missing.length) toast.info("未找到关联的站点、账号、API Key");
      } finally {
        pointer = null;
        locateActive = false;
        schedule();
      }
    };

    function paint() {
      frame = 0;
      const bounds = root.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const width = Math.round(bounds.width * ratio);
      const height = Math.round(bounds.height * ratio);
      if (layer.width !== width) layer.width = width;
      if (layer.height !== height) layer.height = height;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, bounds.width, bounds.height);

      // Hit-test again after scrolling or loading so the chain follows the row under the pointer.
      const source = pointer
        ? document.elementFromPoint(pointer.x, pointer.y)?.closest<HTMLElement>("[data-resource-row]")
        : null;
      const sourceIndex = root.contains(source ?? null)
        ? resources.findIndex((resource) => resource.path === source?.dataset.resourceRow)
        : -1;
      const related = new Set<HTMLElement>();
      const nextMarkers: Marker[] = [];
      const anchors: (Anchor | null)[] = [];
      let hiddenColumns = 0;

      if (source && sourceIndex > 0) {
        const sourceRect = source.getBoundingClientRect();
        const sourceY = (sourceRect.top + sourceRect.bottom) / 2;
        for (const [index, resource] of resources.slice(0, sourceIndex + 1).entries()) {
          const isSource = index === sourceIndex;
          const id = isSource ? source.dataset.resourceId : source.dataset[resource.id];
          const column = root.querySelector<HTMLElement>(`[data-resource-column="${resource.path}"]`);
          const list = column?.querySelector<HTMLElement>("[data-resource-list]");
          if (!id || !list) {
            anchors.push(null);
            continue;
          }
          const row = [...list.querySelectorAll<HTMLElement>("[data-resource-id]")]
            .find((item) => item.dataset.resourceId === id);
          if (row) related.add(row);

          const viewport = list.getBoundingClientRect();
          const top = Math.max(viewport.top, bounds.top, 0);
          const bottom = Math.min(viewport.bottom, bounds.bottom, window.innerHeight);
          if (bottom <= top) {
            anchors.push(null);
            continue;
          }
          const rect = row?.getBoundingClientRect();
          const left = Math.max(viewport.left, bounds.left, 0);
          const right = Math.min(viewport.right, bounds.right, window.innerWidth);
          const hiddenColumn = right <= left;
          const visible = !hiddenColumn && rect && rect.bottom > top && rect.top < bottom;
          const above = rect && rect.bottom <= top;
          const inset = Math.min(18, (bottom - top) / 2);
          let y = above ? top + inset : bottom - inset;
          if (hiddenColumn) {
            // Keep hidden ancestors together, away from the hovered row and vertical edge labels.
            const padding = Math.min(50, (bottom - top) / 4);
            const start = sourceY > (top + bottom) / 2
              ? top + padding
              : Math.max(top + padding, bottom - padding - (sourceIndex - 1) * 32);
            y = Math.min(start + hiddenColumns * 32, bottom - inset);
            hiddenColumns += 1;
          } else if (visible) {
            y = (Math.max(rect.top, top) + Math.min(rect.bottom, bottom)) / 2;
          }
          anchors.push({
            left: hiddenColumn ? 12 : left - bounds.left + 6,
            right: hiddenColumn ? 12 : right - bounds.left - 6,
            y: y - bounds.top,
            atEdge: hiddenColumn,
          });

          if (!visible) {
            const name = row?.dataset.resourceName ?? source.dataset[resource.name] ?? `${resource.title} #${id}`;
            const position = rect ? above ? "上方" : "下方" : "尚未加载";
            nextMarkers.push({
              id: `${resource.path}/${id}`,
              text: hiddenColumn ? `${resource.title}：${name} · 左侧` : `${name} · ${position}`,
              siteType: resource.path === "sites" && (source.dataset.siteType === "new_api" || source.dataset.siteType === "sub2api")
                ? source.dataset.siteType
                : undefined,
              left: hiddenColumn ? 24 : left - bounds.left + 8,
              top: y - bounds.top - 13,
              width: hiddenColumn ? Math.max(0, Math.min(240, bounds.width - 32)) : Math.max(0, right - left - 16),
            });
          }
        }

        const styles = getComputedStyle(root);
        const accent = styles.getPropertyValue("--accent").trim();
        const surface = styles.getPropertyValue("--surface").trim();
        context.lineCap = "round";
        for (let index = 1; index < anchors.length; index++) {
          const parent = anchors[index - 1];
          const child = anchors[index];
          if (!parent || !child) continue;
          const bend = Math.max(32, (child.left - parent.right) / 2);
          const alongEdge = parent.atEdge && child.left <= parent.right + 12;
          context.beginPath();
          context.moveTo(parent.right, parent.y);
          context.bezierCurveTo(
            alongEdge ? 2 : parent.right + bend, parent.y,
            alongEdge ? 2 : child.left - bend, child.y,
            child.left, child.y,
          );
          context.strokeStyle = surface;
          context.lineWidth = 6;
          context.stroke();
          context.strokeStyle = accent;
          context.lineWidth = 2.5;
          context.stroke();
          for (const [x, y] of [[parent.right, parent.y], [child.left, child.y]]) {
            context.beginPath();
            context.arc(x, y, 3.5, 0, Math.PI * 2);
            context.fillStyle = surface;
            context.fill();
            context.lineWidth = 2;
            context.stroke();
          }
        }
      }

      for (const row of highlighted) {
        if (!related.has(row)) {
          row.removeAttribute("data-connected");
          resize.unobserve(row);
        }
      }
      for (const row of related) {
        if (!highlighted.has(row)) {
          row.setAttribute("data-connected", "");
          resize.observe(row);
        }
      }
      highlighted = related;
      const snapshot = JSON.stringify(nextMarkers);
      if (snapshot !== markerSnapshot) {
        markerSnapshot = snapshot;
        setMarkers(nextMarkers);
      }
    }

    function trackPointer(event: PointerEvent) {
      if (event.pointerType === "touch") {
        clearPointer();
        return;
      }
      // Scrolling under a resting cursor would otherwise re-target the chain mid-locate.
      if (locateActive) return;
      pointer = { x: event.clientX, y: event.clientY };
      schedule();
    }

    function clearPointer() {
      pointer = null;
      schedule();
    }

    resize.observe(root);
    root.querySelectorAll("[data-resource-list]").forEach((list) => resize.observe(list));
    mutation.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-resource-id", "data-resource-name", "data-site-id", "data-site-name", "data-site-type",
        "data-account-id", "data-account-name", "data-api-key-id", "data-api-key-name",
      ],
    });
    root.addEventListener("pointerover", trackPointer);
    root.addEventListener("pointermove", trackPointer);
    root.addEventListener("pointerleave", clearPointer);
    root.addEventListener("pointercancel", clearPointer);
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    window.addEventListener("blur", clearPointer);
    return () => {
      locating += 1;
      locateRef.current = null;
      cancelAnimationFrame(frame);
      resize.disconnect();
      mutation.disconnect();
      root.removeEventListener("pointerover", trackPointer);
      root.removeEventListener("pointermove", trackPointer);
      root.removeEventListener("pointerleave", clearPointer);
      root.removeEventListener("pointercancel", clearPointer);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("blur", clearPointer);
      for (const row of highlighted) row.removeAttribute("data-connected");
    };
  }, []);

  return (
    <LocateContext.Provider value={value}>
      <div ref={container} className="relative isolate overflow-hidden">
        {children}
        <canvas ref={canvas} aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 h-full w-full" />
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-20 overflow-hidden">
          {markers.map((marker) => {
            const SiteIcon = marker.siteType ? siteIcons[marker.siteType] : undefined;
            return (
              <span
                key={marker.id}
                data-connection-label={marker.id}
                className="absolute inline-flex max-w-full items-center gap-1 truncate rounded-md border border-accent/50 bg-surface px-2 py-1 text-xs text-accent shadow-sm"
                style={{ left: marker.left, top: marker.top, maxWidth: marker.width }}
              >
                {SiteIcon && <SiteIcon size={14} aria-hidden="true" data-site-type={marker.siteType} className="shrink-0" />}
                <span className="truncate">{marker.text}</span>
              </span>
            );
          })}
        </div>
      </div>
    </LocateContext.Provider>
  );
}
