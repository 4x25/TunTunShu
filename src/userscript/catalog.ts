interface Grant {
  resource: string;
  actions: { action: string }[];
}

export function catalogScopes(data: unknown): string[] {
  if (
    !data ||
    typeof data !== "object" ||
    !("groups" in data) ||
    !Array.isArray(data.groups)
  ) {
    throw new Error("上游未返回访问令牌权限目录");
  }
  const scopes = new Set<string>();
  for (const group of data.groups) {
    if (!Array.isArray(group?.resources))
      throw new Error("上游权限目录格式不正确");
    for (const grant of group.resources as Grant[]) {
      if (typeof grant?.resource !== "string" || !Array.isArray(grant.actions))
        throw new Error("上游权限目录格式不正确");
      for (const entry of grant.actions) {
        if (
          typeof entry?.action !== "string" ||
          !entry.action ||
          !grant.resource
        )
          throw new Error("上游权限目录格式不正确");
        scopes.add(`${grant.resource}:${entry.action}`);
      }
    }
  }
  if (!scopes.size) throw new Error("当前账号没有可授权的权限");
  return [...scopes].sort();
}
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export function tokenFingerprint(token: string) {
  return bytesToHex(sha256(new TextEncoder().encode(token.trim())));
}
