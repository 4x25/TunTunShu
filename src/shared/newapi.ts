const scopedAccessTokenPrefix = "nap_";

// new-api rc.41+ 的访问令牌自带用户身份,不再需要 New-Api-User。
export function isScopedAccessToken(token: string) {
  return token.trim().startsWith(scopedAccessTokenPrefix);
}
