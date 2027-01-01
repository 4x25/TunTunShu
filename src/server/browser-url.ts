import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export class BrowserError extends Error {
  readonly status: 400 | 409 | 502 | 503;

  constructor(message: string, status: BrowserError["status"] = 400) {
    super(message);
    this.status = status;
  }
}

const blocked = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
  "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", "198.18.0.0/15", "198.51.100.0/24",
  "203.0.113.0/24", "224.0.0.0/3", "2001::/23", "2001:db8::/32", "2002::/16", "3ffe::/16", "3fff::/20",
]) {
  const [address, prefix] = cidr.split("/");
  blocked.addSubnet(address, Number(prefix), isIP(address) === 6 ? "ipv6" : "ipv4");
}
const globalUnicast = new BlockList();
globalUnicast.addSubnet("2000::", 3, "ipv6");

function isPublic(address: string) {
  if (isIP(address) === 4) return !blocked.check(address, "ipv4");
  return isIP(address) === 6 && globalUnicast.check(address, "ipv6") && !blocked.check(address, "ipv6");
}

export function browserUrl(input: string) {
  if (input.length > 2_048) throw new BrowserError("地址过长");
  const url = URL.parse(input.trim());
  if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname)
    throw new BrowserError("请输入完整的 HTTP(S) 公网地址");
  if (url.username || url.password) throw new BrowserError("地址中不能包含用户名或密码");
  const hostname = url.hostname.replace(/^\[|\]$|\.$/g, "");
  if (/(^|\.)(localhost|local|internal|home\.arpa)$/i.test(hostname))
    throw new BrowserError("出于安全原因不能访问本机地址");
  if (isIP(hostname) && !isPublic(hostname)) throw new BrowserError("出于安全原因不能访问内网或保留地址");
  return url;
}

export async function resolveBrowserDestination(input: string) {
  const url = browserUrl(input);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const addresses = family
    ? [{ address: hostname, family }]
    : await lookup(hostname, { all: true, verbatim: true }).catch(() => {
    throw new BrowserError("地址无法解析");
  });
  if (!addresses.length || addresses.some(({ address }) => !isPublic(address)))
    throw new BrowserError("出于安全原因不能访问内网或保留地址");
  return { url, addresses };
}

export async function validateBrowserUrl(input: string) {
  return (await resolveBrowserDestination(input)).url.href;
}
