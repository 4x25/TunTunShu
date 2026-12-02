import { Navigate, Route, Routes } from "react-router";
import AuthGuard from "./AuthGuard";
import LoginPage from "../pages/LoginPage";
import AppLayout from "../layouts/AppLayout";
import UpstreamPage from "../pages/UpstreamPage";
import NotFoundPage from "../pages/NotFound";

export default function AppRoutes() {
  return (
    <Routes>
      <Route path="login" element={<LoginPage />} />
      <Route element={<AuthGuard />}>
        <Route element={<AppLayout />}>
          <Route index element={<Navigate to="/upstream" replace />} />
          <Route path="upstream" element={<UpstreamPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}
