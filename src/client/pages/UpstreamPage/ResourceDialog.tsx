import { useState } from "react";
import {
  Button,
  Form,
  Input,
  InputGroup,
  Label,
  Modal,
  TextField,
} from "@heroui/react";
import { api } from "../../lib/api";
import { isScopedAccessToken } from "../../../shared/newapi.ts";
import type { Row } from "./usePage";

export type Edit = {
  path: "sites" | "accounts" | "models";
  row?: Row;
  siteId?: string;
  modelTarget?: string;
};

export function ResourceDialog({
  edit,
  isOpen,
  close,
  saved,
}: {
  edit: Edit;
  isOpen: boolean;
  close: () => void;
  saved: (id: string) => void;
}) {
  const [name, setName] = useState(edit.row?.name ?? "");
  const [origin, setOrigin] = useState(edit.row?.origin ?? "");
  const [remark, setRemark] = useState(edit.row?.remark ?? "");
  const [userId, setUserId] = useState(edit.row?.user_id ?? "");
  const [accessToken, setAccessToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const endpoint = `/${edit.path}${edit.row ? `/${edit.row.id}` : ""}`;
  const entity = { sites: "站点", accounts: "账号", models: "统一模型" }[
    edit.path
  ];
  const requiresUserId =
    edit.path === "accounts" &&
    accessToken.trim() !== "" &&
    !isScopedAccessToken(accessToken);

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
    return handle(async () => {
      const body =
        edit.path === "sites"
          ? { name: name.trim() || null, origin, remark: remark || null }
          : edit.path === "accounts"
            ? {
                name: name.trim() || null,
                siteId: edit.siteId,
                ...(requiresUserId ? { userId: userId.trim() } : {}),
                accessToken: accessToken || undefined,
              }
            : { name };
      const destination = edit.modelTarget
        ? `/upstream-models/${edit.modelTarget}/create-mapping`
        : endpoint;
      const data = await api<{ id: string }>(destination, {
        method: edit.row ? "PATCH" : "POST",
        body: JSON.stringify(body),
      });
      saved(data.id);
    });
  }

  function probe() {
    return handle(async () => {
      const path =
        edit.path === "sites" ? "/sites/probe-name" : `${endpoint}/probe-name`;
      const data = await api<{ name: string | null }>(path, {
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
                  <TextField isRequired value={origin} onChange={setOrigin}>
                    <Label>Origin</Label>
                    <Input
                      variant="secondary"
                      type="url"
                      placeholder="https://example.com"
                    />
                  </TextField>
                )}
                {edit.path === "accounts" && (
                  <>
                    <TextField
                      isRequired={!edit.row}
                      value={accessToken}
                      onChange={setAccessToken}
                    >
                      <Label>访问令牌</Label>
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
                  value={name}
                  onChange={setName}
                >
                  <Label>名称</Label>
                  {edit.path === "models" ? (
                    <Input variant="secondary" />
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
                <Button type="submit" isDisabled={busy}>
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
