// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { installUpstreamLogin } from "./upstream-login.ts";

const nativeStorage = Object.getOwnPropertyDescriptors(Storage.prototype);

class SyntheticXHR extends EventTarget {
  readonly headers = new Headers();
  target = "";
  open(_method: string, url: string) {
    this.target = new URL(url, document.baseURI).href;
  }
  send() {
    /* No requests leave the test process. */
  }
  setRequestHeader(name: string, value: string) {
    this.headers.set(name, value);
  }
}

afterEach(() => {
  Object.defineProperties(Storage.prototype, nativeStorage);
  Reflect.deleteProperty(globalThis, "__TTS_UPSTREAM_LOGIN_PATCHED__");
  Reflect.deleteProperty(globalThis, "__TTS_UPSTREAM_LOGIN_SCRIPT__");
  localStorage.clear();
  sessionStorage.clear();
  document.head.replaceChildren();
  vi.unstubAllGlobals();
});

function install() {
  sessionStorage.setItem(
    "tts-upstream-login",
    JSON.stringify({
      version: 1,
      phase: "active",
      origin: location.origin,
      accessToken: "synthetic-pat",
      userId: "17",
      user: { id: 17, username: "synthetic", role: 1 },
      tabNonce: "tab",
      createdAt: 1,
    }),
  );
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => new Response(null, { status: 204 }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("XMLHttpRequest", SyntheticXHR);
  installUpstreamLogin(null);
  return fetch;
}

it("injects fetch credentials only for the site's API and overrides stale local authorization", async () => {
  const capture = install();
  await fetch("/api/user/self", {
    headers: { Authorization: "Bearer stale" },
    credentials: "include",
  });
  await fetch("https://external.invalid/api/user/self");
  await fetch("/assets/a.js");
  expect(
    new Headers(capture.mock.calls[0][1]?.headers).get("Authorization"),
  ).toBe("Bearer synthetic-pat");
  expect(
    new Headers(capture.mock.calls[0][1]?.headers).get("New-Api-User"),
  ).toBe("17");
  expect(capture.mock.calls[0][1]).toMatchObject({
    credentials: "omit",
    redirect: "error",
  });
  for (const [, init] of capture.mock.calls.slice(1))
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
  const base = document.createElement("base");
  base.href = "https://external.invalid/";
  document.head.append(base);
  await fetch("/api/user/self");
  expect(
    new Headers(capture.mock.calls[3][1]?.headers).has("Authorization"),
  ).toBe(false);
});

it("injects XHR credentials for same-origin API calls but never for a cross-origin API or base URL", () => {
  install();
  const same = new SyntheticXHR();
  same.open("GET", "/api/user/self");
  same.setRequestHeader("Authorization", "Bearer stale");
  same.send();
  expect(same.headers.get("Authorization")).toBe("Bearer synthetic-pat");
  expect(same.headers.get("New-Api-User")).toBe("17");
  const disallowed = ["https://external.invalid/api/user/self", "/assets/a.js"];
  for (const url of disallowed) {
    const xhr = new SyntheticXHR();
    xhr.open("GET", url);
    xhr.send();
    expect(xhr.headers.has("Authorization")).toBe(false);
    expect(xhr.headers.has("New-Api-User")).toBe(false);
  }
  const base = document.createElement("base");
  base.href = "https://external.invalid/";
  document.head.append(base);
  const xhr = new SyntheticXHR();
  xhr.open("GET", "/api/user/self");
  xhr.send();
  expect(xhr.target).toBe("https://external.invalid/api/user/self");
  expect(xhr.headers.has("Authorization")).toBe(false);
});
