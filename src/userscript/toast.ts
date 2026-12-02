function toast(msg: string, ok: boolean) {
  var t = document.createElement("div");
  t.textContent = msg;
  t.style.cssText =
    "position:fixed;left:50%;bottom:84px;transform:translateX(-50%);" +
    "z-index:2147483647;padding:10px 16px;border-radius:8px;color:#fff;" +
    "font:13px/1.4 system-ui,-apple-system,sans-serif;max-width:80vw;" +
    "box-shadow:0 4px 16px rgba(0,0,0,.25);background:" +
    (ok ? "#16a34a" : "#dc2626") +
    ";";
  document.body.appendChild(t);
  setTimeout(function () {
    t.remove();
  }, 4200);
}

// 跨域调囤囤鼠 API:带 Bearer 鉴权,Promise 化返回 {status, json}。

export { toast };
