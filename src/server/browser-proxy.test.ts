import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { connect as connectSocket, createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserEgressProxy } from "./browser-proxy.ts";

const servers: (HttpServer | TcpServer)[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function listen(server: HttpServer | TcpServer) {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind");
  return address.port;
}

function proxyRequest(proxy: string, target: string) {
  const address = new URL(proxy);
  return new Promise<{ status: number; body: string; host: string }>((resolve, reject) => {
    const request = httpRequest({
      host: address.hostname, port: Number(address.port), path: target, headers: { host: new URL(target).host },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString(),
        host: String(response.headers["x-test-host"] ?? ""),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

describe("浏览器公网出口代理", () => {
  it("HTTP 请求只连接已解析并校验的目标 IP", async () => {
    const origin = createHttpServer((request, response) => {
      response.setHeader("x-test-host", request.headers.host ?? "");
      response.end(`received ${request.method} ${request.url}`);
    });
    const port = await listen(origin);
    const resolveDestination = vi.fn(async (input: string) => {
      const url = new URL(input);
      url.port = String(port);
      return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
    });
    const proxy = await createBrowserEgressProxy(vi.fn(), resolveDestination);
    try {
      const response = await proxyRequest(proxy.server, "http://public.example/path?q=1");
      expect(response).toEqual({ status: 200, body: "received GET /path?q=1", host: `public.example:${port}` });
      expect(resolveDestination).toHaveBeenCalledWith("http://public.example/path?q=1");
    } finally {
      await proxy.close();
    }
  });

  it("拦截无法解析或含内网答案的请求且不向上游发送", async () => {
    const blocked = vi.fn();
    const resolveDestination = vi.fn(async () => { throw new Error("private DNS result"); });
    const proxy = await createBrowserEgressProxy(blocked, resolveDestination);
    try {
      const response = await proxyRequest(proxy.server, "http://private.example/admin");
      expect(response.status).toBe(403);
      expect(blocked).toHaveBeenCalledOnce();
      expect(resolveDestination).toHaveBeenCalledOnce();
    } finally {
      await proxy.close();
    }
  });

  it("CONNECT 隧道固定到校验过的地址", async () => {
    const origin = createTcpServer(socket => socket.pipe(socket));
    const port = await listen(origin);
    const resolveDestination = async (input: string) => {
      const url = new URL(input);
      url.port = String(port);
      return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
    };
    const proxy = await createBrowserEgressProxy(vi.fn(), resolveDestination);
    const address = new URL(proxy.server);
    const client = connectSocket(Number(address.port), address.hostname);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("error", reject);
      });
      const response = await new Promise<string>((resolve, reject) => {
        let received = "";
        const onData = (chunk: Buffer) => {
          received += chunk.toString();
          if (received.includes("\r\n\r\n")) {
            client.removeListener("data", onData);
            resolve(received);
          }
        };
        client.on("data", onData);
        client.once("error", reject);
        client.write(`CONNECT public.example:${port} HTTP/1.1\r\nHost: public.example:${port}\r\n\r\n`);
      });
      expect(response).toContain("200 Connection Established");
      const echoed = new Promise<string>((resolve, reject) => {
        client.once("data", chunk => resolve(chunk.toString()));
        client.once("error", reject);
      });
      client.write("tls-payload");
      expect(await echoed).toBe("tls-payload");
    } finally {
      client.destroy();
      await proxy.close();
    }
  });

  it("WebSocket upgrade 使用同一公网目标校验代理", async () => {
    const origin = createTcpServer(socket => socket.pipe(socket));
    const port = await listen(origin);
    const resolveDestination = vi.fn(async (input: string) => {
      const url = new URL(input);
      url.port = String(port);
      return { url, addresses: [{ address: "127.0.0.1", family: 4 }] };
    });
    const proxy = await createBrowserEgressProxy(vi.fn(), resolveDestination);
    const address = new URL(proxy.server);
    const client = connectSocket(Number(address.port), address.hostname);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("connect", resolve);
        client.once("error", reject);
      });
      const response = new Promise<string>((resolve, reject) => {
        let received = "";
        const onData = (chunk: Buffer) => {
          received += chunk.toString();
          if (received.includes("\r\n\r\n")) {
            client.removeListener("data", onData);
            resolve(received);
          }
        };
        client.on("data", onData);
        client.once("error", reject);
      });
      client.write([
        `GET ws://public.example:${port}/socket HTTP/1.1`,
        `Host: public.example:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        "\r\n",
      ].join("\r\n"));
      expect(await response).toContain("GET /socket HTTP/1.1");
      expect(resolveDestination).toHaveBeenCalledWith(`http://public.example:${port}/socket`);
    } finally {
      client.destroy();
      await proxy.close();
    }
  });
});
