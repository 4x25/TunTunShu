export const scriptVersion = "3.1.0";
export const scriptPath = "/tuntunshu.user.js";

export function scriptUrl(origin: string, key: string) {
  const url = new URL(scriptPath, origin);
  url.search = new URLSearchParams({ key, origin }).toString();
  return url;
}
