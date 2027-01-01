import { ArrowLeft, ArrowRight, ArrowRotateRight, Display, FileText, Globe, Play, Stop } from "@gravity-ui/icons";
import { Button, Input, TextField } from "@heroui/react";
import { Link } from "react-router";
import { useBrowser } from "./useBrowser";
import Viewport from "./Viewport";

export default function BrowserPage() {
  const { session, busy, error, address, setDraft, send, viewKey, onFrameLost } = useBrowser();
  const blank = session?.currentUrl === "about:blank";
  const check = session?.networkCheck;
  const disabled = !!busy || !session;

  return (
    <section className="flex h-full min-h-0 w-full flex-col gap-2">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-semibold">浏览器验证</h1>
          <p className="text-sm text-muted">在部署云机上使用 CloakBrowser 手动登录和完成人机验证。停止浏览器会结束临时会话。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {session ? <>
            <Link className="button button--secondary" to={`/logs?browserSessionId=${encodeURIComponent(session.sessionId)}`}><FileText />会话日志</Link>
            <Button variant="danger-soft" isPending={busy === "stop"} onPress={() => send("stop")}><Stop />停止浏览器</Button>
          </> : <Button isPending={busy === "start"} onPress={() => send("start")}><Play />启动浏览器</Button>}
        </div>
      </div>
      {error && <p role="alert" className="shrink-0 rounded-lg bg-danger/10 p-3 text-sm text-danger">{error}</p>}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-separator bg-surface">
        <form className="flex shrink-0 flex-wrap items-center gap-1 border-b border-separator p-2" onSubmit={event => {
          event.preventDefault();
          if (!disabled && address.trim()) send("navigate");
        }}>
          <Button type="button" variant="ghost" isIconOnly aria-label="后退" isDisabled={disabled || !session?.canGoBack} onPress={() => send("action", { action: "back" })}><ArrowLeft /></Button>
          <Button type="button" variant="ghost" isIconOnly aria-label="前进" isDisabled={disabled || !session?.canGoForward} onPress={() => send("action", { action: "forward" })}><ArrowRight /></Button>
          <Button type="button" variant="ghost" isIconOnly aria-label="刷新" isDisabled={disabled || blank} onPress={() => send("action", { action: "reload" })}><ArrowRotateRight /></Button>
          <TextField aria-label="地址" className="mx-1 min-w-40 flex-1 max-sm:order-first max-sm:basis-full" value={address} onChange={setDraft}>
            <Input placeholder="输入 https:// 地址，按回车访问" inputMode="url" autoComplete="off" spellCheck={false} onKeyDown={event => {
              if (event.key === "Escape") setDraft(null);
            }} />
          </TextField>
          <Button type="submit" variant="secondary" className="ml-auto" isDisabled={disabled || !address.trim()} isPending={busy === "navigate"}>前往</Button>
        </form>
        <div className="grid min-h-0 flex-1 place-items-center overflow-auto bg-background/60">
          {busy ? <p role="status" className="text-sm text-muted">{
            busy === "start" ? "正在启动浏览器…" : busy === "stop" ? "正在停止浏览器…" : busy === "network-check" ? "正在检测出口…" : "正在载入网页…"
          }</p> : session && !blank ? <Viewport key={viewKey} session={session} onFrameLost={onFrameLost}
            onAction={action => send("action", action)} /> : <div className="grid max-w-md justify-items-center gap-3 px-6 py-12 text-center">
            <Display className="text-muted" width={40} height={40} />
            <p className="font-medium">{session ? "在地址栏中打开网页" : "浏览器尚未启动"}</p>
            <p className="text-sm text-muted">{session ? "也可以先检测出口。浏览器和服务端将分别访问 Cloudflare Trace，对比出口 IP 和 User-Agent。" : "启动后可访问公网 HTTP(S) 网页。当前管理台的所有管理员共享一个临时页面。"}</p>
            {session && <Button variant="outline" isDisabled={disabled} isPending={busy === "network-check"} onPress={() => send("network-check")}><Globe />检测出口 IP 和 UA</Button>}
          </div>}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-separator px-3 py-2 text-sm text-muted">
          <span className="flex items-center gap-2"><span className={`size-2 rounded-full ${session ? "bg-success" : "bg-muted"}`} />{busy === "stop" ? "正在停止" : busy === "start" ? "正在启动" : session ? "运行中" : "未启动"}</span>
          {session?.title && <span className="min-w-0 flex-1 truncate text-foreground">{session.title}</span>}
          {session?.pid && <span>PID {session.pid}</span>}
          {session && <span className="break-all font-mono text-xs">{session.sessionId}</span>}
        </div>
      </div>
      {check && <p className={`shrink-0 text-sm ${check.sameIp && check.sameUserAgent ? "text-success" : "text-warning"}`}>
        {new Date(check.checkedAt).toLocaleTimeString()} 检测结果：出口 IP {check.sameIp ? "一致" : "不同"}，User-Agent {check.sameUserAgent ? "一致" : "不同"}。
      </p>}
      {session && !blank && <p className="shrink-0 text-sm text-muted">点击画面中的目标输入框后可输入或粘贴。按 Tab 或 Esc 退出输入，切换输入框请直接点击。登录后刷新网页，可检查当前会话是否仍然有效。</p>}
    </section>
  );
}
