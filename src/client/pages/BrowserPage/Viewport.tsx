import { useEffect, useEffectEvent, useRef, useState } from "react";
import { VIEWPORT, type BrowserAction } from "../../../shared/browser";
import { apiResponse } from "../../lib/api";

function point(element: HTMLElement, event: { clientX: number; clientY: number }) {
  const bounds = element.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(VIEWPORT.width - 1, Math.floor((event.clientX - bounds.left) * VIEWPORT.width / bounds.width))),
    y: Math.max(0, Math.min(VIEWPORT.height - 1, Math.floor((event.clientY - bounds.top) * VIEWPORT.height / bounds.height))),
  };
}

type Props = { id: string; onAction: (action: BrowserAction) => void };

export default function Viewport({ id, onAction }: Props) {
  const [frame, setFrame] = useState("");
  const [error, setError] = useState("");
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const scroll = useEffectEvent(onAction);
  function commit(element: HTMLTextAreaElement) {
    const text = element.value;
    element.value = "";
    if (text) onAction({ action: "text", text });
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
          headers: { "X-TTS-Browser-Session": id }, signal,
        });
        const blob = await response.blob();
        if (signal.aborted) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        setFrame(url);
        setError("");
      } catch (reason) {
        if (!signal.aborted) setError(reason instanceof Error ? reason.message : "暂时无法读取画面");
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
  }, [id]);

  const hasFrame = !!frame;
  useEffect(() => {
    const element = image.current;
    if (!element) return;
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
  }, [hasFrame]);

  return (
    <div className="relative grid w-full place-items-center focus-within:ring-2 focus-within:ring-accent">
      {error && <p role="alert" className="absolute top-2 rounded-lg bg-surface px-3 py-2 text-sm text-danger">{error}</p>}
      {frame ? <img
        ref={image} src={frame} alt="Obscura 浏览器页面预览" draggable={false}
        className="block h-auto w-full max-w-[min(1024px,92dvh)] cursor-default select-none"
        onClick={event => {
          keyboard.current?.focus({ preventScroll: true });
          onAction({ action: "click", ...point(event.currentTarget, event) });
        }}
      /> : <p className="py-20 text-sm text-muted">正在获取画面…</p>}
      <textarea
        className="sr-only" ref={keyboard} aria-label="远程网页键盘输入，按 Escape 退出输入"
        autoComplete="off" autoCapitalize="off" spellCheck={false}
        onKeyDown={event => {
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
      />
    </div>
  );
}
