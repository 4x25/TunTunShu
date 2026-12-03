export const tokenKey = "tts-auth";

export function logout() {
  localStorage.removeItem(tokenKey);
  location.replace("/#/login");
}

export async function apiResponse(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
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
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(
      typeof data?.error === "string" ? data.error : `HTTP ${response.status}`,
    );
  }
  return response;
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await apiResponse(path, options);
  const data = await response.json().catch(() => null);
  if (data === null) throw new Error("服务返回了无效数据");
  return data;
}
