export const tokenKey = "tts-auth";

export function logout() {
  localStorage.removeItem(tokenKey);
  location.replace("/#/login");
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const token = localStorage.getItem(tokenKey);
  const headers = new Headers(options.headers);
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (options.body) headers.set("Content-Type", "application/json");
  const response = await fetch(`/api${path}`, {
    ...options,
    headers,
    cache: "no-store",
  });
  if (response.status === 401 && token === localStorage.getItem(tokenKey))
    logout();
  const data = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      typeof data?.error === "string" ? data.error : `HTTP ${response.status}`,
    );
  if (data === null) throw new Error("服务返回了无效数据");
  return data;
}
