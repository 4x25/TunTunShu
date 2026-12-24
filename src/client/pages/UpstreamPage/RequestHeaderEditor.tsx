import { useId } from "react";
import { CurlyBrackets, Plus, TrashBin } from "@gravity-ui/icons";
import { Button, Input, Switch, TextArea, ToggleButton, ToggleButtonGroup } from "@heroui/react";
import type { HeaderValidation } from "../../../shared/request-headers";
import { headerRows, type HeaderDraft } from "./headerDraft";

export function RequestHeaderEditor({ draft, validation, disabled, enabled, onEnabledChange, onChange }: {
  draft: HeaderDraft;
  validation: HeaderValidation;
  disabled: boolean;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onChange: (next: HeaderDraft) => void;
}) {
  const errorId = useId();
  const json = typeof draft === "string";
  const { headers, error } = validation;
  const overridesAuth = headers && Object.keys(headers).some(name => name.toLowerCase() === "authorization");
  const format = () => {
    if (headers) onChange(JSON.stringify(headers, null, 2));
  };

  return (
    <section aria-label="请求头覆盖" className="@container grid min-w-0 grid-cols-1 gap-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium text-foreground">请求头覆盖</h4>
        <div className="flex items-center gap-1 max-sm:w-full max-sm:justify-between sm:gap-3">
          <ToggleButtonGroup
            aria-label="请求头编辑模式" size="sm" selectionMode="single" disallowEmptySelection
            isDisabled={disabled || !headers} selectedKeys={[json ? "json" : "visual"]}
            onSelectionChange={keys => {
              if (!headers) return;
              if (keys.has("json")) format();
              else if (keys.has("visual")) onChange(headerRows(headers));
            }}
          >
            <ToggleButton id="visual" className="max-sm:px-2">可视化</ToggleButton>
            <ToggleButton id="json" className="max-sm:px-2">JSON</ToggleButton>
          </ToggleButtonGroup>
          {json ? (
            <Button type="button" aria-label="格式化 JSON" size="sm" variant="ghost" className="px-2"
              isDisabled={disabled || !headers} onPress={format}>
              <CurlyBrackets className="@min-[16rem]:hidden" /> <span className="@max-[16rem]:hidden">格式化 JSON</span>
            </Button>
          ) : (
            <Button type="button" aria-label="添加请求头" size="sm" variant="ghost" className="px-2" isDisabled={disabled}
              onPress={() => onChange([...draft, { id: (draft.at(-1)?.id ?? -1) + 1, name: "", value: "", autoFocus: true }])}>
              <Plus className="@min-[16rem]:@max-[17rem]:hidden" /> <span className="@max-[16rem]:hidden">添加请求头</span>
            </Button>
          )}
          <Switch aria-label="启用请求头覆盖" isSelected={enabled} isDisabled={disabled} onChange={onEnabledChange}>
            <Switch.Content>
              <Switch.Control><Switch.Thumb /></Switch.Control>
            </Switch.Content>
          </Switch>
        </div>
      </div>
      {enabled && <p className="text-xs text-muted">对发往此站点的请求生效，同名请求头会覆盖自动生成的值，包括鉴权信息。</p>}
      {enabled && overridesAuth && (
        <p className="text-xs text-warning">固定 Authorization 会替代各账号和 Key 的鉴权头。录入账号时若无法核对令牌归属，请先关闭请求头覆盖。</p>
      )}
      {json ? (
        <>
          <TextArea
            aria-label="请求头 JSON" variant="secondary" rows={6} className="w-full resize-y font-mono text-sm"
            autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled}
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
            value={draft} onChange={event => onChange(event.target.value)}
          />
          <span className="text-xs text-muted">{`示例：{"X-Request-Source": "admin"}`}</span>
          {error && <p role="alert" id={errorId} className="break-all text-sm text-danger">{error}</p>}
        </>
      ) : (
        <>
          {!draft.length && <p className="py-1 text-sm">暂无覆盖请求头</p>}
          {draft.map((row, index) => {
            const invalid = !headers && validation.index === index ? validation.field : undefined;
            const update = (change: { name?: string; value?: string }) => {
              onChange(draft.map(item => item === row ? { ...item, ...change } : item));
            };
            return (
              <div key={row.id} role="group" aria-label={`第 ${index + 1} 个请求头`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]">
                <Input
                  aria-label="请求头名称" placeholder="请求头名称" variant="secondary" className="min-w-0 font-mono"
                  autoComplete="off" autoCapitalize="none" spellCheck={false} autoFocus={row.autoFocus} disabled={disabled}
                  aria-invalid={invalid === "name"} aria-describedby={invalid === "name" ? errorId : undefined}
                  value={row.name} onChange={event => update({ name: event.target.value })}
                />
                <Input
                  aria-label="请求头值" placeholder="请求头值" variant="secondary" className="min-w-0 max-sm:col-start-1"
                  autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={disabled}
                  aria-invalid={invalid === "value"} aria-describedby={invalid === "value" ? errorId : undefined}
                  value={row.value} onChange={event => update({ value: event.target.value })}
                />
                <Button type="button" aria-label="删除请求头" isIconOnly variant="ghost" isDisabled={disabled}
                  className="max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1"
                  onPress={() => onChange(draft.filter(item => item !== row))}>
                  <TrashBin />
                </Button>
                {invalid && <p role="alert" id={errorId} className="col-span-full break-all text-sm text-danger">{error}</p>}
              </div>
            );
          })}
        </>
      )}
    </section>
  );
}
