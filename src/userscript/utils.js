function normOrigin(o) {
  return String(o || "").replace(/[/]+$/, "");
}

// 旧版 new-api 会把完整用户对象放在 localStorage.user。仅接受正整数 id,
// 避免损坏/无关数据阻止新版鉴权兜底。

function wait(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}
function taggedError(message, kind) {
  var error = new Error(message);
  error.kind = kind;
  return error;
}
function responseMessage(json, fallback) {
  var message = json && (json.message || json.error);
  return message ? String(message) : fallback;
}

// new-api 甄别:/api/status 命中 >=2 个特征字段才认。

export { responseMessage, normOrigin, taggedError, wait };
