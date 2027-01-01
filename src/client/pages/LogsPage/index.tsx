import { ArrowDownToLine, ArrowRotateRight, Copy, TrashBin } from "@gravity-ui/icons";
import { Button, Input, Label, TextField, Toast, toast } from "@heroui/react";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { logLevels, logSources, type ApplicationLog, type LogLevel } from "../../../shared/logs";
import { apiResponse } from "../../lib/api";
import { useLogFeed } from "./useLogFeed";

const levelColor = { error: "text-danger", warn: "text-warning", debug: "text-muted", info: "text-foreground" };
const sourceNames: Record<string, string> = {
  server: "服务", api: "管理 API", database: "数据库", task: "任务", gateway: "网关", browser: "浏览器",
};

function LogRow({ item }: { item: ApplicationLog }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(item));
      toast.success("已复制日志");
    } catch {
      toast.danger("无法写入剪贴板");
    }
  }

  return (
    <article className="grid grid-cols-[auto_auto_1fr_auto] items-start gap-x-3 gap-y-1 px-3 py-2 text-sm md:grid-cols-[165px_55px_90px_minmax(0,1fr)_auto]">
      <time className="text-muted tabular-nums" dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time>
      <span className={`font-medium uppercase ${levelColor[item.level]}`}>{item.level}</span>
      <span className="text-muted">{sourceNames[item.source] ?? "浏览器"}</span>
      <div className="col-span-full row-start-2 min-w-0 md:col-span-1 md:row-start-1 md:col-start-4">
        <details>
          <summary className="cursor-pointer break-all font-medium">{item.event}</summary>
          <pre className="mt-2 max-h-52 overflow-auto rounded-md bg-background p-2 text-xs break-all whitespace-pre-wrap">{JSON.stringify(item.context, null, 2)}</pre>
        </details>
        {item.message !== item.event && <p className="break-words text-muted">{item.message}</p>}
        <div className="flex flex-wrap gap-x-3 text-xs break-all text-muted">
          {item.browser_session_id && <span>会话 {item.browser_session_id}</span>}
          {item.task_id && <span>任务 {item.task_id}</span>}
          {item.request_id && <span>请求 {item.request_id}</span>}
        </div>
      </div>
      <Button isIconOnly aria-label="复制日志" variant="ghost" size="sm" onPress={copy}><Copy /></Button>
    </article>
  );
}

function LogResults({ query, follow, older }: { query: string; follow: boolean; older: (cursor: string) => void }) {
  const newest = !new URLSearchParams(query).has("cursor");
  const { items, nextCursor, error, loading } = useLogFeed(query, newest);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (follow && list.current) list.current.scrollTop = 0;
  }, [follow, items]);

  return <>
    <div className="overflow-hidden rounded-xl border border-separator bg-surface">
      <div className="flex items-center gap-2 border-b border-separator px-3 py-2 text-sm text-muted" role="status">
        {loading ? "正在读取日志…" : error ? <span className="text-danger">{error}</span> : <>
          <span className={`size-2 rounded-full ${newest ? "bg-success" : "bg-muted"}`} />
          {newest ? "实时更新" : "历史记录"} · 本页 {items.length} 条
        </>}
      </div>
      <div ref={list} className="max-h-[60dvh] divide-y divide-separator overflow-auto">
        {!loading && !error && !items.length && <p className="p-8 text-center text-muted">暂无符合条件的日志</p>}
        {items.map(item => <LogRow key={item.id} item={item} />)}
      </div>
    </div>
    {nextCursor && <Button variant="secondary" className="justify-self-center" onPress={() => older(nextCursor)}>更早日志</Button>}
  </>;
}

function LogPages({ filters }: { filters: string }) {
  const [pages, setPages] = useState<string[]>([]);
  const [follow, setFollow] = useState(true);
  const params = new URLSearchParams(filters);
  const cursor = pages.at(-1);
  if (cursor) params.set("cursor", cursor);
  return <>
    <div className="flex items-center gap-3 text-sm">
      {cursor ? <>
        <Button variant="secondary" size="sm" onPress={() => setPages([])}>回到最新</Button>
        {pages.length > 1 && <Button variant="ghost" size="sm" onPress={() => setPages(current => current.slice(0, -1))}>上一页</Button>}
        <span className="text-muted">第 {pages.length + 1} 页</span>
      </> : <label className="flex items-center gap-2">
        <input type="checkbox" checked={follow} onChange={event => setFollow(event.target.checked)} />自动跟随最新日志
      </label>}
    </div>
    <LogResults key={cursor ?? "latest"} query={params.toString()} follow={follow} older={value => setPages([...pages, value])} />
  </>;
}

