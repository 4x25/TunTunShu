import { useEffect } from "react";
import { Navigate, Outlet, useLocation } from "react-router";
import { logout, tokenKey } from "../lib/api";
import { enrollmentQuery, enrollmentSite } from "../../shared/upstream";

export default function AuthGuard() {
  const { pathname, search } = useLocation();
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
  if (!localStorage.getItem(tokenKey)) {
    const site = pathname === "/upstream" && enrollmentSite(new URLSearchParams(search));
    return <Navigate to={site ? `/login${enrollmentQuery(site)}` : "/login"} replace />;
  }
  return <Outlet />;
}
