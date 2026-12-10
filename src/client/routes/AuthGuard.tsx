import { useEffect } from "react";
import { Navigate, Outlet } from "react-router";
import { logout, tokenKey } from "../lib/api";

export default function AuthGuard() {
  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === tokenKey || event.key === null) {
        if (!localStorage.getItem(tokenKey)) logout();
        else location.reload();
      }
    }
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  if (!localStorage.getItem(tokenKey)) return <Navigate to="/login" replace />;
  return <Outlet />;
}
