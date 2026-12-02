import type { UpstreamUser } from "./types.ts";

interface Position {
  left: number;
  top: number;
}
interface DragState extends Position {
  id: number;
  startX: number;
  startY: number;
  moved: boolean;
}
type Mode = "hidden" | "idle" | "busy" | "active" | "failed";

// ── 小胶囊按钮:免登与快捷录入唯一的页面入口 ─────────────────────
// 状态机: hidden(未识别 new-api) / idle(快捷录入) / busy(进行中)
//         / active(免登中) / failed(免登失败)
var TTS_UPSTREAM_UI = (function () {
  let button: HTMLButtonElement | null = null;
  let bar: HTMLDivElement | null = null;
  let label: HTMLSpanElement | null = null;
  let mode: Mode = "hidden";
  var activeName = "";
  let exitHandler: (() => void) | null = null;
  let idleHandler: (() => void) | null = null;
  // 拖拽状态与位置持久化(当前标签页,存 sessionStorage)。
  var POS_KEY = "tts-capsule-pos";
  let dragState: DragState | null = null;
  var suppressClick = false;
  function hostNode() {
    return document.body || document.documentElement || null;
  }
  function clampNumber(value: number, min: number, max: number) {
    if (typeof value !== "number" || !isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
  }
  function viewportSize() {
    var el = document.documentElement;
    var width =
      typeof globalThis.innerWidth === "number" ? globalThis.innerWidth : 0;
    var height =
      typeof globalThis.innerHeight === "number" ? globalThis.innerHeight : 0;
    if (!width && el && el.clientWidth) width = el.clientWidth;
    if (!height && el && el.clientHeight) height = el.clientHeight;
    return {
      width: width,
      height: height,
    };
  }
  function setPosition(left: number, top: number) {
    if (!button) return;
    button.style.left = left + "px";
    button.style.top = top + "px";
    button.style.right = "auto";
    button.style.bottom = "auto";
  }

  // 把记录的 left/top 应用回胶囊;越界时向内收,保证按钮始终可见。
  // 没有记录(首次注入)时默认停在页面左下角。
  function applyPosition(pos: Position | null) {
    if (!button) return;
    if (!pos) {
      button.style.left = "20px";
      button.style.top = "auto";
      button.style.right = "auto";
      button.style.bottom = "20px";
      return;
    }
    var size = viewportSize();
    var width = button.offsetWidth || 0;
    var height = button.offsetHeight || 0;
    setPosition(
      clampNumber(pos.left, 0, Math.max(0, size.width - width)),
      clampNumber(pos.top, 0, Math.max(0, size.height - height)),
    );
  }
  function readStoredPosition(): Position | null {
    try {
      var raw = sessionStorage.getItem(POS_KEY);
      if (!raw) return null;
      var pos = JSON.parse(raw);
      if (
        pos &&
        typeof pos.left === "number" &&
        typeof pos.top === "number" &&
        isFinite(pos.left) &&
        isFinite(pos.top)
      )
        return pos;
    } catch {}
    return null;
  }
  function storePosition(left: number, top: number) {
    try {
      sessionStorage.setItem(
        POS_KEY,
        JSON.stringify({
          left: Math.round(left),
          top: Math.round(top),
        }),
      );
    } catch {}
  }
  function onPointerDown(event: PointerEvent) {
    if (!button || (event.button !== undefined && event.button !== 0)) return;
    var rect = button.getBoundingClientRect
      ? button.getBoundingClientRect()
      : {
          left: 0,
          top: 0,
        };
    dragState = {
      id: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top,
      moved: false,
    };
    // 指针捕获:拖到胶囊之外也能继续收到 pointermove/pointerup。
    if (event.pointerId != null && button.setPointerCapture) {
      try {
        button.setPointerCapture(event.pointerId);
      } catch {}
    }
  }
  function onPointerMove(event: PointerEvent) {
    if (!dragState) return;
    if (event.pointerId != null && event.pointerId !== dragState.id) return;
    var dx = event.clientX - dragState.startX;
    var dy = event.clientY - dragState.startY;
    // 阈值内视为点击,避免手抖把点击当成拖拽。
    if (!dragState.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
    dragState.moved = true;
    if (button) button.style.cursor = "grabbing";
    var size = viewportSize();
    var width = button ? button.offsetWidth || 0 : 0;
    var height = button ? button.offsetHeight || 0 : 0;
    setPosition(
      clampNumber(dragState.left + dx, 0, Math.max(0, size.width - width)),
      clampNumber(dragState.top + dy, 0, Math.max(0, size.height - height)),
    );
    if (event.preventDefault) event.preventDefault();
  }
  function onPointerUp(event: PointerEvent) {
    if (!dragState) return;
    if (event.pointerId != null && event.pointerId !== dragState.id) return;
    var moved = dragState.moved;
    dragState = null;
    if (button) button.style.cursor = "pointer";
    if (event.pointerId != null && button && button.releasePointerCapture) {
      try {
        button.releasePointerCapture(event.pointerId);
      } catch {}
    }
    if (!moved || !button) return;
    // 拖拽结束抑制随后的 click,避免误触录入/退出。
    suppressClick = true;
    setTimeout(function () {
      suppressClick = false;
    }, 0);
    if (button.getBoundingClientRect) {
      var rect = button.getBoundingClientRect();
      storePosition(rect.left, rect.top);
    }
  }
  function ensure() {
    const host = hostNode();
    if (button || !host) return;
    button = document.createElement("button");
    button.type = "button";
    button.title = "囤囤鼠脚本";
    button.style.cssText =
      "position:fixed;left:20px;bottom:20px;z-index:2147483647;" +
      "overflow:hidden;padding:10px 18px;border:none;border-radius:999px;" +
      "cursor:pointer;touch-action:none;user-select:none;-webkit-user-select:none;" +
      "color:#fff;font:600 13px/1 system-ui,-apple-system," +
      "sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.25);";
    bar = document.createElement("div");
    bar.style.cssText =
      "position:absolute;left:0;top:0;bottom:0;width:0;z-index:0;" +
      "background:rgba(255,255,255,.4);transition:width .3s ease;";
    label = document.createElement("span");
    label.style.cssText = "position:relative;z-index:1;";
    button.appendChild(bar);
    button.appendChild(label);
    button.addEventListener("click", onClick);
    button.addEventListener("pointerdown", onPointerDown);
    button.addEventListener("pointermove", onPointerMove);
    button.addEventListener("pointerup", onPointerUp);
    button.addEventListener("pointercancel", onPointerUp);
    host.appendChild(button);
    applyPosition(readStoredPosition());
    paint();
  }
  function paint() {
    ensure();
    if (!button || !label || !bar) return;
    if (mode === "hidden") {
      button.style.display = "none";
      return;
    }
    button.style.display = "";
    button.disabled = mode === "busy";
    if (mode === "idle") {
      label.textContent = "快捷录入";
      button.style.background = "#0a83c4";
      bar.style.width = "0%";
    } else if (mode === "active") {
      label.textContent = "免登中（" + activeName + "）";
      button.title =
        "囤囤鼠 PAT 免登 · " +
        activeName +
        (location.protocol === "http:" ? " · HTTP 明文传输" : "");
      button.style.background = "#16a34a";
      bar.style.width = "0%";
    } else if (mode === "failed") {
      label.textContent = "免登失败";
      button.style.background = "#dc2626";
      bar.style.width = "0%";
    } else {
      // busy: 文案与进度条由 progress() 接管。
      button.style.background = "#0a83c4";
    }
  }
  function onClick() {
    // 刚完成拖拽的 pointerup 会紧跟一次 click,这里直接吞掉。
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    if (mode === "active") {
      if (
        !confirm(
          "退出免登状态?退出后将以当前账号重新登录上游," +
            "Session、2FA、Passkey、Playground 等真实登录功能恢复可用。",
        )
      )
        return;
      var runExit = exitHandler;
      exitHandler = null;
      mode = "busy";
      if (label) label.textContent = "退出登录态…";
      if (bar) bar.style.width = "10%";
      if (button) {
        button.disabled = true;
        button.style.background = "#0a83c4";
      }
      if (runExit) runExit();
      return;
    }
    if (mode === "idle" && idleHandler) idleHandler();
  }
  return {
    // 免登 runtime 校验通过:展示「免登中(用户名)」,点击回调 exitLogin。
    activate: function (user: UpstreamUser, onExit: () => void) {
      activeName =
        user && user.username
          ? String(user.username)
          : String((user && user.id) || "");
      exitHandler = onExit || null;
      mode = "active";
      paint();
    },
    // 免登前置流程 / 快捷录入共用的分步进度。
    progress: function (text: string, pct: number) {
      mode = "busy";
      ensure();
      if (label) label.textContent = text;
      if (bar) bar.style.width = (Number(pct) || 0) + "%";
      if (button) {
        button.disabled = true;
        button.style.display = "";
        button.style.background = "#0a83c4";
      }
    },
    fail: function (text: string) {
      mode = "failed";
      ensure();
      if (label) label.textContent = "免登失败";
      if (button) {
        button.style.display = "";
        button.title = text ? String(text) : "囤囤鼠脚本";
      }
    },
    // 识别到 new-api 且未进入免登:展示「快捷录入」。仅免登(active)优先;
    // busy 既可能是免登前置,也可能是快捷录入自身,故允许 busy 转回 idle。
    showIdle: function () {
      if (mode === "active") return;
      mode = "idle";
      paint();
    },
    hide: function () {
      if (mode === "active" || mode === "busy") return;
      mode = "hidden";
      paint();
    },
    isActive: function () {
      return mode === "active";
    },
    // active 或 busy 时快捷录入必须让位(免登优先)。
    engaged: function () {
      return mode === "active" || mode === "busy";
    },
    idleClick: function (handler: () => void) {
      idleHandler = handler;
    },
  };
})();

// ── 安全验证弹窗:密码 / 2FA 动态码 / 设置密码 / 手动粘贴 ──────────
// opts.action(values) 返回 Promise:
//   {done:true, value} → 关闭弹窗并 resolve(value);
//   {error}            → 展示错误并保留弹窗(允许重试);
//   抛出的异常同样按错误展示。取消/关闭 → resolve(null)。

export { TTS_UPSTREAM_UI };
