// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../lib/api";
import { ResourceDialog } from "./ResourceDialog";
import { validateDraft } from "./headerDraft";
import type { Row } from "./usePage";

vi.mock("../../lib/api", () => ({ api: vi.fn() }));

const origin = "https://site.example";
const row = { id: "42", origin, name: "Example", enabled: true, status: "healthy", site_type: "new_api" } as const;
const request = vi.mocked(api);
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("form button")]
  .find(node => node.textContent.trim() === name || node.getAttribute("aria-label") === name)!;
const click = (name: string) => act(async () => button(name).click());
const inputs = (name: string) => document.querySelectorAll<HTMLInputElement>(`form input[aria-label="${name}"]`);
const json = () => document.querySelector<HTMLTextAreaElement>('form textarea[aria-label="请求头 JSON"]')!;
const headerSwitch = () => document.querySelector<HTMLInputElement>('form input[role="switch"]')!;
const toggleHeaders = () => act(async () => headerSwitch().click());
const change = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

async function open(site?: Row) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const saved = vi.fn();
  await act(async () => root.render(createElement(ResourceDialog, {
    isOpen: true, edit: { path: "sites", row: site }, saved, close: vi.fn(), loadGroups: vi.fn(),
  })));
  return { saved, async close() {
    await act(async () => root.unmount());
    container.remove();
  } };
}

afterEach(() => {
  request.mockReset();
  vi.unstubAllGlobals();
});

it("creates a site directly from JSON and locks the draft while saving", async () => {
  let finish!: () => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ id: row.id }); }));
  const dialog = await open();
  try {
    await change(document.querySelector<HTMLInputElement>('form input[type="url"]')!, origin);
    expect(button("高级设置").getAttribute("aria-expanded")).toBe("false");
    await click("高级设置");
    expect(button("高级设置").getAttribute("aria-expanded")).toBe("true");
    expect(headerSwitch().checked).toBe(false);
    expect(document.querySelector('form section[aria-label="请求头覆盖"] p')).toBeNull();
    await toggleHeaders();
    await click("JSON");
    expect(json().value).toBe("{}");
    await change(json(), '{"X-Site":"new"}');
    await click("保存");
    expect(json().disabled).toBe(true);
    expect(headerSwitch().disabled).toBe(true);
    expect(request.mock.calls[0][0]).toBe("/sites");
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
      origin, requestHeaders: { "X-Site": "new" }, requestHeadersEnabled: true,
    });
    await act(async () => finish());
    expect(dialog.saved).toHaveBeenCalledExactlyOnceWith({ id: row.id });
  } finally {
    await dialog.close();
  }
});

