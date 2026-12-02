interface PasswordEncryptionKey {
  kid: string;
  publicKey: string;
}

// ── 密码加密传输(PASSWORD_LOGIN_ENCRYPTION_ENABLED 站点)────────────
let passwordEncryptionKey: PasswordEncryptionKey | null = null;
function base64FromBuffer(buffer: ArrayBuffer) {
  var bytes = new Uint8Array(buffer);
  var binary = "";
  for (var i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}
function pemToDerBuffer(pem: string) {
  var body = String(pem)
    .split("-----BEGIN PUBLIC KEY-----")
    .join("")
    .split("-----END PUBLIC KEY-----")
    .join("");
  var binary = atob(body.replace(/[^A-Za-z0-9+/=]/g, ""));
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
function readPasswordEncryptionKey() {
  if (passwordEncryptionKey) return Promise.resolve(passwordEncryptionKey);
  return fetch(location.origin + "/api/user/login/encryption-key", {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    credentials: "include",
    headers: {
      "Cache-Control": "no-store",
    },
  })
    .then(function (r) {
      return r.json().catch(function () {
        return null;
      });
    })
    .then(function (json) {
      var data = json && json.success === true ? json.data : null;
      if (!data || data.enabled !== true || !data.kid || !data.public_key) {
        throw new Error("上游未开放密码加密传输");
      }
      passwordEncryptionKey = {
        kid: String(data.kid),
        publicKey: String(data.public_key),
      };
      return passwordEncryptionKey;
    });
}

// 与上游前端一致:RSA-OAEP/SHA-256;超长密码用 v2 信封(AES-GCM 包裹)。
function encryptPasswordValue(password: string, key: PasswordEncryptionKey) {
  var subtle = crypto && crypto.subtle;
  if (!subtle) {
    return Promise.reject(
      new Error("当前页面不支持密码加密传输(需要 HTTPS),请刷新后重试"),
    );
  }
  return subtle
    .importKey(
      "spki",
      pemToDerBuffer(key.publicKey),
      {
        name: "RSA-OAEP",
        hash: "SHA-256",
      },
      false,
      ["encrypt"],
    )
    .then(function (publicKey) {
      var encoder = new TextEncoder();
      var plaintext = encoder.encode(password);
      var maxBytes =
        (publicKey.algorithm as RsaHashedKeyAlgorithm).modulusLength / 8 - 66;
      if (plaintext.byteLength <= maxBytes) {
        return subtle
          .encrypt(
            {
              name: "RSA-OAEP",
            },
            publicKey,
            plaintext,
          )
          .then(function (cipher) {
            return {
              password_encrypted: base64FromBuffer(cipher),
              encryption_key_id: key.kid,
            };
          });
      }
      var secret = crypto.getRandomValues(new Uint8Array(32));
      var nonce = crypto.getRandomValues(new Uint8Array(12));
      return subtle
        .importKey(
          "raw",
          secret,
          {
            name: "AES-GCM",
          },
          false,
          ["encrypt"],
        )
        .then(function (aesKey) {
          return Promise.all([
            subtle.encrypt(
              {
                name: "RSA-OAEP",
                label: encoder.encode("password-v2"),
              },
              publicKey,
              secret,
            ),
            subtle.encrypt(
              {
                name: "AES-GCM",
                iv: nonce,
                additionalData: encoder.encode("password-v2:" + key.kid),
              },
              aesKey,
              plaintext,
            ),
          ]);
        })
        .then(function (parts) {
          return {
            password_encrypted:
              "v2." +
              base64FromBuffer(parts[0]) +
              "." +
              base64FromBuffer(nonce.buffer) +
              "." +
              base64FromBuffer(parts[1]),
            encryption_key_id: key.kid,
          };
        });
    });
}
function hasSubtleCrypto() {
  return !!(crypto && crypto.subtle);
}

// new-api 密码策略要求 8–128 个字符;用户名不足 8 位时,静默验证与
// 「默认密码 = 用户名」都会因长度不达标必然失败。这里把用户名重复拼接
// 到 ≥8 个字符(如 "abc" → "abcabcabc"),仍保持「无需用户输入」的体验。

export { readPasswordEncryptionKey, encryptPasswordValue, hasSubtleCrypto };
