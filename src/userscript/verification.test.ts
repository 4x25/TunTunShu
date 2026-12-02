// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import type { DashboardAuth } from "./types.ts";
import { withVerification } from "./verification.ts";
import { ensureAccessToken } from "./access-token.ts";

const auth = (): DashboardAuth => ({
  mode: "modern",
  userId: "17",
  user: { id: 17 },
  dashboardToken: "synthetic-session",
  accessExpiresAt: 1234,
});
const options = {
  supported: true,
  context: { scopes: ["profile:read"], expires_at: 0 },
};
const success = (data: unknown) => Response.json({ success: true, data });
const methods = (...names: string[]) =>
  success({ methods: names.map((method) => ({ method, available: true })) });
const refused = () =>
  Response.json({ success: false, code: "SECURITY_VERIFICATION_FAILED" });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function submit(value: string) {
  await vi.waitFor(() =>
    expect(document.querySelector("#tts-dialog-input")).not.toBeNull(),
  );
  document.querySelector<HTMLInputElement>("#tts-dialog-input")!.value = value;
  document.querySelector<HTMLButtonElement>("#tts-dialog-submit")!.click();
}

it("retains the password dialog after a rejection and submits a proof on retry", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(methods("password"))
    .mockResolvedValueOnce(refused())
    .mockResolvedValueOnce(success({ proof_token: "password-proof" }));
  vi.stubGlobal("fetch", fetch);
  const complete = vi.fn(async () => "synthetic-pat");
  const verification = withVerification(auth(), options, complete);
  await submit("incorrect-test-password");
  await vi.waitFor(() =>
    expect(document.querySelector("#tts-dialog-error")?.textContent).toContain(
      "密码不正确",
    ),
  );
  expect(complete).not.toHaveBeenCalled();
  await submit("correct-test-password");
  await expect(verification).resolves.toBe("synthetic-pat");
  expect(complete).toHaveBeenCalledExactlyOnceWith("password-proof");
  expect(JSON.parse(String(fetch.mock.calls[2][1]?.body))).toEqual({
    method: "password",
    scope: "access_token.generate",
    context: options.context,
    password: "correct-test-password",
  });
});

it("trims a manually entered 2FA code and retains the verification scope", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(methods("2fa"))
    .mockResolvedValueOnce(success({ proof_token: "2fa-proof" }));
  vi.stubGlobal("fetch", fetch);
  const complete = vi.fn(async () => "synthetic-pat");
  const verification = withVerification(auth(), options, complete);
  await submit(" 123456 ");
  await expect(verification).resolves.toBe("synthetic-pat");
  expect(complete).toHaveBeenCalledExactlyOnceWith("2fa-proof");
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toEqual({
    method: "2fa",
    scope: "access_token.generate",
    context: options.context,
    code: "123456",
  });
});

it("sends ciphertext instead of the password when the upstream requires RSA-OAEP", async () => {
  const keys = await crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      hash: "SHA-256",
      modulusLength: 2048,
      publicExponent: Uint8Array.of(1, 0, 1),
    },
    true,
    ["encrypt", "decrypt"],
  );
  const der = new Uint8Array(
    await crypto.subtle.exportKey("spki", keys.publicKey),
  );
  const pem = `-----BEGIN PUBLIC KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PUBLIC KEY-----`;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      success({
        methods: [{ method: "password", available: true }],
        password_encryption_enabled: true,
      }),
    )
    .mockResolvedValueOnce(
      success({ enabled: true, kid: "test-kid", public_key: pem }),
    )
    .mockResolvedValueOnce(success({ proof_token: "encrypted-proof" }));
  vi.stubGlobal("fetch", fetch);
  const complete = vi.fn(async () => "synthetic-pat");
  const verification = withVerification(auth(), options, complete);
  await submit("test-encrypted-password");
  await expect(verification).resolves.toBe("synthetic-pat");
  const payload = JSON.parse(String(fetch.mock.calls[2][1]?.body));
  expect(payload).not.toHaveProperty("password");
  expect(payload.encryption_key_id).toBe("test-kid");
  const ciphertext = Uint8Array.from(atob(payload.password_encrypted), (char) =>
    char.charCodeAt(0),
  );
  const plaintext = await crypto.subtle.decrypt(
    { name: "RSA-OAEP" },
    keys.privateKey,
    ciphertext,
  );
  expect(new TextDecoder().decode(plaintext)).toBe("test-encrypted-password");
  expect(complete).toHaveBeenCalledExactlyOnceWith("encrypted-proof");
});

