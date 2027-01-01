import { useEffect, useEffectEvent, useRef, useState } from "react";
import { browserHeaders, VIEWPORT, type BrowserAction, type BrowserStatus } from "../../../shared/browser";
import { apiResponse } from "../../lib/api";

function point(element: HTMLElement, event: { clientX: number; clientY: number }) {
  const bounds = element.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(VIEWPORT.width - 1, Math.floor((event.clientX - bounds.left) * VIEWPORT.width / bounds.width))),
    y: Math.max(0, Math.min(VIEWPORT.height - 1, Math.floor((event.clientY - bounds.top) * VIEWPORT.height / bounds.height))),
  };
}

type Props = {
  session: Pick<BrowserStatus, "sessionId" | "pageVersion">;
  onAction: (action: BrowserAction) => void;
  onFrameLost: () => void;
};

export default function Viewport({ session: { sessionId, pageVersion }, onAction, onFrameLost }: Props) {
  const [frame, setFrame] = useState("");
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  const [tabHint, setTabHint] = useState(false);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const scroll = useEffectEvent(onAction);
  function loseFrame(message: string) {
    setFrame("");
    setReady(false);
    setTabHint(false);
    setError(message);
    onFrameLost();
  }
  const captureFailed = useEffectEvent(loseFrame);

  function commit(element: HTMLTextAreaElement) {
    const text = element.value;
    element.value = "";
    if (text && document.activeElement === element) onAction({ action: "text", text });
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let url = "";
    let timer: ReturnType<typeof setTimeout>;
    async function capture() {
      try {
        if (document.hidden) return;
        const response = await apiResponse("/browser/session/screenshot", {
          headers: browserHeaders({ sessionId, pageVersion }), signal,
        });
        const blob = await response.blob();
        if (signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        setFrame(url);
        setError("");
      } catch (reason) {
        if (signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = "";
        captureFailed(reason instanceof Error ? reason.message : "暂时无法读取画面");
      } finally {
        if (!signal.aborted) timer = setTimeout(capture, 1_200);
      }
    }
    void capture();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [sessionId, pageVersion]);

  useEffect(() => {
    const element = image.current;
    if (!ready || !element) return;
    let pending: Extract<BrowserAction, { action: "scroll" }> | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function wheel(event: WheelEvent) {
      if (!element || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? VIEWPORT.height : 1;
      if (!pending) {
        pending = { action: "scroll", ...point(element, event), deltaX: 0, deltaY: 0 };
        timer = setTimeout(() => {
          if (pending) scroll(pending);
          pending = undefined;
        }, 80);
      }
      const clamp = (n: number) => Math.max(-10_000, Math.min(10_000, n));
      pending.deltaX = clamp(pending.deltaX + factor * event.deltaX);
      pending.deltaY = clamp(pending.deltaY + factor * event.deltaY);
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", wheel);
      clearTimeout(timer);
    };
  }, [ready]);

  return (
    <div className="relative grid h-full min-h-0 w-full place-items-center focus-within:ring-2 focus-within:ring-accent">
      {tabHint && <p role="status" className="pointer-events-none absolute top-2 rounded-lg bg-surface px-3 py-2 text-sm shadow">已退出输入，请点击下一个输入框</p>}
      {frame ? <img
        ref={image} src={frame} alt="CloakBrowser 浏览器页面预览" draggable={false}
        className="block h-auto max-h-full w-auto max-w-full cursor-default select-none object-contain"
        onLoad={() => setReady(true)}
        onError={() => loseFrame("画面加载失败，正在重试…")}
        onClick={event => {
          if (!ready) return;
          setTabHint(false);
          keyboard.current?.focus({ preventScroll: true });
          onAction({ action: "click", ...point(event.currentTarget, event) });
        }}
      /> : error ? <p role="alert" className="py-20 text-sm text-danger">{error}</p> : <p className="py-20 text-sm text-muted">正在获取画面…</p>}
      {ready && <textarea
        className="sr-only" ref={keyboard} tabIndex={-1} aria-label="远程网页键盘输入，按 Tab 或 Escape 退出输入"
        autoComplete="off" autoCapitalize="off" spellCheck={false}
        onBlur={event => { event.currentTarget.value = ""; }}
        onKeyDown={event => {
          if (document.activeElement !== event.currentTarget) return;
          // Keep Tab available to leave remote input mode without moving the local focus.
          if (event.key === "Tab") {
            event.preventDefault();
            event.currentTarget.blur();
            setTabHint(true);
            return;
          }
          if (event.nativeEvent.isComposing || ["Process", "Dead", "Unidentified"].includes(event.key)) return;
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "v") return;
          event.preventDefault();
          if (event.key === "Escape") event.currentTarget.blur();
          if (["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
          const modifiers = (event.ctrlKey ? 2 : 0) | (event.altKey ? 1 : 0) | (event.shiftKey ? 8 : 0) | (event.metaKey ? 4 : 0);
          onAction({ action: "key", key: event.key, code: event.code, modifiers });
        }}
        onCompositionEnd={event => commit(event.currentTarget)}
        onInput={event => { if (!(event.nativeEvent as InputEvent).isComposing) commit(event.currentTarget); }}
      />}
    </div>
  );
}
