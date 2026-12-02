import { napi } from "./auth.js";

// 确保该用户在 new-api 下至少有 1 个 APIKey;没有则按可用分组各建一个无限额度 DEFAULT 密钥。
// 尽力而为:任何环节失败只 console.warn,不抛错(不阻断账号保存)。
function ensureApiKeys(auth) {
  return napi("GET", "/api/token/?p=1&page_size=10", auth)
    .then(function (j) {
      var data = j && j.data;
      var total =
        data && typeof data.total === "number"
          ? data.total
          : data && Array.isArray(data.items)
            ? data.items.length
            : 0;
      if (total >= 1) return; // 已有现成密钥 → 走正常逻辑,不创建
      // 无密钥:取可用分组,逐个创建。
      return napi("GET", "/api/user/self/groups", auth).then(function (g) {
        var groups =
          g && g.data && typeof g.data === "object" ? Object.keys(g.data) : [];
        if (!groups.length) groups = [""]; // 无分组信息时退回默认空分组(用用户默认分组)
        // 串行创建,便于逐个容错。
        return groups.reduce(function (p, name) {
          return p.then(function () {
            return napi("POST", "/api/token/", auth, {
              name: ("DEFAULT - " + (name || "default")).slice(0, 50),
              // new-api 名称上限 50
              unlimited_quota: true,
              // 无限额度
              remain_quota: 0,
              // 无限时忽略
              expired_time: -1,
              // 永不过期:0 会被 new-api 当作已过期
              group: name,
            }).then(function (res) {
              if (!res || !res.success) {
                console.warn(
                  "[囤囤鼠] 创建密钥失败:" + name,
                  res && res.message,
                );
              }
            });
          });
        }, Promise.resolve());
      });
    })
    .catch(function (e) {
      console.warn("[囤囤鼠] 检查/创建密钥失败", e);
    });
}

// 校验囤囤鼠响应:优先把后端的 error/message 透出到 toast。

export { ensureApiKeys };