it("creates a scoped token using the verification proof and exactly the catalog grants", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(success({ items: [] }))
    .mockResolvedValueOnce(
      success({
        groups: [
          {
            resources: [
              { resource: "profile", actions: [{ action: "read" }] },
              { resource: "api_key", actions: [{ action: "write" }] },
            ],
          },
        ],
      }),
    )
    .mockResolvedValueOnce(methods("2fa"))
    .mockResolvedValueOnce(success({ proof_token: "creation-proof" }))
    .mockResolvedValueOnce(success({ token: "nap_synthetic-created" }));
  vi.stubGlobal("fetch", fetch);
  const token = ensureAccessToken(auth(), null);
  await submit("123456");
  await expect(token).resolves.toBe("nap_synthetic-created");
  const [url, request] = fetch.mock.calls[4];
  const scopes = ["api_key:write", "profile:read"];
  expect(url).toBe(`${location.origin}/api/user/access_tokens`);
  expect(request?.method).toBe("POST");
  expect(new Headers(request?.headers).get("X-Security-Proof")).toBe(
    "creation-proof",
  );
  expect(new Headers(request?.headers).get("Authorization")).toBe(
    "Bearer synthetic-session",
  );
  expect(JSON.parse(String(request?.body))).toEqual({
    name: "囤囤鼠",
    scopes,
    expires_at: 0,
  });
  expect(JSON.parse(String(fetch.mock.calls[3][1]?.body)).context).toEqual({
    scopes,
    expires_at: 0,
  });
});

it("accepts only the matching OAuth popup callback and uses the rotated session after setting a password", async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      success({ methods: [], oauth_providers: [{ slug: "github" }] }),
    )
    .mockResolvedValueOnce(success({ github_client_id: "test-client" }))
    .mockResolvedValueOnce(
      success({
        flow_token: "flow",
        authorization_url: "https://example.invalid/authorize",
      }),
    )
    .mockResolvedValueOnce(success({ proof_token: "oauth-proof" }))
    .mockResolvedValueOnce(
      success({ access_token: "rotated-session", access_expires_at: 4321 }),
    )
    .mockResolvedValueOnce(success({ proof_token: "password-proof" }));
  vi.stubGlobal("fetch", fetch);
  const replace = vi.fn();
  const close = vi.fn();
  const popup = {
    closed: false,
    sessionStorage,
    location: { replace },
    close,
    postMessage: vi.fn(),
  } as unknown as Window;
  vi.spyOn(window, "open").mockReturnValue(popup);
  const complete = vi.fn(async () => "synthetic-pat");
  const verification = withVerification(auth(), options, complete);
  await submit("new-test-password");
  await vi.waitFor(() =>
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      "https://example.invalid/authorize",
    ),
  );
  function send(origin: string, source: Window, state: string) {
    window.dispatchEvent(
      new MessageEvent("message", {
        origin,
        source,
        data: {
          type: "oauth:popup:callback",
          intent: "verify",
          provider: "github",
          state,
          code: "synthetic-code",
        },
      }),
    );
  }
  send("https://not-the-origin.invalid", popup, "flow");
  send(location.origin, window, "flow");
  send(location.origin, popup, "wrong-state");
  expect(fetch).toHaveBeenCalledTimes(3);
  send(location.origin, popup, "flow");
  await expect(verification).resolves.toBe("synthetic-pat");
  expect(complete).toHaveBeenCalledExactlyOnceWith("password-proof");
  expect(close).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[3][0])).toContain(
    "/api/oauth/github?state=flow&code=synthetic-code",
  );
  expect(
    new Headers(fetch.mock.calls[4][1]?.headers).get("X-Security-Proof"),
  ).toBe("oauth-proof");
  expect(
    new Headers(fetch.mock.calls[5][1]?.headers).get("Authorization"),
  ).toBe("Bearer rotated-session");
});
