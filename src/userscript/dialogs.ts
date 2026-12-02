import { errorMessage } from "./utils.ts";

export interface DialogValues {
  input: string;
  select: string;
}
type DialogResult = { done: true; value: string } | { error: string };
interface DialogOptions {
  title: string;
  desc?: string;
  note?: string;
  error?: string;
  submitText?: string;
  link?: { href: string; label: string };
  input?: { type: string; label: string; value?: string; placeholder?: string };
  select?: {
    label: string;
    options: { value: string; label: string }[];
  } | null;
  action?: (values: DialogValues) => DialogResult | Promise<DialogResult>;
}

// ── 安全验证弹窗:密码 / 2FA 动态码 / 设置密码 / 手动粘贴 ──────────
// opts.action(values) 返回 Promise:
//   {done:true, value} → 关闭弹窗并 resolve(value);
//   {error}            → 展示错误并保留弹窗(允许重试);
//   抛出的异常同样按错误展示。取消/关闭 → resolve(null)。
function ttsDialog(opts: DialogOptions): Promise<string | null> {
  return new Promise(function (resolve) {
    if (!document.body) {
      resolve(null);
      return;
    }
    var overlay = document.createElement("div");
    overlay.id = "tts-dialog";
    overlay.style.cssText =
      "position:fixed;inset:0;left:0;top:0;right:0;bottom:0;" +
      "z-index:2147483647;background:rgba(15,23,42,.55);" +
      "display:flex;align-items:center;justify-content:center;padding:16px;";
    var box = document.createElement("div");
    box.style.cssText =
      "width:100%;max-width:400px;max-height:86vh;overflow:auto;background:#fff;" +
      "color:#0f172a;border-radius:12px;padding:18px;" +
      "box-shadow:0 20px 50px rgba(0,0,0,.35);" +
      "font:13px/1.6 system-ui,-apple-system,sans-serif;text-align:left;";
    var title = document.createElement("div");
    title.textContent = opts.title || "安全验证";
    title.style.cssText = "font-size:15px;font-weight:700;margin-bottom:6px;";
    box.appendChild(title);
    if (opts.desc) {
      var desc = document.createElement("div");
      desc.textContent = String(opts.desc);
      desc.style.cssText =
        "color:#334155;margin-bottom:10px;white-space:pre-line;";
      box.appendChild(desc);
    }
    if (opts.link && opts.link.href) {
      var link = document.createElement("a");
      link.href = String(opts.link.href);
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = opts.link.label ? String(opts.link.label) : "打开链接";
      link.style.cssText =
        "display:inline-block;color:#0a83c4;margin-bottom:10px;";
      box.appendChild(link);
    }
    let select: HTMLSelectElement | null = null;
    if (opts.select && opts.select.options && opts.select.options.length > 1) {
      var selectLabel = document.createElement("div");
      selectLabel.textContent = opts.select.label
        ? String(opts.select.label)
        : "选择授权方式";
      selectLabel.style.cssText = "margin:6px 0 4px;color:#334155;";
      box.appendChild(selectLabel);
      select = document.createElement("select");
      select.id = "tts-dialog-select";
      select.style.cssText =
        "width:100%;box-sizing:border-box;padding:8px;border:1px solid #cbd5e1;" +
        "border-radius:8px;background:#fff;color:#0f172a;font:inherit;";
      for (var i = 0; i < opts.select.options.length; i++) {
        var option = document.createElement("option");
        option.value = String(opts.select.options[i].value);
        option.textContent = String(
          opts.select.options[i].label || opts.select.options[i].value,
        );
        select.appendChild(option);
      }
      box.appendChild(select);
    }
    let input: HTMLInputElement | null = null;
    if (opts.input) {
      var inputLabel = document.createElement("div");
      inputLabel.textContent = opts.input.label ? String(opts.input.label) : "";
      inputLabel.style.cssText = "margin:6px 0 4px;color:#334155;";
      box.appendChild(inputLabel);
      input = document.createElement("input");
      input.id = "tts-dialog-input";
      input.type = opts.input.type === "password" ? "password" : "text";
      input.value = opts.input.value != null ? String(opts.input.value) : "";
      if (opts.input.placeholder) {
        input.placeholder = String(opts.input.placeholder);
      }
      input.autocomplete = "off";
      input.style.cssText =
        "width:100%;box-sizing:border-box;padding:9px 10px;" +
        "border:1px solid #cbd5e1;border-radius:8px;background:#fff;" +
        "color:#0f172a;font:inherit;outline:none;";
      box.appendChild(input);
    }
    if (opts.note) {
      var note = document.createElement("div");
      note.textContent = String(opts.note);
      note.style.cssText =
        "margin-top:8px;color:#64748b;font-size:12px;white-space:pre-line;";
      box.appendChild(note);
    }
    var error = document.createElement("div");
    error.id = "tts-dialog-error";
    error.textContent = opts.error ? String(opts.error) : "";
    error.style.cssText =
      "margin-top:8px;color:#dc2626;font-size:12px;min-height:0;";
    box.appendChild(error);
    var actions = document.createElement("div");
    actions.style.cssText =
      "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;";
    var cancel = document.createElement("button");
    cancel.id = "tts-dialog-cancel";
    cancel.type = "button";
    cancel.textContent = "取消";
    cancel.style.cssText =
      "padding:8px 14px;border:1px solid #cbd5e1;border-radius:8px;" +
      "background:#fff;color:#334155;cursor:pointer;" +
      "font:600 13px/1 system-ui,-apple-system,sans-serif;";
    var submit = document.createElement("button");
    submit.id = "tts-dialog-submit";
    submit.type = "button";
    submit.textContent = opts.submitText ? String(opts.submitText) : "确定";
    submit.style.cssText =
      "padding:8px 14px;border:none;border-radius:8px;background:#0a83c4;" +
      "color:#fff;cursor:pointer;font:600 13px/1 system-ui,-apple-system,sans-serif;";
    actions.appendChild(cancel);
    actions.appendChild(submit);
    box.appendChild(actions);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    var busy = false;
    var settled = false;
    function close(value: string | null) {
      if (settled) return;
      settled = true;
      try {
        overlay.remove();
      } catch {
        if (overlay.parentNode && overlay.parentNode.removeChild) {
          overlay.parentNode.removeChild(overlay);
        }
      }
      resolve(value);
    }
    function setBusy(next: boolean) {
      busy = next;
      cancel.disabled = next;
      submit.disabled = next;
      submit.textContent = next
        ? "处理中…"
        : opts.submitText
          ? String(opts.submitText)
          : "确定";
    }
    function submitValues() {
      if (busy || settled) return;
      error.textContent = "";
      var values = {
        input: input ? String(input.value) : "",
        select: select ? String(select.value) : "",
      };
      setBusy(true);
      Promise.resolve()
        .then(function () {
          return opts.action
            ? opts.action(values)
            : {
                done: true,
                value: values.input,
              };
        })
        .then(
          function (result) {
            if (settled) return;
            if ("done" in result) {
              close(result.value != null ? result.value : values.input);
              return;
            }
            setBusy(false);
            if ("error" in result && result.error) {
              error.textContent = String(result.error);
              return;
            }
            close(values.input);
          },
          function (cause) {
            if (settled) return;
            setBusy(false);
            error.textContent = errorMessage(cause, "操作失败,请重试");
          },
        );
    }
    cancel.addEventListener("click", function () {
      if (!busy) close(null);
    });
    submit.addEventListener("click", submitValues);
    if (input) {
      input.addEventListener("keydown", function (event) {
        if (event && event.key === "Enter") submitValues();
      });
    }
  });
}

export { ttsDialog };
