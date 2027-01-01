import { lazy, Suspense, useEffect, useState } from "react";
import {
  Button,
  Checkbox,
  Accordion,
  Form,
  Input,
  InputGroup,
  Label,
  ListBox,
  Modal,
  Select,
  TextField,
} from "@heroui/react";
import { api } from "../../lib/api";
import { defaultKeyName, isScopedAccessToken } from "../../../shared/newapi.ts";
import { parseSiteOrigin, siteLabels, siteTypes, type SiteInfo, type SiteType, type KeyGroup } from "../../../shared/upstream";
import { validateRequestHeaders } from "../../../shared/request-headers";
import { checkinExample } from "../../../shared/checkin-example";
import { headerRows, validateDraft, type HeaderDraft } from "./headerDraft";
import { RequestHeaderEditor } from "./RequestHeaderEditor";
import type { Row } from "./usePage";

const CheckinEditor = lazy(() => import("./CheckinEditor").then(module => ({ default: module.CheckinEditor })));

export type Edit = {
  path: "sites" | "accounts" | "models" | "api-keys";
  accountId?: string;
  row?: Row;
  siteId?: string;
  quickEntry?: boolean;
  modelTarget?: string;
};

type SaveResult = { id?: string; warning?: string; updated?: boolean };

export function ResourceDialog({
  edit,
  isOpen,
  loadGroups,
  close,
  saved,
}: {
  edit: Edit;
  isOpen: boolean;
  loadGroups: (accountId: string) => Promise<KeyGroup[]>;
  close: () => void;
  saved: (result: SaveResult) => void;
}) {
  const [name, setName] = useState(edit.row?.name ?? "");
  const [origin, setOrigin] = useState(edit.row?.origin ?? "");
  const [siteType, setSiteType] = useState<SiteType | undefined>(
    edit.row?.site_type ?? (edit.path === "sites" ? "new_api" : undefined),
  );
  const [accountOrigin, setAccountOrigin] = useState(edit.row?.site_origin);
  const [remark, setRemark] = useState(edit.row?.remark ?? "");
  const isSite = edit.path === "sites";
  const [headerDraft, setHeaderDraft] = useState<HeaderDraft | null>(() => {
    if (!isSite || !edit.row) return [];
    const { headers } = validateRequestHeaders(edit.row.request_headers);
    return headers && typeof edit.row.request_headers_enabled === "boolean" ? headerRows(headers) : null;
  });
  const [requestHeadersEnabled, setRequestHeadersEnabled] = useState(edit.row?.request_headers_enabled === true);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [checkinEnabled, setCheckinEnabled] = useState(edit.row?.custom_checkin_enabled === true);
  const [savedScript, setSavedScript] = useState(edit.row?.has_custom_checkin_script ? undefined : "");
  const [script, setScript] = useState(savedScript);
  const emptyScript = checkinEnabled && script !== undefined && !script.trim();
  const [confirmedOrigin, setConfirmedOrigin] = useState<string>();
  const headerValidation = isSite && headerDraft !== null ? validateDraft(headerDraft) : undefined;
  const requestHeaders = headerValidation?.headers;
  const hasHeaders = requestHeaders && Object.keys(requestHeaders).length > 0;
  const siteOrigin = isSite ? parseSiteOrigin(origin) : undefined;
  const changedOrigin = edit.row && siteOrigin !== edit.row.origin && requestHeadersEnabled && hasHeaders
    ? siteOrigin : undefined;
  const [userId, setUserId] = useState(edit.row?.user_id ?? "");
  const [accessToken, setAccessToken] = useState("");
  const [error, setError] = useState(headerDraft === null ? "站点请求头配置无效，请刷新后重试" : "");
  const [busy, setBusy] = useState(false);
  const endpoint = `/${edit.path}${edit.row ? `/${edit.row.id}` : ""}`;
  const isKey = edit.path === "api-keys";
  const [groups, setGroups] = useState<KeyGroup[]>();
  const [group, setGroup] = useState("");
  const accountId = edit.row?.account_id ?? edit.accountId;
  const selectedGroup = groups?.find(item => item.id === group);
  const isAccount = edit.path === "accounts";
  const isSubAccount = isAccount && siteType === "sub2api";
  const entity = { sites: "站点", accounts: "账号", models: "统一模型", "api-keys": "API Key" }[
    edit.path
  ];
  const requiresUserId =
    isAccount && siteType === "new_api" &&
    accessToken.trim() !== "" &&
    !isScopedAccessToken(accessToken);

  function headersPayload() {
    if (!requestHeaders) throw new Error("请检查站点请求头配置");
    // A new entry may resolve to an existing site. Only an explicit edit can clear its headers.
    if (!edit.row && !hasHeaders) return requestHeadersEnabled ? { requestHeadersEnabled } : {};
    // Keep newer server-side values when only the switch or other site fields changed.
    if (
      edit.row && siteOrigin === edit.row.origin &&
      JSON.stringify(requestHeaders) === JSON.stringify(edit.row.request_headers)
    ) {
      return requestHeadersEnabled === edit.row.request_headers_enabled ? {} : { requestHeadersEnabled };
    }
    return { requestHeaders, requestHeadersEnabled };
  }

  useEffect(() => {
    if (!isSite || !advancedOpen || savedScript !== undefined || !isOpen) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ custom_checkin_script: string; custom_checkin_enabled: boolean }>(endpoint, { signal })
      .then(site => {
        if (signal.aborted) return;
        if (site.custom_checkin_enabled !== !!edit.row?.custom_checkin_enabled || typeof site.custom_checkin_script !== "string")
          throw new Error("站点配置已变更，请刷新后重试");
        setSavedScript(site.custom_checkin_script);
        setScript(site.custom_checkin_script);
      })
      .catch(cause => {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : "加载签到脚本失败");
      });
    return () => controller.abort();
  }, [isSite, isOpen, advancedOpen, savedScript, endpoint, edit.row]);

  useEffect(() => {
    if (!isAccount || !isOpen || edit.row || !edit.siteId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ site_type: SiteType; origin: string }>(`/sites/${edit.siteId}?summary=true`, { signal })
      .then(site => {
        if (signal.aborted) return;
        if (edit.quickEntry && site.site_type !== "sub2api") throw new Error("站点类型已变更");
        setSiteType(site.site_type);
        setAccountOrigin(site.origin);
      })
      .catch(cause => {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : "加载站点失败");
      });
    return () => controller.abort();
  }, [isAccount, isOpen, edit.row, edit.siteId, edit.quickEntry]);

  useEffect(() => {
    if (!isKey || !isOpen || !accountId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all([
      loadGroups(accountId),
      edit.row ? api<{ name: string; group: string }>(endpoint, { signal }) : null,
    ]).then(([available, current]) => {
      if (signal.aborted) return;
      setGroups(available);
      if (current) {
        const selected = available.find(item => item.id === current.group);
        setName(selected && current.name === defaultKeyName(selected.name) ? "" : current.name);
        if (selected) setGroup(selected.id);
      }
      if (!available.length) setError("该账号暂无可用分组");
    }).catch((cause) => {
      if (signal.aborted) return;
      setGroups([]);
      setError(cause instanceof Error ? cause.message : "加载 API Key 配置失败");
    });
    return () => controller.abort();
  }, [accountId, edit.row, endpoint, isKey, isOpen, loadGroups]);

  const canProbe = !busy && (!isAccount || !!siteType) && (!isSite || (
    !!siteOrigin && headerDraft !== null && (!requestHeadersEnabled || !!requestHeaders) &&
    (!changedOrigin || confirmedOrigin === changedOrigin)
  ));
  const canSave = canProbe && (!isKey || !!selectedGroup) && (!isSite || (!!requestHeaders && !emptyScript));

  async function handle(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    if (!canSave) return;
    return handle(async () => {
      const body =
        edit.path === "sites"
          ? {
              name: name.trim() || null,
              origin: siteOrigin,
              expectedOrigin: edit.row?.origin,
              siteType,
              remark: remark || null,
              ...headersPayload(),
              customCheckinEnabled: checkinEnabled !== !!edit.row?.custom_checkin_enabled ? checkinEnabled : undefined,
              customCheckinScript: script !== savedScript && (edit.row || checkinEnabled) ? script : undefined,
            }
          : edit.path === "accounts"
            ? {
                name: name.trim() || null,
                siteId: edit.siteId,
                siteOrigin: accountOrigin,
                ...(requiresUserId ? { userId: userId.trim() } : {}),
                ...(isSubAccount
                  ? { refreshToken: accessToken.trim() || undefined }
                  : { accessToken: accessToken.trim() || undefined }),
              }
            : isKey
              ? { name: name.trim(), group, accountId: edit.row ? undefined : accountId }
              : { name };
      const destination = edit.modelTarget
        ? `/upstream-models/${edit.modelTarget}/create-mapping`
        : endpoint;
      const data = await api<SaveResult>(destination, {
        method: edit.row ? "PATCH" : "POST",
        body: JSON.stringify(body),
      });
      saved(data);
    });
  }

  function probe() {
    if (!canProbe) return;
    return handle(async () => {
      const path =
        edit.path === "sites" ? "/sites/probe-name" : `${endpoint}/probe-name`;
      const data = await api<Partial<SiteInfo>>(path, {
        method: "POST",
        body: JSON.stringify(
          edit.path === "sites"
            ? { origin: siteOrigin, requestHeaders: requestHeadersEnabled ? requestHeaders : undefined }
            : {
                siteId: edit.siteId,
                ...(requiresUserId ? { userId: userId.trim() } : {}),
                accessToken: accessToken || undefined,
              },
        ),
      });
      if (data.siteType) setSiteType(data.siteType);
      if (!data.name) throw new Error("上游未返回名称");
      setName(data.name);
    });
  }

  return (
    <Modal>
      <Modal.Backdrop
        isOpen={isOpen}
        onOpenChange={(open) => {
          if (!open && !busy) close();
        }}
        isDismissable={!busy}
        isKeyboardDismissDisabled={busy}
      >
        <Modal.Container>
          <Modal.Dialog className={isSite ? "max-w-2xl" : "max-w-md"}>
            <Modal.Header>
              <Modal.Heading>
                {edit.row ? "编辑" : "新建"}
                {entity}
              </Modal.Heading>
            </Modal.Header>
            <Form
              className={isSite ? "mt-3 flex min-h-0 flex-col gap-4" : undefined}
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Modal.Body className="grid grid-cols-1 gap-4">
                {isSite && (
                  <>
                    <TextField isRequired isDisabled={busy} value={origin} onChange={value => {
                      setOrigin(value);
                      setConfirmedOrigin(undefined);
                    }}>
                      <Label>Origin</Label>
                      <InputGroup variant="secondary">
                        <InputGroup.Input className="min-w-0" type="url" placeholder="https://example.com" />
                        <InputGroup.Suffix className="shrink-0 px-1">
                          <Button type="button" size="sm" variant="ghost" isDisabled={!canProbe}
                            onPress={() => void probe()}>自动识别</Button>
                        </InputGroup.Suffix>
                      </InputGroup>
                      {origin && !siteOrigin && <span className="text-sm text-danger">请填写 HTTP(S) 地址，仅包含协议、主机和端口</span>}
                    </TextField>
                    {changedOrigin && (
                      <Checkbox isSelected={confirmedOrigin === changedOrigin} isDisabled={busy}
                        onChange={selected => setConfirmedOrigin(selected ? changedOrigin : undefined)}>
                        <Checkbox.Content>
                          <Checkbox.Control><Checkbox.Indicator /></Checkbox.Control>
                          <span className="text-sm [overflow-wrap:anywhere]">确认将高级设置中的请求头发送到新地址 {changedOrigin}</span>
                        </Checkbox.Content>
                      </Checkbox>
                    )}
                    <Select isRequired isDisabled={busy} value={siteType}
                      onChange={value => setSiteType(siteTypes.find(type => type === value))}>
                      <Label>站点类型</Label>
                      <Select.Trigger><Select.Value /><Select.Indicator /></Select.Trigger>
                      <Select.Popover>
                        <ListBox>
                          {siteTypes.map(type => (
                            <ListBox.Item key={type} id={type} textValue={siteLabels[type]}>
                              {siteLabels[type]}<ListBox.ItemIndicator />
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </Select.Popover>
                    </Select>
                  </>
                )}
                {isAccount && !siteType && !error && <p role="status">正在加载站点…</p>}
                {isAccount && siteType && (
                  <>
                    {accountOrigin && <p className="text-sm text-muted [overflow-wrap:anywhere]">{siteLabels[siteType]} · {accountOrigin}</p>}
                    <TextField
                      isRequired={!edit.row}
                      isDisabled={busy}
                      value={accessToken}
                      onChange={setAccessToken}
                    >
                      <Label>{isSubAccount ? "Refresh Token" : "访问令牌"}</Label>
                      <Input
                        variant="secondary"
                        type="password"
                        placeholder={edit.row ? "留空保留现有令牌" : undefined}
                        autoComplete="off"
                      />
                    </TextField>
                    {requiresUserId && (
                      <TextField
                        isRequired
                        value={userId}
                        onChange={setUserId}
                      >
                        <Label>用户 ID</Label>
                        <Input variant="secondary" inputMode="numeric" />
                      </TextField>
                    )}
                  </>
                )}
                <TextField
                  isRequired={edit.path === "models"}
                  isDisabled={busy || (isKey && !groups?.length) || (isAccount && !siteType)}
                  value={name}
                  onChange={setName}
                >
                  <Label>名称</Label>
                  {!isAccount || !siteType || (isSubAccount && (!edit.row || !!accessToken.trim())) ? (
                    <Input variant="secondary" placeholder={isKey
                      ? selectedGroup ? defaultKeyName(selectedGroup.name) : "留空按分组自动生成"
                      : isSubAccount && !edit.row ? "留空时保存后自动获取" : undefined} />
                  ) : (
                    <InputGroup variant="secondary">
                      <InputGroup.Input className="min-w-0" />
                      <InputGroup.Suffix className="shrink-0 px-1">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          isDisabled={busy}
                          onPress={() => void probe()}
                        >
                          自动获取
                        </Button>
                      </InputGroup.Suffix>
                    </InputGroup>
                  )}
                </TextField>
                {isKey && (
                  <Select
                    isRequired
                    isDisabled={!groups?.length || busy}
                    value={group || null}
                    onChange={(value) => setGroup(String(value ?? ""))}
                    placeholder={groups ? "请选择分组" : "正在加载分组…"}
                  >
                    <Label>分组</Label>
                    <Select.Trigger>
                      <Select.Value />
                      <Select.Indicator />
                    </Select.Trigger>
                    <Select.Popover>
                      <ListBox>
                        {groups?.map(({ id, name }) => (
                          <ListBox.Item key={id} id={id} textValue={name}>
                            {name}<ListBox.ItemIndicator />
                          </ListBox.Item>
                        ))}
                      </ListBox>
                    </Select.Popover>
                  </Select>
                )}
                {isSite && (
                  <>
                    <TextField isDisabled={busy} value={remark} onChange={setRemark}>
                      <Label>备注</Label>
                      <Input variant="secondary" />
                    </TextField>
                    <Accordion hideSeparator className="min-w-0 overflow-hidden rounded-2xl border border-border"
                      onExpandedChange={keys => setAdvancedOpen(keys.has("advanced-settings"))}>
                      <Accordion.Item id="advanced-settings">
                        <Accordion.Heading>
                          <Accordion.Trigger aria-label="高级设置"
                            className="group w-full justify-start rounded-2xl px-3 font-medium">
                            高级设置
                            <span className="ml-auto flex flex-wrap justify-end gap-x-2 text-xs font-normal group-aria-expanded:invisible">
                              {headerValidation?.error ? (
                                <span className="text-danger">请求头配置有误</span>
                              ) : requestHeadersEnabled ? (
                                <span className="text-accent">请求头覆盖已启用</span>
                              ) : hasHeaders && <span className="text-muted">请求头覆盖已关闭</span>}
                              {emptyScript ? <span className="text-danger">签到脚本为空</span>
                                : checkinEnabled && <span className="text-accent">自定义签到已启用</span>}
                            </span>
                            <Accordion.Indicator className="ms-0 text-muted" />
                          </Accordion.Trigger>
                        </Accordion.Heading>
                        <Accordion.Panel>
                          <Accordion.Body className="px-1 pb-1">
                            {headerDraft !== null && headerValidation && (
                              <RequestHeaderEditor draft={headerDraft} validation={headerValidation} disabled={busy}
                                enabled={requestHeadersEnabled} onEnabledChange={setRequestHeadersEnabled} onChange={setHeaderDraft} />
                            )}
                            {advancedOpen && <Suspense fallback={<p className="mt-3 text-sm text-muted">正在加载签到编辑器…</p>}>
                              <CheckinEditor enabled={checkinEnabled} disabled={busy}
                                value={script} onChange={setScript} onEnabledChange={enabled => {
                                  if (enabled && script === "") setScript(checkinExample);
                                  setCheckinEnabled(enabled);
                                }} />
                            </Suspense>}
                          </Accordion.Body>
                        </Accordion.Panel>
                      </Accordion.Item>
                    </Accordion>
                  </>
                )}
                {error && (
                  <p role="alert" className="text-danger">
                    {error}
                  </p>
                )}
              </Modal.Body>
              <Modal.Footer>
                <Button variant="ghost" isDisabled={busy} onPress={close}>
                  取消
                </Button>
                <Button type="submit" isDisabled={!canSave}>
                  {busy ? "处理中…" : "保存"}
                </Button>
              </Modal.Footer>
            </Form>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
