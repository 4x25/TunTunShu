import { useEffect, useRef, useState } from "react";
import { browserHeaders, type BrowserAction, type BrowserStatus } from "../../../shared/browser";
import { api } from "../../lib/api";

type Session = { session: BrowserStatus | null };
const path = "/browser/session";

export function useBrowser() {
  const [session, setSession] = useState<BrowserStatus | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [viewRevision, setViewRevision] = useState(0);
  const [draft, setDraft] = useState<string | null>(null);
  const queue = useRef(Promise.resolve());
  const actions = useRef<AbortController | null>(null);
  const version = useRef(0);
  const waiting = useRef(0);
  const address = draft ?? (session?.currentUrl === "about:blank" ? "" : session?.currentUrl ?? "");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const sends = actions;
    sends.current = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const before = version.current;
      try {
        if (document.hidden || waiting.current) return;
        const next = await api<Session>(path, { signal });
        if (!signal.aborted && version.current === before) {
          setSession(next.session);
          setPollError("");
        }
      } catch (reason) {
        if (!signal.aborted && version.current === before)
          setPollError(reason instanceof Error ? reason.message : "无法读取浏览器状态");
      } finally {
        if (!signal.aborted) timer = setTimeout(poll, 2_000);
      }
    }
    void poll();
    return () => {
      clearTimeout(timer);
      controller.abort();
      sends.current?.abort();
    };
  }, []);

  function cancelQueue() {
    actions.current?.abort();
    actions.current = new AbortController();
    waiting.current = 0;
    queue.current = Promise.resolve();
    setBusy("");
  }

  function fail(message: string) {
    // A failed click may leave focus in a different field. Discard subsequent
    // input and require a fresh preview and click before accepting keystrokes.
    cancelQueue();
    setViewRevision(value => value + 1);
    setError(message);
  }

  function onFrameLost() {
    if (waiting.current && !busy) cancelQueue();
  }

  // Preserve event order over slow links. Stopping cancels all unsent events immediately.
  function send(route: "start" | "navigate" | "action" | "network-check" | "stop", action?: BrowserAction) {
    if (route !== "start" && !session) return;
    const interactive = action && ["click", "scroll", "key", "text"].includes(action.action);
    if (route === "stop") cancelQueue();
    const signal = actions.current?.signal;
    if (!signal || signal.aborted) return;
    if (waiting.current >= 128) {
      fail("待发送的操作过多，已取消排队操作，请重新点击目标位置");
      return;
    }
    version.current++;
    waiting.current++;
    if (!interactive) setBusy(route);
    setError("");
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return;
      try {
        const body = route === "navigate" ? { url: address.trim() } : action;
        const result = await api<Session>(route === "stop" ? path : `${path}/${route}`, {
          method: route === "stop" ? "DELETE" : "POST",
          headers: session ? browserHeaders(session) : undefined,
          body: JSON.stringify(body),
          signal,
        });
        if (signal.aborted) return;
        setSession(result.session ?? null);
        setPollError("");
        if (interactive && waiting.current > 1 && result.session?.pageVersion !== session?.pageVersion) {
          fail("网页已切换，已取消排队操作，请重新点击目标位置");
          return;
        }
        if (route === "stop") setDraft(null);
        if (route === "navigate" || (action && ["back", "forward", "reload"].includes(action.action))) {
          setDraft(value => value === draft ? null : value);
        }
      } catch (reason) {
        if (!signal.aborted) fail(reason instanceof Error ? reason.message : "浏览器操作失败");
      } finally {
        if (!signal.aborted) {
          waiting.current--;
          if (!interactive) setBusy("");
        }
      }
    });
  }

  const viewKey = `${session?.sessionId}:${session?.pageVersion}:${viewRevision}`;
  return { session, busy, error: error || pollError, address, setDraft, send, viewKey, onFrameLost };
}
