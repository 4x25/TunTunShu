const scopedAccessTokenPrefix = "nap_";

export function defaultKeyName(group: string) {
  return `DEFAULT - ${group || "default"}`.slice(0, 50);
}

export function selectableGroup(group: string) {
  return group.trim() !== "" && group.trim() !== "auto";
}

// new-api rc.41+ 的访问令牌自带用户身份,不再需要 New-Api-User。
export function isScopedAccessToken(token: string) {
  return token.trim().startsWith(scopedAccessTokenPrefix);
}
