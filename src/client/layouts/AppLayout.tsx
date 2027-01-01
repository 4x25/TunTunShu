import { Moon, Sun, Sparkles, ArrowRightFromSquare } from "@gravity-ui/icons";
import { Button } from "@heroui/react";
import { useState } from "react";
import { NavLink, Outlet, Link as RouterLink, useLocation } from "react-router";
import { useTheme } from "../hooks/useTheme";
import { logout } from "../lib/api";
import type { UpstreamListCache } from "../pages/UpstreamPage/usePage";

export default function AppLayout() {
  const { theme, toggleTheme } = useTheme();
  const [upstreamListCache] = useState<UpstreamListCache>(() => new Map());
  const isBrowserPage = useLocation().pathname === "/browser";

  return (
    <div className={isBrowserPage ? "flex h-dvh flex-col overflow-hidden" : "flex min-h-dvh flex-col"}>
      <header className="border-b border-separator">
        <div className="mx-auto flex w-full max-w-[1800px] flex-wrap items-center gap-4 px-4 py-3">
          <RouterLink
            to="/"
            className="mr-auto flex w-fit items-center gap-2 text-lg font-semibold"
            aria-label="囤囤鼠主页"
          >
            <Sparkles width={24} height={24} aria-hidden="true" />
            <span>囤囤鼠</span>
          </RouterLink>
          <nav aria-label="主导航" className="flex flex-1 gap-2 max-sm:order-last max-sm:basis-full max-sm:overflow-x-auto">
            <NavLink
              to="/upstream"
              className={({ isActive }) =>
                `button button--sm ${isActive ? "button--secondary" : "button--ghost"}`
              }
            >
              上游管理
            </NavLink>
            <NavLink
              to="/browser"
              className={({ isActive }) =>
                `button button--sm ${isActive ? "button--secondary" : "button--ghost"}`
              }
            >
              浏览器验证
            </NavLink>
            <NavLink
              to="/logs"
              className={({ isActive }) =>
                `button button--sm ${isActive ? "button--secondary" : "button--ghost"}`
              }
            >
              应用日志
            </NavLink>
          </nav>
          <Button
            isIconOnly
            variant="ghost"
            aria-label="退出登录"
            onPress={logout}
          >
            <ArrowRightFromSquare />
          </Button>
          <Button
            isIconOnly
            variant="ghost"
            className="justify-self-end"
            aria-label={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            onPress={toggleTheme}
          >
            {theme === "dark" ? (
              <Sun aria-hidden="true" />
            ) : (
              <Moon aria-hidden="true" />
            )}
          </Button>
        </div>
      </header>
      <main className={isBrowserPage
        ? "flex min-h-0 w-full max-w-none flex-1 px-2 py-2"
        : "mx-auto w-full max-w-[1800px] flex-1 px-4 py-5"}>
        <Outlet context={upstreamListCache} />
      </main>
    </div>
  );
}