const textFilters = { q: "关键词", browserSessionId: "浏览器会话 ID", requestId: "请求 ID", taskId: "任务 ID" };
const emptyFilters = { q: "", browserSessionId: "", requestId: "", taskId: "", from: "", to: "", source: "" };

function LogsView({ initialSession }: { initialSession: string }) {
  const [, setSearch] = useSearchParams();
  const [filters, setFilters] = useState({ ...emptyFilters, browserSessionId: initialSession });
  const [levels, setLevels] = useState<LogLevel[]>([]);
  const [busy, setBusy] = useState("");
  const [revision, setRevision] = useState(0);
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (!value.trim()) continue;
    if (key === "from" || key === "to") {
      const date = new Date(value);
      if (Number.isFinite(date.getTime())) query.set(key, date.toISOString());
    } else query.set(key, value.trim());
  }
  if (levels.length) query.set("level", levels.join(","));

  async function manage(action: "clear" | "export") {
    if (action === "clear" && !window.confirm("清空全部应用日志？此操作包含筛选范围外的日志，且无法撤销。")) return;
    setBusy(action);
    try {
      if (action === "clear") {
        await apiResponse("/logs", { method: "DELETE" });
        setRevision(value => value + 1);
        toast.success("已清空应用日志");
      } else {
        const response = await apiResponse(`/logs/export?${query}`);
        const anchor = document.createElement("a");
        anchor.href = URL.createObjectURL(await response.blob());
        anchor.download = `tuntunshu-logs-${new Date().toISOString().slice(0, 10)}.jsonl`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(anchor.href), 1_000);
      }
    } catch (reason) {
      toast.danger(reason instanceof Error ? reason.message : "日志操作失败");
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="grid grid-cols-1 gap-4">
      <Toast.Provider />
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">应用日志</h1>
          <p className="mt-1 text-sm text-muted">展开事件查看上下文。导出包含当前筛选下最新的 5,000 条日志。</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" isPending={busy === "export"} isDisabled={!!busy} onPress={() => manage("export")}><ArrowDownToLine />导出 JSONL</Button>
          <Button variant="danger-soft" isPending={busy === "clear"} isDisabled={!!busy} onPress={() => manage("clear")}><TrashBin />清空日志</Button>
        </div>
      </div>
      <div className="grid grid-cols-1 items-end gap-3 rounded-xl border border-separator bg-surface p-3 sm:grid-cols-2 xl:grid-cols-4">
        {(Object.keys(textFilters) as (keyof typeof textFilters)[]).map(key => (
          <TextField key={key} value={filters[key]} onChange={value => setFilters(current => ({ ...current, [key]: value }))}>
            <Label>{textFilters[key]}</Label>
            <Input placeholder={key === "q" ? "事件、消息或 ID" : "全部"} maxLength={key === "q" ? 200 : 100} />
          </TextField>
        ))}
        {(["from", "to"] as const).map(key => <label key={key} className="grid gap-1 text-sm">
          {key === "from" ? "开始时间" : "结束时间"}
          <input className="h-10 min-w-0 rounded-lg border border-separator bg-field px-3" type="datetime-local" value={filters[key]}
            onChange={event => setFilters({ ...filters, [key]: event.target.value })} />
        </label>)}
        <label className="grid gap-1 text-sm">
          来源
          <select className="h-10 rounded-lg border border-separator bg-field px-3" value={filters.source}
            onChange={event => setFilters({ ...filters, source: event.target.value })}>
            <option value="">全部来源</option>
            {logSources.map(item => <option key={item} value={item}>{sourceNames[item]}</option>)}
          </select>
        </label>
        <div className="flex flex-wrap items-center gap-1">
          <Button variant="ghost" isDisabled={!query.size && !initialSession} onPress={() => {
            setFilters(emptyFilters);
            setLevels([]);
            if (initialSession) setSearch({}, { replace: true });
          }}>重置筛选</Button>
          <Button variant="ghost" onPress={() => setRevision(value => value + 1)}><ArrowRotateRight />刷新</Button>
        </div>
        <div className="col-span-full flex flex-wrap items-center gap-1 text-sm">
          <span className="mr-2">级别</span>
          {logLevels.map(level => {
            const active = levels.includes(level);
            return <Button key={level} size="sm" aria-pressed={active} variant={active ? "secondary" : "ghost"}
              onPress={() => setLevels(current => active ? current.filter(item => item !== level) : [...current, level])}>{level}</Button>;
          })}
        </div>
      </div>
      <LogPages key={`${revision}:${query}`} filters={query.toString()} />
    </section>
  );
}

export default function LogsPage() {
  const [search] = useSearchParams();
  const initialSession = search.get("browserSessionId") ?? "";
  return <LogsView key={initialSession} initialSession={initialSession} />;
}
