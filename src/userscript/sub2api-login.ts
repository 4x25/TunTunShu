import { tts } from "./tts-client.ts";

const fragmentPrefix = "#__tts_sub2api_login__?";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

function expectSuccess(reply: { status: number; json: unknown }) {
  const data = record(reply.json);
  if (reply.status < 200 || reply.status >= 300) {
    const detail = data?.error;
    throw new Error(typeof detail === "string" ? detail : `登录票据兑换失败（HTTP ${reply.status}）`);
  }
  if (!data) throw new Error("登录票据响应无效");
  return data;
}

export async function completeSub2ApiLogin(ticket: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new Error("登录链接无效");
  const payload = expectSuccess(await tts("POST", "/api/userscript/sub2api-login/redeem", { ticket }));
  const { origin, userId, accessToken, refreshToken, expiresAt } = payload;
  if (origin !== location.origin || typeof userId !== "string" || !/^[1-9]\d*$/.test(userId) ||
      typeof accessToken !== "string" || !accessToken || /[\r\n]/.test(accessToken) ||
      typeof refreshToken !== "string" || !refreshToken || /[\r\n]/.test(refreshToken) ||
      typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw new Error("登录凭据与当前 Sub2API 站点不匹配");

  const response = await fetch(`${origin}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${accessToken}`, "Cache-Control": "no-store" },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  const envelope = record(await response.json().catch(() => null));
  const user = record(envelope?.data);
  if (!response.ok || envelope?.code !== 0 || !user || String(user.id) !== userId)
    throw new Error("无法验证选中账号的登录凭据");

  const userData = { ...user };
  delete userData.run_mode;
  localStorage.setItem("auth_token", accessToken);
  localStorage.setItem("refresh_token", refreshToken);
  localStorage.setItem("auth_user", JSON.stringify(userData));
  localStorage.setItem("token_expires_at", String(expiresAt));
  sessionStorage.removeItem("auth_expired");
  location.replace(`${origin}/dashboard`);
}

function renderStatus(message: string) {
  const content = message.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!);
  document.open();
  document.write(`<!doctype html><meta charset="utf-8"><title>Sub2API 登录</title><main style="font:16px/1.6 system-ui;padding:40px;max-width:680px;margin:auto"><h1>囤囤鼠 · Sub2API 登录</h1><p>${content}</p></main>`);
  document.close();
}

export function bootstrapSub2ApiLogin() {
  if (!location.hash.startsWith(fragmentPrefix)) return false;
  const params = new URLSearchParams(location.hash.slice(fragmentPrefix.length));
  const ticket = params.get("ticket") ?? "";
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  renderStatus("正在验证登录票据…");
  window.stop();
  void completeSub2ApiLogin(ticket).catch(error => {
    const message = error instanceof Error ? error.message : "登录失败，请返回管理页重试";
    renderStatus(`${message}。请返回囤囤鼠重新点击登录。`);
  });
  return true;
}
