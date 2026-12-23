export const scriptVersion = "3.4.2";
export const scriptPath = "/tuntunshu.user.js";
export const upstreamLoginFragment = "#__tts_upstream_login__?";

export function scriptUrl(origin: string, key: string) {
  const url = new URL(scriptPath, origin);
  url.search = new URLSearchParams({ key, origin }).toString();
  return url;
}
