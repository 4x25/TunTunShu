import { useEffect, useState } from "react";
import {
  Button,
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
import { siteLabels, siteTypes, type SiteInfo, type SiteType, type KeyGroup } from "../../../shared/upstream";
import type { Row } from "./usePage";

export type Edit = {
  path: "sites" | "accounts" | "models" | "api-keys";
  accountId?: string;
  row?: Row;
  siteId?: string;
  quickEntry?: boolean;
  modelTarget?: string;
};

type SaveResult = { id?: string; warning?: string; updated?: boolean; taskId?: string };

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
  const [userId, setUserId] = useState(edit.row?.user_id ?? "");
  const [accessToken, setAccessToken] = useState("");
  const [error, setError] = useState("");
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

  useEffect(() => {
    if (!isAccount || !isOpen || edit.row || !edit.siteId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ site_type: SiteType; origin: string }>(`/sites/${edit.siteId}`, { signal })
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

  const canSave = !busy && (!isKey || !!selectedGroup) && (!isAccount || !!siteType);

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
          ? { name: name.trim() || null, origin, siteType, remark: remark || null }
          : edit.path === "accounts"
            ? {
                name: name.trim() || null,
                siteId: edit.siteId,
                siteOrigin: accountOrigin,
                ...(requiresUserId ? { userId: userId.trim() } : {}),
                ...(isSubAccount
                  ? { refreshToken: accessToken.trim() || undefined, quickEntry: edit.quickEntry }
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
    return handle(async () => {
      const path =
        edit.path === "sites" ? "/sites/probe-name" : `${endpoint}/probe-name`;
      const data = await api<Partial<SiteInfo>>(path, {
        method: "POST",
        body: JSON.stringify(
          edit.path === "sites"
            ? { origin }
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
          <Modal.Dialog className="max-w-md">
            <Modal.Header>
              <Modal.Heading>
                {edit.row ? "编辑" : "新建"}
                {entity}
              </Modal.Heading>
            </Modal.Header>
            <Form
              onSubmit={(event) => {
                event.preventDefault();
                void submit();
              }}
            >
              <Modal.Body className="grid gap-4">
                {edit.path === "sites" && (
                  <>
                    <TextField isRequired isDisabled={busy} value={origin} onChange={setOrigin}>
                      <Label>Origin</Label>
                      <InputGroup variant="secondary">
                        <InputGroup.Input className="min-w-0" type="url" placeholder="https://example.com" />
                        <InputGroup.Suffix className="shrink-0 px-1">
                          <Button type="button" size="sm" variant="ghost" isDisabled={!origin.trim() || busy}
                            onPress={() => void probe()}>自动识别</Button>
                        </InputGroup.Suffix>
                      </InputGroup>
                    </TextField>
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
                {edit.path === "sites" && (
                  <TextField value={remark} onChange={setRemark}>
                    <Label>备注</Label>
                    <Input variant="secondary" />
                  </TextField>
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
