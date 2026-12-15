import { useState } from "react";
import { Button, TextField, Label, Input } from "@heroui/react";
import { useNavigate, useSearchParams } from "react-router";
import { tokenKey } from "../../lib/api";
import { enrollmentQuery, enrollmentSite } from "../../../shared/upstream";

export default function LoginPage() {
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <main className="mx-auto mt-24 max-w-sm p-5">
      <h1 className="mb-6 text-2xl font-semibold">囤囤鼠 · 登录</h1>
      <form
        className="grid gap-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError("");
          try {
            const response = await fetch("/api/auth/login", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ authKey: key }),
            });
            if (!response.ok)
              throw new Error((await response.json()).error ?? "登录失败");
            localStorage.setItem(tokenKey, key);
            const site = enrollmentSite(search);
            navigate(site ? `/upstream${enrollmentQuery(site)}` : "/upstream", { replace: true });
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "登录失败");
          } finally {
            setBusy(false);
          }
        }}
      >
        <TextField isRequired value={key} onChange={setKey}>
          <Label>访问密钥</Label>
          <Input type="password" autoComplete="current-password" />
        </TextField>
        {error && <p role="alert">{error}</p>}
        <Button type="submit" isDisabled={busy}>
          {busy ? "登录中…" : "登录"}
        </Button>
      </form>
    </main>
  );
}
