import { useEffect, useState } from "react";
import { Navigate, Outlet } from "react-router";
import { api, logout, tokenKey } from "../lib/api";

export default function AuthGuard() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    if (localStorage.getItem(tokenKey))
      api("/auth/me", { signal: controller.signal })
        .then(() => setReady(true))
        .catch(() => {
          if (!controller.signal.aborted)
            setError("无法校验登录状态，请刷新重试");
        });
    function changed(event: StorageEvent) {
      if (event.key === tokenKey || event.key === null) {
        if (!localStorage.getItem(tokenKey)) logout();
        else location.reload();
      }
    }
    window.addEventListener("storage", changed);
    return () => {
      controller.abort();
      window.removeEventListener("storage", changed);
    };
  }, []);
  if (!localStorage.getItem(tokenKey)) return <Navigate to="/login" replace />;
  return ready ? <Outlet /> : <p role="status">{error || "校验中…"}</p>;
}
