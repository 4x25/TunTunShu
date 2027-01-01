import { useEffect, useRef, useState } from "react";
import { Button, Modal, Switch, TextArea } from "@heroui/react";
import { Editor, loader } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useTheme } from "../../hooks/useTheme";
import { checkinExample } from "../../../shared/checkin-example";
import declarations from "../../../shared/checkin-script.d.ts?raw";

loader.config({ paths: { vs: "https://g.alicdn.com/code/lib/monaco-editor/0.58.0/min/vs" } });

// Use the server's exact record types as globals in the standalone script.
const globals = declarations.replace(/^export /gm, "");

function ScriptEditor({ value, onChange, disabled, full, toggle }: {
  value: string; onChange: (value: string) => void; disabled: boolean; full: boolean; toggle: () => void;
}) {
  const { theme } = useTheme();
  const instance = useRef<editor.IStandaloneCodeEditor | null>(null);
  const [fallback, setFallback] = useState(false);
  const [diagnostic, setDiagnostic] = useState("");
  useEffect(() => {
    void loader.init().catch(() => setFallback(true));
  }, []);

  return <>
    <div className="flex flex-wrap items-center gap-1">
      <span className="mr-auto text-xs text-muted">TypeScript</span>
      <Button type="button" size="sm" variant="ghost" isDisabled={disabled || value === checkinExample}
        onPress={() => {
          if (!value.trim() || window.confirm("用 New API 示例覆盖当前签到脚本？")) onChange(checkinExample);
        }}>恢复示例</Button>
      {!fallback && <Button type="button" size="sm" variant="ghost" isDisabled={disabled}
        onPress={() => void instance.current?.getAction("editor.action.formatDocument")?.run()}>格式化</Button>}
      <Button type="button" size="sm" variant="secondary" onPress={toggle}>{full ? "退出全屏" : "全屏"}</Button>
    </div>
    <div className={`min-h-0 min-w-0 overflow-hidden rounded-xl border border-border ${full ? "flex-1" : "h-80"}`}>
      {fallback ? (
        <TextArea aria-label="签到脚本" className="h-full w-full resize-none font-mono text-sm" spellCheck={false}
          value={value} onChange={event => onChange(event.target.value)} disabled={disabled} />
      ) : (
        <Editor language="typescript" path="file:///checkin.ts" theme={theme === "dark" ? "vs-dark" : "vs"}
          value={value} onChange={next => onChange(next ?? "")} loading="正在加载 Monaco 编辑器…"
          beforeMount={monaco => {
            const { typescript: ts } = monaco as typeof import("monaco-editor");
            ts.typescriptDefaults.setCompilerOptions({ target: ts.ScriptTarget.ESNext, strict: true, noEmit: true });
            ts.typescriptDefaults.addExtraLib(globals, "file:///checkin-types.d.ts");
          }}
          onMount={editor => { instance.current = editor; }}
          onValidate={markers => {
            const first = markers.find(marker => marker.severity === 8);
            setDiagnostic(first ? `第 ${first.startLineNumber} 行：${first.message}` : "");
          }}
          options={{ ariaLabel: "签到脚本", readOnly: disabled, automaticLayout: true, minimap: { enabled: false },
            fontSize: 13, tabSize: 2, insertSpaces: true, scrollBeyondLastLine: false, wordWrap: "on",
            lineNumbersMinChars: 3, padding: { top: 10 }, fixedOverflowWidgets: true }} />
      )}
    </div>
    {fallback && <p className="text-xs text-warning">Monaco 加载失败，已切换到纯文本编辑。</p>}
    {(!value.trim() || diagnostic) && <p role="alert" className="break-words text-sm text-danger">
      {!value.trim() ? "请填写签到脚本" : diagnostic}
    </p>}
  </>;
}

export function CheckinEditor({ enabled, disabled, onEnabledChange, value, onChange }: {
  enabled: boolean; disabled: boolean; onEnabledChange: (enabled: boolean) => void;
  value?: string; onChange: (value: string) => void;
}) {
  const [full, setFull] = useState(false);
  const editor = enabled && value !== undefined && <ScriptEditor value={value} onChange={onChange}
    disabled={disabled} full={full} toggle={() => setFull(!full)} />;
  return (
    <section aria-label="自定义签到" className="mt-3 flex min-w-0 flex-col gap-2 border-t border-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">自定义签到</h4>
        <Switch aria-label="启用自定义签到" isSelected={enabled} isDisabled={disabled || value === undefined} onChange={onEnabledChange}>
          <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
        </Switch>
      </div>
      {value === undefined && <p role="status" className="text-sm text-muted">正在加载签到脚本…</p>}
      {enabled && <p className="text-xs text-muted">脚本直接在服务端运行，可读取账号令牌。请只使用可信代码。示例适用于 New API。</p>}
      {full ? (
        <Modal>
          <Modal.Backdrop isOpen onOpenChange={setFull}>
            <Modal.Container size="full">
              <Modal.Dialog className="flex flex-col gap-2">
                <Modal.Heading>自定义签到</Modal.Heading>
                {editor}
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      ) : editor}
    </section>
  );
}
