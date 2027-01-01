import { request as httpRequest, createServer, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { resolveBrowserDestination } from "./browser-url.ts";

type Destination = Awaited<ReturnType<typeof resolveBrowserDestination>>;
type ResolveDestination = (input: string) => Promise<Destination>;

export type BrowserEgressProxy = {
  server: string;
  close: () => Promise<void>;
};

function deny(response: ServerResponse, status = 403) {
  response.writeHead(status, { connection: "close", "content-length": "0" });
  response.end();
}

function targetFromRequest(request: IncomingMessage) {
  const target = request.url ?? "";
  if (/^(?:https?|wss?):\/\//i.test(target)) return target;
  const host = request.headers.host;
  if (!host || !target.startsWith("/")) throw new Error("Invalid proxy request");
  return `http://${host}${target}`;
}

function targetFromConnect(authority: string) {
  const url = URL.parse(`https://${authority}/`);
  if (!url?.host) throw new Error("Invalid CONNECT target");
  return url.href;
}

async function connectPublic(destination: Destination, port: number, signal: AbortSignal, sockets: Set<Socket>) {
  let lastError: Error | undefined;
  for (const { address } of destination.addresses) {
    signal.throwIfAborted();
    try {
      return await new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host: address, port });
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
        let timeout: NodeJS.Timeout;
        const failed = (error: Error) => {
          socket.removeListener("connect", ready);
          socket.removeListener("error", failed);
          signal.removeEventListener("abort", aborted);
          clearTimeout(timeout);
          socket.destroy();
          reject(error);
        };
        const ready = () => {
          socket.removeListener("error", failed);
          signal.removeEventListener("abort", aborted);
          clearTimeout(timeout);
          resolve(socket);
        };
        const aborted = () => failed(signal.reason instanceof Error ? signal.reason : new Error("Proxy closed"));
        socket.once("error", failed);
        socket.once("connect", ready);
        timeout = setTimeout(() => failed(new Error("Connection timed out")), 10_000);
        timeout.unref();
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
      });
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("Connection failed");
    }
  }
  throw lastError ?? new Error("No public address available");
}

function requestHeaders(request: IncomingMessage, host: string, connection = "close"): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...request.headers, host, connection };
  delete headers["proxy-authorization"];
  delete headers["proxy-connection"];
  delete headers["x-forwarded-for"];
  delete headers["x-real-ip"];
  return headers;
}

function responseHeaders(response: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { ...response.headers };
  const excluded = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
  for (const token of String(response.headers.connection ?? "").split(",")) excluded.add(token.trim().toLowerCase());
  for (const name of excluded) delete headers[name];
  return headers;
}

function websocketUrl(request: IncomingMessage) {
  const url = URL.parse(targetFromRequest(request));
  if (url?.protocol === "ws:") url.protocol = "http:";
  if (!url || url.protocol !== "http:") throw new Error("Unsupported upgrade request");
  return url.href;
}

/**
 * Keep every Chromium HTTP(S) connection behind a loopback proxy. Each public
 * hostname is resolved and checked here, then the socket is opened to that
 * exact address so a later DNS answer cannot rebind the connection to a
 * private network target.
 */
export async function createBrowserEgressProxy(
  onBlocked: () => void = () => {},
  resolveDestination: ResolveDestination = resolveBrowserDestination,
): Promise<BrowserEgressProxy> {
  const sockets = new Set<Socket>();
  const controller = new AbortController();
  const server: Server = createServer((request, response) => {
    void (async () => {
      let destination: Destination;
      try {
        destination = await resolveDestination(targetFromRequest(request));
        if (destination.url.protocol !== "http:") throw new Error("Unsupported proxy protocol");
      } catch {
        onBlocked();
        deny(response);
        return;
      }

      const port = Number(destination.url.port || 80);
      const upstream = httpRequest({
        hostname: destination.addresses[0]?.address,
        port,
        method: request.method,
        path: `${destination.url.pathname}${destination.url.search}`,
        headers: requestHeaders(request, destination.url.host),
        agent: false,
        createConnection: (_options, callback) => {
          void connectPublic(destination, port, controller.signal, sockets).then(
            socket => callback(null, socket),
            error => callback(error instanceof Error ? error : new Error("Connection failed"), undefined as never),
          );
          return undefined;
        },
        timeout: 30_000,
      }, remote => {
        response.writeHead(remote.statusCode ?? 502, responseHeaders(remote));
        remote.pipe(response);
      });
      upstream.once("socket", socket => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      upstream.once("error", () => {
        if (response.headersSent) response.destroy();
        else deny(response, 502);
      });
      request.once("aborted", () => upstream.destroy());
      response.once("close", () => upstream.destroy());
      request.pipe(upstream);
    })();
  });

  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  });
  server.on("connect", (request, client, head) => {
    void (async () => {
      let destination: Destination;
      try {
        destination = await resolveDestination(targetFromConnect(request.url ?? ""));
        if (destination.url.protocol !== "https:") throw new Error("Unsupported CONNECT protocol");
      } catch {
        onBlocked();
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      let upstream: Socket;
      try {
        upstream = await connectPublic(destination, Number(destination.url.port || 443), controller.signal, sockets);
      } catch {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.once("error", () => client.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    })();
  });
  server.on("upgrade", (request, client, head) => {
    void (async () => {
      let destination: Destination;
      try {
        destination = await resolveDestination(websocketUrl(request));
      } catch {
        onBlocked();
        client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }

      let upstream: Socket;
      try {
        upstream = await connectPublic(destination, Number(destination.url.port || 80), controller.signal, sockets);
      } catch {
        client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      const path = `${destination.url.pathname}${destination.url.search}`;
      const headers = requestHeaders(request, destination.url.host, request.headers.connection ?? "Upgrade");
      upstream.once("error", () => client.destroy());
      upstream.write(`${request.method ?? "GET"} ${path} HTTP/${request.httpVersion}\r\n`);
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        for (const item of Array.isArray(value) ? value : [value])
          upstream.write(`${name}: ${item}\r\n`);
      }
      upstream.write("\r\n");
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => reject(error);
    server.once("error", failed);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", failed);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind browser proxy");

  return {
    server: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => {
      controller.abort();
      for (const socket of sockets) socket.destroy();
      if (!server.listening) return resolve();
      server.close(() => resolve());
    }),
  };
}