it("uses the site list row immediately, edits both ways, and probes and saves the same draft", async () => {
  request.mockResolvedValueOnce({ siteType: "new_api", name: "Detected" })
    .mockResolvedValueOnce({ id: row.id });
  const dialog = await open({ ...row, request_headers: { "X-Site": "old" }, request_headers_enabled: true });
  try {
    expect(button("高级设置").getAttribute("aria-expanded")).toBe("false");
    expect(button("高级设置").textContent).toContain("请求头覆盖已启用");
    expect(button("保存").disabled).toBe(false);
    expect(button("自动识别").disabled).toBe(false);
    await click("高级设置");
    expect(request).not.toHaveBeenCalled();
    expect(headerSwitch().checked).toBe(true);
    expect(inputs("请求头值")[0].value).toBe("old");
    expect(button("JSON").compareDocumentPosition(button("添加请求头")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button("添加请求头").compareDocumentPosition(headerSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click("添加请求头");
    expect(document.activeElement).toBe(inputs("请求头名称")[1]);
    await change(inputs("请求头名称")[1], "x-site");
    expect(inputs("请求头名称")[1].getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('form [role="alert"]')?.textContent).toContain("重复");
    expect(button("保存").disabled).toBe(true);
    expect(button("自动识别").disabled).toBe(true);
    await change(inputs("请求头名称")[1], "User-Agent");
    await change(inputs("请求头值")[1], "custom-agent");
    await click("JSON");
    expect(JSON.parse(json().value)).toEqual({ "X-Site": "old", "User-Agent": "custom-agent" });
    expect(button("JSON").compareDocumentPosition(button("格式化 JSON")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(button("格式化 JSON").compareDocumentPosition(headerSwitch()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await change(json(), "{bad");
    await click("可视化");
    await click("高级设置");
    expect(button("高级设置").textContent).toContain("请求头配置有误");
    expect(button("保存").disabled).toBe(true);
    await click("高级设置");
    expect(json().value).toBe("{bad");
    expect(button("保存").disabled).toBe(true);
    expect(button("格式化 JSON").disabled).toBe(true);
    const requestHeaders = { "X-Site": "new", Authorization: "Bearer example" };
    await change(json(), JSON.stringify(requestHeaders));
    await click("格式化 JSON");
    expect(json().value).toBe(JSON.stringify(requestHeaders, null, 2));
    await click("可视化");
    expect([...inputs("请求头值")].map(input => input.value)).toEqual(Object.values(requestHeaders));
    await click("自动识别");
    await click("保存");
    expect(dialog.saved).toHaveBeenCalledExactlyOnceWith({ id: row.id });
    expect(request.mock.calls.map(([path, options]) => [path, options?.method, JSON.parse(String(options?.body))])).toEqual([
      ["/sites/probe-name", "POST", { origin, requestHeaders }],
      ["/sites/42", "PATCH", { origin, expectedOrigin: origin, name: "Detected", siteType: "new_api", remark: null,
        requestHeaders, requestHeadersEnabled: true }],
    ]);
  } finally {
    await dialog.close();
  }
});

it("keeps disabled headers across edits and collapsing without sending them for site detection", async () => {
  const headers = { Authorization: "Bearer example" };
  request.mockResolvedValueOnce({ name: "Detected" }).mockResolvedValueOnce({ id: row.id });
  const dialog = await open({ ...row, request_headers: headers, request_headers_enabled: false });
  try {
    await click("高级设置");
    expect(request).not.toHaveBeenCalled();
    expect(headerSwitch().checked).toBe(false);
    expect(inputs("请求头值")[0].value).toBe(headers.Authorization);
    await toggleHeaders();
    expect(document.querySelector("form")?.textContent).toContain("固定 Authorization");
    await change(inputs("请求头值")[0], "Bearer edited");
    await click("添加请求头");
    expect(button("自动识别").disabled).toBe(true);
    await toggleHeaders();
    expect(button("自动识别").disabled).toBe(false);
    expect(button("保存").disabled).toBe(true);
    await click("自动识别");
    await act(async () => document.querySelectorAll<HTMLButtonElement>('form [aria-label="删除请求头"]')[1].click());
    await click("高级设置");
    expect(button("高级设置").textContent).toContain("请求头覆盖已关闭");
    await click("保存");
    expect(request.mock.calls.map(([path, options]) => [path, JSON.parse(String(options?.body))])).toEqual([
      ["/sites/probe-name", { origin }],
      ["/sites/42", { origin, expectedOrigin: origin, name: "Detected", siteType: "new_api", remark: null,
        requestHeaders: { Authorization: "Bearer edited" }, requestHeadersEnabled: false }],
    ]);
  } finally {
    await dialog.close();
  }
});

it("requires confirmation before using saved headers at a new origin and can remove them instead", async () => {
  request.mockResolvedValue({ id: row.id });
  const dialog = await open({ ...row, request_headers: { Authorization: "Bearer example" }, request_headers_enabled: true });
  try {
    const url = document.querySelector<HTMLInputElement>('form input[type="url"]')!;
    await change(url, "https://new.example/path");
    expect(button("自动识别").disabled).toBe(true);
    expect(button("保存").disabled).toBe(true);
    await change(url, "\u00a0https://NEW.example:443/\u00a0");
    expect(document.querySelector("form")?.textContent).toContain("确认将高级设置中的请求头发送到新地址 https://new.example");
    expect(button("自动识别").disabled).toBe(true);
    expect(button("保存").disabled).toBe(true);
    await act(async () => document.querySelector<HTMLInputElement>('form input[type="checkbox"]')!.click());
    expect(button("自动识别").disabled).toBe(false);
    await change(url, "https://other.example");
    expect(button("保存").disabled).toBe(true);
    await click("高级设置");
    await toggleHeaders();
    expect(button("自动识别").disabled).toBe(false);
    await toggleHeaders();
    expect(button("自动识别").disabled).toBe(true);
    await click("删除请求头");
    await click("保存");
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({ origin: url.value, expectedOrigin: origin, requestHeaders: {} });
  } finally {
    await dialog.close();
  }
});

it("saves a name change without writing back unchanged headers from the list", async () => {
  request.mockResolvedValueOnce({ id: row.id });
  const dialog = await open({ ...row, request_headers: { "X-Site": "stored" }, request_headers_enabled: false });
  try {
    await change(document.querySelector<HTMLInputElement>('form input[type="text"]')!, "Renamed");
    await click("保存");
    expect(request).toHaveBeenCalledExactlyOnceWith("/sites/42", { method: "PATCH", body: expect.any(String) });
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
      origin, expectedOrigin: origin, name: "Renamed", siteType: "new_api", remark: null,
    });
  } finally {
    await dialog.close();
  }
});

it.each([false, true])("updates just the switch when the stored headers are unchanged (enabled=%s)", async enabled => {
  request.mockResolvedValueOnce({ id: row.id });
  const dialog = await open({ ...row, request_headers: { "X-Site": "stored" }, request_headers_enabled: enabled });
  try {
    await click("高级设置");
    await toggleHeaders();
    await click("保存");
    expect(request).toHaveBeenCalledExactlyOnceWith("/sites/42", { method: "PATCH", body: expect.any(String) });
    const body = JSON.parse(String(request.mock.calls[0][1]?.body));
    expect(body.requestHeadersEnabled).toBe(!enabled);
    expect(body).not.toHaveProperty("requestHeaders");
  } finally {
    await dialog.close();
  }
});

it.each<Row>([
  row,
  { ...row, request_headers: {} },
  { ...row, request_headers: { "bad name": "value" }, request_headers_enabled: false },
])("blocks saving or probing invalid site header settings (case %#)", async site => {
  const dialog = await open(site);
  try {
    expect(document.querySelector('form [role="alert"]')?.textContent).toContain("站点请求头配置无效");
    expect(button("保存").disabled).toBe(true);
    expect(button("自动识别").disabled).toBe(true);
    await act(async () => document.querySelector("form")!.requestSubmit());
    expect(request).not.toHaveBeenCalled();
    expect(dialog.saved).not.toHaveBeenCalled();
  } finally {
    await dialog.close();
  }
});

it("accepts escaped strings and special property names and rejects malformed, duplicate or unsendable headers", () => {
  const headers = { ["__proto__"]: "safe", constructor: 'a "quote" and \\ slash', "X-Empty": "" };
  expect(validateDraft(JSON.stringify(headers)).headers).toEqual(headers);
  expect(validateDraft("{}").headers).toEqual({});
  for (const draft of ["  ", "null", "[]", "{", '{"A":2}', '{"a":"1","A":"2"}', '{"A":"1","\\u0041":"2"}',
    '{"bad name":""}', '{"X":"a\\nb"}', '{"X":"\\u0000"}', '{"X":"中文"}']) {
    expect(validateDraft(draft).error, draft).toBeTruthy();
  }
});
