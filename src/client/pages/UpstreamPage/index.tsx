import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  AlertDialog,
  Button,
  ButtonGroup,
  Chip,
  type ChipProps,
  ComboBox,
  Dropdown,
  InputGroup,
  ListBox,
  Modal,
  SearchField,
  Skeleton,
  Spinner,
  Surface,
  Switch,
  Tooltip,
  toast,
  Toast,
} from "@heroui/react";
import {
  ArrowDownToLine,
  ArrowRotateRight,
  ArrowUpRightFromSquare,
  Calendar,
  CalendarXmark,
  CircleCheck,
  Comment,
  Copy,
  Ellipsis,
  Fingerprint,
  Magnifier,
  Pencil,
  Picture,
  Target,
  TrashBin,
  TriangleExclamation,
  Wrench,
} from "@gravity-ui/icons";
import { Icon } from "@iconify/react";
import { useDebounceFn, useLatest } from "ahooks";
import { useLocation, useNavigationType, useOutletContext, useSearchParams } from "react-router";
import { scriptUrl, scriptVersion } from "../../../shared/script";
import { enrollmentSite, siteLabels } from "../../../shared/upstream";
import { api, tokenKey } from "../../lib/api";
import { ResourceDialog, type Edit } from "./ResourceDialog";
import { createKeyGroupCache } from "./keyGroups";
import { ModelDiagnosticDialog } from "./ModelDiagnosticDialog";
import { ResourceConnections } from "./ResourceConnections";
import { useResourceLocate, type ResourcePath } from "./locate";
import { batchLabels, useBatchTask, useEnrollmentSync, type BatchKind } from "./useBatchTask";
import { diagnosticLabels, useModelDiagnostic } from "./useModelDiagnostic";
import brandIcons from "./endpoint-icons.json";
import { usePage, type Row, type UpstreamListCache } from "./usePage";

const columns = [
  {
    path: "sites",
    title: "站点",
    selection: "site",
    keyword: "siteQ",
    batches: ["site-check"],
  },
  {
    path: "accounts",
    title: "账号",
    selection: "account",
    keyword: "accountQ",
    batches: ["account-sync", "account-checkin"],
  },
  {
    path: "api-keys",
    title: "API Key",
    selection: "key",
    keyword: "apiKeyQ",
    batches: ["key-model-sync"],
  },
  {
    path: "upstream-models",
    title: "上游模型",
    selection: null,
    keyword: "modelQ",
    batches: [],
  },
] as const;
type Column = (typeof columns)[number];
type ColumnPath = Column["path"];
type ColumnKeyword = Column["keyword"];
type Model = { id: string; name: string };
type StatusChip = { label: string; color: ChipProps["color"] };
const unknownStatus: StatusChip = { label: "未知", color: "default" };
const statuses: Partial<Record<string, StatusChip>> = {
  healthy: { label: "正常", color: "success" },
  unavailable: { label: "上游暂不可用", color: "warning" },
  unknown: unknownStatus,
  invalid: { label: "失效", color: "danger" },
  down: { label: "异常", color: "danger" },
};
const keyStatuses: Partial<Record<number, StatusChip>> = {
  1: { label: "启用", color: "success" },
  2: { label: "停用", color: "default" },
  3: { label: "已过期", color: "danger" },
  4: { label: "额度耗尽", color: "warning" },
};
const checkinIcons = {
  签到: Calendar,
  已签到: CircleCheck,
  未开放: CalendarXmark,
  签到失败: TriangleExclamation,
  需手动: TriangleExclamation,
};
const checkinColors: Partial<Record<keyof typeof checkinIcons, string>> = {
  已签到: "text-success opacity-100",
  签到失败: "text-danger",
  需手动: "text-warning",
};
const authErrors: Record<string, string> = {
  manual_required: "登录失败，需人工处理",
  ACCESS_TOKEN_LEGACY_RETIRED: "旧令牌已废弃，请重新录入",
  ACCESS_TOKEN_EXPIRED: "令牌已过期",
  ACCESS_TOKEN_SCOPE_DENIED: "访问令牌缺少权限",
  AUTH_UNAUTHORIZED: "访问令牌无效",
  token_invalid: "访问令牌无效",
  network: "上游连接超时",
};
const endpoints = {
  openai_chat: "OpenAI Chat",
  openai_responses: "OpenAI Responses",
  claude_messages: "Claude Messages",
  gemini_generate: "Gemini Generate",
};
const endpointTypes = Object.keys(endpoints) as Array<keyof typeof endpoints>;
const modelDiagnostics = [
  { kind: "fingerprint", Icon: Fingerprint },
  { kind: "chat", Icon: Comment },
  { kind: "vision", Icon: Picture },
  { kind: "tool", Icon: Wrench },
] as const;
const endpointIcons = {
  openai_chat: brandIcons.openai,
  openai_responses: brandIcons.codex,
  claude_messages: brandIcons.claude,
  gemini_generate: brandIcons.googlegemini,
};
const send = <T,>(path: string, body?: unknown, method = "POST") =>
  api<T>(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : "操作失败";

function LocateButton({ row, path }: { row: Row; path: ResourcePath }) {
  const { locate, pending } = useResourceLocate();
  const locating = pending === `${path}/${row.id}`;
  const locked = pending !== null && !locating;
  const label = `定位关联项：${row.name}`;
  const button = (
    <Button
      size="sm"
      variant="ghost"
      isIconOnly
      className="size-6 shrink-0 rounded-full p-0"
      aria-label={label}
      data-locate=""
      isPending={locating}
      isDisabled={locked}
      onPress={() =>
        void locate({
          path,
          id: row.id,
          siteId: row.site_id,
          accountId: row.account_id,
          apiKeyId: row.api_key_id,
        })
      }
    >
      <Target aria-hidden="true" />
    </Button>
  );

  return (
    <TouchAwareTooltip>
      {locked ? (
        <Tooltip.Trigger
          role="group"
          tabIndex={0}
          aria-label={label}
          className="inline-flex [&>.button]:rounded-full"
        >
          {button}
        </Tooltip.Trigger>
      ) : (
        <span className="relative z-10 flex shrink-0">{button}</span>
      )}
      <Tooltip.Content>{locating ? "定位中…" : "定位关联项"}</Tooltip.Content>
    </TouchAwareTooltip>
  );
}

type TooltipTrigger = "hover" | "focus";
const TooltipTriggerContext = createContext<TooltipTrigger>("hover");

function useTooltipTrigger(): TooltipTrigger {
  const [trigger, setTrigger] = useState<TooltipTrigger>(() => {
    if (typeof window === "undefined" || !window.matchMedia) return "hover";
    return window.matchMedia("(hover: none)").matches ? "focus" : "hover";
  });

  useEffect(() => {
    if (!window.matchMedia) return;
    const query = window.matchMedia("(hover: none)");
    const update = () => setTrigger(query.matches ? "focus" : "hover");
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  return trigger;
}

function TouchAwareTooltip({ children }: { children: ReactNode }) {
  const trigger = useContext(TooltipTriggerContext);
  return <Tooltip trigger={trigger}>{children}</Tooltip>;
}

function RowAction({
  label,
  detail,
  separator,
  variant = "outline",
  className,
  disabled,
  pending,
  onPress,
  children,
}: {
  label: string;
  detail?: string;
  separator?: boolean;
  variant?: "outline" | "danger-soft";
  className?: string;
  disabled?: boolean;
  pending?: boolean;
  onPress?: () => void;
  children: ReactNode;
}) {
  const button = (
    <Button
      size="sm"
      isIconOnly
      variant={variant}
      className={className}
      aria-label={label}
      isDisabled={disabled || pending}
      onPress={onPress}
    >
      {separator && <ButtonGroup.Separator />}
      {pending ? <Spinner size="sm" color="current" /> : children}
    </Button>
  );

  return (
    <TouchAwareTooltip>
      {disabled || pending ? (
        <Tooltip.Trigger
          role="group"
          tabIndex={0}
          aria-label={label}
          className="inline-flex [&>.button]:rounded-none"
        >
          {button}
        </Tooltip.Trigger>
      ) : (
        button
      )}
      <Tooltip.Content>
        {label}
        {detail && detail !== label ? <div>{detail}</div> : null}
      </Tooltip.Content>
    </TouchAwareTooltip>
  );
}

function Performance({ perf }: { perf: NonNullable<Row["perf"]> }) {
  const names: Record<string, string> = {
    no_data: "近期无流量",
    unsupported: "站点未提供性能接口",
    unauthorized: "性能数据未授权",
    pending: "性能数据待同步",
    error: "性能数据获取失败",
  };
  const text = perf.summary
    ? `成功率 ${perf.summary.success_rate}% · 延迟 ${perf.summary.avg_latency_ms} ms · 吞吐 ${perf.summary.avg_tps} t/s`
    : names[perf.state];
  return (
    <TouchAwareTooltip>
      <Tooltip.Trigger
        aria-label={text}
        className="inline-flex h-4 items-end gap-1"
      >
        {perf.slots.map((rate, index) => (
          <span
            key={index}
            className={`h-3 w-1.5 rounded-sm ${rate === null ? "bg-default" : rate >= 90 ? "bg-success" : rate >= 70 ? "bg-warning" : "bg-danger"}`}
          />
        ))}
      </Tooltip.Trigger>
      <Tooltip.Content>{text}</Tooltip.Content>
    </TouchAwareTooltip>
  );
}

function installScript() {
  const key = localStorage.getItem(tokenKey);
  if (!key) return;
  window.open(
    scriptUrl(window.location.origin, key),
    "_blank",
    "noopener,noreferrer",
  );
}

async function openUpstream(row: Row) {
  if (row.site_type === "sub2api") {
    const site = URL.parse(row.site_origin ?? "");
    if (!site || !["http:", "https:"].includes(site.protocol) || site.href !== `${site.origin}/`)
      throw new Error("站点 Origin 无效");
    const tab = window.open("about:blank", "_blank");
    if (!tab) throw new Error("浏览器拦截了新标签页");
    tab.opener = null;
    try {
      const { ticket } = await api<{ ticket: string }>(`/accounts/${row.id}/login-ticket`, { method: "POST" });
      tab.location.replace(`${site.origin}/dashboard#__tts_sub2api_login__?${new URLSearchParams({ ticket })}`);
    } catch (error) {
      tab.close();
      throw error;
    }
    return;
  }
  const tab = window.open("about:blank", "_blank");
  if (!tab) throw new Error("浏览器拦截了新标签页");
  tab.opener = null;
  try {
    const auth = await api<{
      origin: string;
      user_id: string;
      access_token: string;
    }>(`/accounts/${row.id}/credentials`);
    const origin = new URL(auth.origin);
    if (
      !["http:", "https:"].includes(origin.protocol) ||
      origin.href !== `${origin.origin}/`
    )
      throw new Error("站点 Origin 无效");
    const query = new URLSearchParams({
      userId: auth.user_id,
      accessToken: auth.access_token,
    });
    tab.location.replace(`${origin.origin}/#__tts_upstream_login__?${query}`);
  } catch (error) {
    tab.close();
    throw error;
  }
}

function ColumnSearch({ title, keyword, onChange }: {
  title: string;
  keyword: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState(keyword);
  return (
    <SearchField
      aria-label={`搜索${title}`}
      value={draft}
      onChange={(value) => {
        setDraft(value);
        onChange(value);
      }}
    >
      <SearchField.Group>
        <SearchField.SearchIcon />
        <SearchField.Input placeholder={`搜索${title}`} />
        <SearchField.ClearButton />
      </SearchField.Group>
    </SearchField>
  );
}

function ResourceColumn({
  column,
  filters,
  selected,
  keyword,
  searchReset,
  search,
  pick,
  revision,
  silentRevision,
  refresh,
  refreshColumns,
  edit,
  models,
  startBatch,
  siteId,
  accountId,
}: {
  column: Column;
  filters: string;
  selected: string | null;
  keyword: string;
  searchReset: number;
  search: (value: string) => void;
  pick: (id: string) => void;
  revision: number;
  silentRevision: number;
  refresh: () => void;
  refreshColumns: (...paths: ColumnPath[]) => void;
  edit: (edit: Edit) => void;
  models: Model[];
  startBatch: (kind: BatchKind) => void;
  siteId: string | null;
  accountId: string | null;
}) {
  const cache = useOutletContext<UpstreamListCache>();
  const page = usePage(column.path, filters, selected, revision, silentRevision, cache);
  const { register } = useResourceLocate();
  const currentFilters = useLatest(filters);
  const [busy, setBusy] = useState<Record<string, number>>({});
  const [remove, setRemove] = useState<Row | null>(null);
  const [loginHelp, setLoginHelp] = useState(false);
  const diagnostic = useModelDiagnostic();
  const isSite = column.path === "sites";
  const isAccount = column.path === "accounts";
  const isKey = column.path === "api-keys";
  const isModel = column.path === "upstream-models";
  const busyKey = (row: Row, label: string) => JSON.stringify([row.id, label]);
  const isBusy = (row: Row, label: string) =>
    (busy[busyKey(row, label)] ?? 0) > 0;
  // Expose the column's real request state so the locator never has to infer it from the DOM.
  const listState = useRef(page.state);
  useEffect(() => {
    listState.current = page.state;
  });
  useEffect(() => {
    register(column.path, listState);
    return () => register(column.path, null);
  }, [column.path, register]);

  async function act(
    row: Row,
    label: string,
    operation: () => Promise<unknown>,
    refreshAfter: (() => void) | null = refresh,
  ) {
    const key = busyKey(row, label);
    setBusy((state) => ({ ...state, [key]: (state[key] ?? 0) + 1 }));
    try {
      await operation();
    } catch (cause) {
      toast.danger(message(cause));
    } finally {
      setBusy((state) => {
        const next = { ...state };
        const count = (next[key] ?? 1) - 1;
        if (count) next[key] = count;
        else delete next[key];
        return next;
      });
      refreshAfter?.();
    }
  }

  function detect(row: Row, url: string) {
    const affected: ColumnPath[] = isSite
      ? ["sites", "accounts", "upstream-models"]
      : isKey
        ? ["api-keys", "upstream-models"]
        : ["accounts"];
    return act(
      row,
      "同步",
      async () => {
        if (isKey) {
          const label =
            `${row.site_name ?? "未知站点"} / ${row.account_name ?? "未知账号"} / ` +
            row.name.replace("DEFAULT - ", "");
          try {
            const { count, models } = await send<{
              ok: true;
              count: number;
              models: string[];
            }>(`${url}/sync-models`);
            toast.success(`${count} 个模型拉取成功：${label}`, {
              description: models.toSorted().join("、"),
            });
          } catch (cause) {
            toast.danger(`模型拉取失败：${label}`, {
              description: message(cause),
              timeout: 15_000,
            });
          }
          return;
        }
        const operation = isSite ? "health-check" : "sync";
        const label = isSite
          ? row.name
          : `${row.site_name ?? "未知站点"} / ${row.name}`;
        const failureTitle = isSite
          ? `站点检测失败：${label}`
          : `账号检测失败：${label}`;
        let result: {
          ok: boolean;
          error?: string;
          keys?: number | null;
          modelsMayHaveChanged?: boolean;
        };
        try {
          result = await send(`${url}/${operation}`);
        } catch (cause) {
          toast.danger(failureTitle, {
            description: message(cause),
            timeout: 15_000,
          });
          return;
        }
        if (isAccount && result.keys != null) {
          const query = new URLSearchParams(currentFilters.current);
          const matchesKey = query.has("apiKeyQ");
          const matchesModel = query.has("modelQ");
          affected.push("api-keys");
          if (result.modelsMayHaveChanged || matchesKey)
            affected.push("upstream-models");
          if (matchesKey || (matchesModel && result.modelsMayHaveChanged))
            affected.push("sites");
        }
        if (!result.ok) {
          toast.danger(failureTitle, {
            description: (
              <span className="whitespace-pre-line">
                {result.error ?? "检测未成功，服务端未返回具体原因"}
              </span>
            ),
            timeout: 15_000,
          });
          return;
        }
        toast.success("操作完成");
      },
      () => refreshColumns(...affected),
    );
  }

  return (
    <Surface
      data-resource-column={column.path}
      className="flex h-[calc(100dvh-11rem)] min-h-96 w-full min-w-0 shrink-0 snap-start flex-col border border-separator md:w-[calc((100%-0.75rem)/2)] xl:w-[calc((100%-2.25rem)/4)]"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h2 className="font-semibold">
          {column.title}{" "}
          <span className="text-xs font-normal text-muted">
            {page.data?.totalCount ?? 0}
          </span>
        </h2>
        {column.batches.length > 0 && (
          <ButtonGroup size="sm" aria-label={`${column.title}管理操作`}>
            <Button
              isDisabled={(isKey && !accountId) || (isAccount && !siteId)}
              onPress={() => edit(isKey
                ? { path: "api-keys", accountId: accountId ?? undefined }
                : { path: isSite ? "sites" : "accounts", siteId: siteId ?? undefined })}
            >
              新建
            </Button>
            <Dropdown>
              <Button
                size="sm"
                variant="primary"
                isIconOnly
                aria-label={`${column.title}批量操作`}
              >
                <ButtonGroup.Separator />
                <Ellipsis aria-hidden="true" />
              </Button>
              <Dropdown.Popover placement="bottom end">
                <Dropdown.Menu>
                  {column.batches.map((kind) => (
                    <Dropdown.Item key={kind} id={kind} onAction={() => startBatch(kind)}>
                      {batchLabels[kind]}
                    </Dropdown.Item>
                  ))}
                </Dropdown.Menu>
              </Dropdown.Popover>
            </Dropdown>
          </ButtonGroup>
        )}
      </div>
      <div className="border-b border-separator px-3 pb-2">
        <ColumnSearch
          key={searchReset}
          title={column.title}
          keyword={keyword}
          onChange={search}
        />
      </div>
      <div
        ref={page.setTarget}
        data-resource-list=""
        className="min-h-0 flex-1 overflow-auto"
      >
        {page.loading && (
          <div role="status">
            <span className="sr-only">正在加载{column.title}</span>
            <div aria-hidden="true">
              {Array.from({ length: 5 }, (_, index) => (
                <div key={index} className="grid gap-2 border-b border-separator px-3 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <Skeleton className="h-4 w-2/5 rounded" />
                    <Skeleton className="h-4 w-10 rounded" />
                  </div>
                  <Skeleton className="h-3 w-3/5 rounded" />
                </div>
              ))}
            </div>
          </div>
        )}
        {!page.loading && page.error && (
          <div className="p-3 text-sm text-danger">
            {page.error}{" "}
            <Button size="sm" variant="ghost" onPress={page.reload}>
              重试
            </Button>
          </div>
        )}
        {!page.loading && !page.error && !page.data?.list.length && (
          <p className="p-4 text-center text-sm text-muted">暂无{column.title}</p>
        )}
        {!page.loading &&
          page.data?.list.map((row) => {
            const url = `/${column.path}/${row.id}`;
            const pending = (label: string) => isBusy(row, label);
            const checkin =
              row.site_checkin_enabled === false ||
              row.checkin_status === "disabled"
                ? "未开放"
                : row.checked_today
                  ? "已签到"
                  : row.checkin_status === "manual_required"
                    ? "需手动"
                    : row.checkin_status === "failed"
                      ? "签到失败"
                      : "签到";
            const unit =
              row.quota_per_unit && row.quota_per_unit > 0
                ? row.quota_per_unit
                : 500000;
            const CheckinIcon = checkinIcons[checkin];
            const endpoint =
              endpointTypes.find((type) => type === row.endpoint_type) ??
              "openai_chat";
            const state = isKey
              ? (keyStatuses[row.upstream_status ?? 0] ?? unknownStatus)
              : (statuses[row.status] ?? {
                  label: row.status,
                  color: "default",
                });
            return (
              <article
                key={row.id}
                data-resource-row={column.path}
                data-resource-id={row.id}
                data-resource-name={row.name}
                data-site-id={row.site_id}
                data-site-name={row.site_name}
                data-account-id={row.account_id}
                data-account-name={row.account_name}
                data-api-key-id={row.api_key_id}
                data-api-key-name={row.api_key_name}
                className={`relative grid gap-2 border-b border-separator px-3 py-3 data-connected:bg-accent/10 data-connected:ring-1 data-connected:ring-inset data-connected:ring-accent/50 ${selected === row.id ? "bg-default" : ""}`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  {!isSite && <LocateButton row={row} path={column.path} />}
                  {column.selection ? (
                    <button
                      type="button"
                      aria-pressed={row.id === selected}
                      onClick={() => pick(row.id)}
                      className="min-w-0 flex-1 cursor-pointer break-all text-left text-sm font-medium after:absolute after:inset-0 after:content-[''] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-accent"
                    >
                      {row.name}
                    </button>
                  ) : (
                    <h3 className="min-w-0 flex-1 break-all text-sm font-medium">
                      {row.name}
                    </h3>
                  )}
                  <Chip size="sm" variant="soft" color={state.color}>
                    {state.label}
                  </Chip>
                  <div className="relative z-10 flex shrink-0">
                    <Switch
                      aria-label={`${row.name} 启停`}
                      isSelected={row.enabled}
                      isDisabled={pending("启停")}
                      onChange={(enabled) =>
                        void act(row, "启停", () =>
                          send(url, { enabled }, "PATCH"),
                        )
                      }
                    >
                      <Switch.Control>
                        <Switch.Thumb />
                      </Switch.Control>
                    </Switch>
                  </div>
                </div>
                {isModel && (
                  <div className="grid gap-2">
                    <ComboBox
                      key={`${row.id}/${row.model_id ?? ""}`}
                      aria-label="统一模型映射"
                      defaultSelectedKey={row.model_id ?? undefined}
                      isDisabled={pending("映射")}
                      onSelectionChange={(value) => {
                        if (value === "create")
                          edit({ path: "models", modelTarget: row.id });
                        else if (value)
                          void act(row, "映射", () =>
                            send(
                              url,
                              { modelId: value === "clear" ? null : value },
                              "PATCH",
                            ),
                          );
                      }}
                    >
                      <InputGroup fullWidth>
                        <InputGroup.Prefix
                          className="shrink-0 px-1"
                          onClick={(event) => event.stopPropagation()}
                        >
                          <Dropdown>
                            <TouchAwareTooltip>
                              <Button
                                size="sm"
                              variant="ghost"
                              slot={null}
                              isIconOnly
                                isDisabled={pending("切换端点")}
                                aria-label={`切换协议：${endpoints[endpoint]}`}
                              >
                                <Icon
                                  icon={endpointIcons[endpoint]}
                                  width={16}
                                  height={16}
                                  aria-hidden="true"
                                />
                              </Button>
                              <Tooltip.Content>
                                {endpoints[endpoint]}
                              </Tooltip.Content>
                            </TouchAwareTooltip>
                            <Dropdown.Popover placement="bottom start">
                              <Dropdown.Menu
                                aria-label="协议类型"
                                selectionMode="single"
                                disallowEmptySelection
                                selectedKeys={[endpoint]}
                                onSelectionChange={(keys) => {
                                  if (keys === "all") return;
                                  const [value] = keys;
                                  if (value && value !== endpoint) {
                                    void act(row, "切换端点", () =>
                                      send(
                                        url,
                                        { endpointType: value },
                                        "PATCH",
                                      ),
                                    );
                                  }
                                }}
                              >
                                {endpointTypes.map((id) => (
                                  <Dropdown.Item
                                    key={id}
                                    id={id}
                                    textValue={endpoints[id]}
                                  >
                                    <Icon
                                      icon={endpointIcons[id]}
                                      width={16}
                                      height={16}
                                      aria-hidden="true"
                                    />
                                    {endpoints[id]}
                                    <Dropdown.ItemIndicator />
                                  </Dropdown.Item>
                                ))}
                              </Dropdown.Menu>
                            </Dropdown.Popover>
                          </Dropdown>
                        </InputGroup.Prefix>
                        <InputGroup.Input
                          className="min-w-0 ps-2"
                          placeholder="未映射"
                        />
                        <InputGroup.Suffix className="shrink-0 border-0 px-1">
                          <ComboBox.Trigger className="static translate-y-0 px-1" />
                        </InputGroup.Suffix>
                      </InputGroup>
                      <ComboBox.Popover>
                        <ListBox>
                          <ListBox.Item id="clear">解除映射</ListBox.Item>
                          <ListBox.Item id="create">新增统一模型</ListBox.Item>
                          {models.map((model) => (
                            <ListBox.Item
                              key={model.id}
                              id={model.id}
                              textValue={model.name}
                            >
                              {model.name}
                            </ListBox.Item>
                          ))}
                        </ListBox>
                      </ComboBox.Popover>
                    </ComboBox>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>{row.perf && <Performance perf={row.perf} />}</div>
                      <ButtonGroup
                        aria-label={`${row.name}测试操作`}
                        className="ml-auto shrink-0 [&>[data-slot=tooltip-trigger]:first-child>.button]:rounded-s-3xl [&>[data-slot=tooltip-trigger]:last-child>.button]:rounded-e-3xl"
                      >
                        {modelDiagnostics.map(({ kind, Icon }, index) => (
                          <RowAction
                            key={kind}
                            label={diagnosticLabels[kind]}
                            separator={index > 0}
                            onPress={() => void diagnostic.run({ id: row.id, name: row.name, kind })}
                          >
                            <Icon aria-hidden="true" />
                          </RowAction>
                        ))}
                      </ButtonGroup>
                    </div>
                  </div>
                )}
                {!isModel && (
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 text-xs text-muted [overflow-wrap:anywhere]">
                      {isSite && <p>{row.site_type && `${siteLabels[row.site_type]} · `}{row.origin}</p>}
                      {isAccount && (
                        <>
                          <p>
                            #{row.user_id} · 余 $
                            {(Number(row.quota) / unit).toFixed(2)} · 已用 $
                            {(Number(row.used_quota) / unit).toFixed(2)}
                          </p>
                          {row.auth_error && (
                            <p className="text-danger">
                              {authErrors[row.auth_error] ?? row.auth_error}
                            </p>
                          )}
                        </>
                      )}
                      {isKey && <p className="font-mono">{row.masked_key}</p>}
                    </div>
                    <ButtonGroup
                      aria-label={`${row.name}操作`}
                      className="relative z-10 shrink-0 [&>[data-slot=tooltip-trigger]:first-child>.button]:rounded-s-3xl [&>[data-slot=tooltip-trigger]:last-child>.button]:rounded-e-3xl"
                    >
                      <RowAction
                        label={isKey ? "拉取模型" : "检测"}
                        detail={pending("同步") ? "处理中…" : undefined}
                        disabled={isKey && !row.enabled}
                        pending={pending("同步")}
                        onPress={() => void detect(row, url)}
                      >
                        {isKey ? (
                          <ArrowDownToLine aria-hidden="true" />
                        ) : (
                          <Magnifier aria-hidden="true" />
                        )}
                      </RowAction>
                      {isSite && (
                        <RowAction
                          separator
                          label="打开站点"
                          onPress={() => {
                            if (!row.origin) return;
                            const origin = new URL(row.origin);
                            if (["http:", "https:"].includes(origin.protocol)) {
                              window.open(
                                origin.origin,
                                "_blank",
                                "noopener,noreferrer",
                              );
                            }
                          }}
                        >
                          <ArrowUpRightFromSquare aria-hidden="true" />
                        </RowAction>
                      )}
                      {isAccount && (
                        <>
                          <RowAction
                            separator
                            label="登录"
                            detail={row.site_type === "sub2api" ? "使用此账号凭据登录 Sub2API 控制台" : undefined}
                            pending={pending("登录")}
                            onPress={() => {
                              if (Reflect.get(window, "__TTS_UPSTREAM_LOGIN_SCRIPT__") !== scriptVersion) {
                                setLoginHelp(true);
                                return;
                              }
                              void act(
                                row,
                                "登录",
                                () => openUpstream(row),
                                null,
                              );
                            }}
                          >
                            <ArrowUpRightFromSquare aria-hidden="true" />
                          </RowAction>
                          <RowAction
                            separator
                            className={checkinColors[checkin]}
                            label={
                              checkin === "签到" ? checkin : `签到：${checkin}`
                            }
                            detail={
                              pending("签到")
                                ? "验证中…"
                                : checkin === "未开放" ? "站点未开放签到"
                                : row.checked_today && row.checkin_date
                                  ? `${row.checkin_date} ${row.checkin_quota ?? ""}`.trim()
                                  : row.checkin_message
                            }
                            disabled={
                              checkin === "未开放" ||
                              checkin === "已签到"
                            }
                            pending={pending("签到")}
                            onPress={() =>
                              void act(
                                row,
                                "签到",
                                async () => {
                                  const result = await send<{
                                    ok: boolean;
                                    message: string;
                                    skipped: boolean;
                                  }>(`${url}/checkin`);
                                  if (result.ok) toast.success(result.message);
                                  else if (result.skipped)
                                    toast.info(result.message);
                                  else throw new Error(result.message);
                                },
                                () => refreshColumns("accounts"),
                              )
                            }
                          >
                            <CheckinIcon aria-hidden="true" />
                          </RowAction>
                        </>
                      )}
                      {isKey && (
                        <RowAction
                          separator
                          label="复制密钥"
                          pending={pending("复制")}
                          onPress={() =>
                            void act(
                              row,
                              "复制",
                              async () => {
                                const label =
                                  `${row.site_name ?? "未知站点"} / ${row.account_name ?? "未知账号"} / ` +
                                  row.name.replace("DEFAULT - ", "");
                                let key: string | undefined;
                                try {
                                  key = (
                                    await api<{ key: string }>(
                                      `${url}/secret`,
                                    )
                                  ).key;
                                  await navigator.clipboard.writeText(key);
                                  toast.success(`密钥已复制：${label}`, {
                                    description: key,
                                  });
                                } catch (cause) {
                                  const detail = key
                                    ? `${message(cause)}\n手动复制：${key}`
                                    : message(cause);
                                  toast.danger(`密钥复制失败：${label}`, {
                                    description: (
                                      <span className="whitespace-pre-line">
                                        {detail}
                                      </span>
                                    ),
                                    timeout: 15_000,
                                  });
                                }
                              },
                              null,
                            )
                          }
                        >
                          <Copy aria-hidden="true" />
                        </RowAction>
                      )}
                      <RowAction
                        separator
                        label="编辑"
                        disabled={pending("删除")}
                        onPress={() => edit({ path: column.path, row })}
                      >
                        <Pencil aria-hidden="true" />
                      </RowAction>
                      <RowAction
                        separator
                        label="删除"
                        variant="danger-soft"
                        pending={pending("删除")}
                        onPress={() => setRemove(row)}
                      >
                        <TrashBin aria-hidden="true" />
                      </RowAction>
                    </ButtonGroup>
                  </div>
                )}
              </article>
            );
          })}
        {!page.loading && !page.noMore && !!page.data?.list.length && (
          <div className="flex justify-center p-2">
            <Button
              size="sm"
              variant="ghost"
              data-load-more=""
              isDisabled={page.loadingMore}
              onPress={page.loadMore}
            >
              {page.loadingMore ? "加载中…" : "加载更多"}
            </Button>
          </div>
        )}
      </div>
      {isModel && <ModelDiagnosticDialog diagnostic={diagnostic} endpoints={endpoints} />}
      {loginHelp && (
        <Modal>
          <Modal.Backdrop isOpen onOpenChange={setLoginHelp}>
            <Modal.Container>
              <Modal.Dialog>
                <Modal.Header>
                  <Modal.Heading>安装囤囤鼠脚本</Modal.Heading>
                </Modal.Header>
                <Modal.Body>
                  <ol className="list-decimal space-y-2 pl-5">
                    <li>在脚本管理扩展中安装 {scriptVersion}。</li>
                    <li>返回并刷新上游管理页面。</li>
                    <li>再次点击账号的「登录」。</li>
                  </ol>
                </Modal.Body>
                <Modal.Footer>
                  <Button variant="ghost" onPress={() => setLoginHelp(false)}>
                    关闭
                  </Button>
                  <Button onPress={installScript}>打开安装链接</Button>
                </Modal.Footer>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal>
      )}
      {remove && (
        <AlertDialog>
          <AlertDialog.Backdrop
            isOpen
            onOpenChange={(open) => {
              if (!open) setRemove(null);
            }}
          >
            <AlertDialog.Container>
              <AlertDialog.Dialog>
                <AlertDialog.Header>
                  <AlertDialog.Heading>
                    删除 {remove.name}？
                  </AlertDialog.Heading>
                </AlertDialog.Header>
                <AlertDialog.Body>
                  {isKey
                    ? `将从 ${remove.site_name} / ${remove.account_name} 删除上游 API Key（${remove.masked_key}），并删除本地关联的上游模型。`
                    : "此操作也会删除其下属资源。"}
                </AlertDialog.Body>
                <AlertDialog.Footer>
                  <Button variant="ghost" slot="close">
                    取消
                  </Button>
                  <Button
                    variant="danger"
                    slot="close"
                    onPress={() => {
                      void act(remove, "删除", async () => {
                        await send(
                          `/${column.path}/${remove.id}`,
                          undefined,
                          "DELETE",
                        );
                        if (selected === remove.id) pick(remove.id);
                      });
                    }}
                  >
                    删除
                  </Button>
                </AlertDialog.Footer>
              </AlertDialog.Dialog>
            </AlertDialog.Container>
          </AlertDialog.Backdrop>
        </AlertDialog>
      )}
    </Surface>
  );
}

export default function UpstreamPage() {
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const navigationType = useNavigationType();
  const tooltipTrigger = useTooltipTrigger();
  const [lastLocationKey, setLastLocationKey] = useState(location.key);
  const [searchReset, setSearchReset] = useState(0);
  const pendingKeywords = useRef(new Map<ColumnKeyword, string>());
  const { run: commitKeywords, cancel: cancelKeywords } = useDebounceFn(() => {
    const next = new URLSearchParams(search);
    for (const [keyword, value] of pendingKeywords.current) {
      if (value) next.set(keyword, value);
      else next.delete(keyword);
    }
    pendingKeywords.current.clear();
    if (next.toString() !== search.toString()) setSearch(next, { replace: true });
  }, { wait: 250 });

  // Keep draft fields mounted during URL writes; history restores the URL's own values.
  if (lastLocationKey !== location.key) {
    setLastLocationKey(location.key);
    if (navigationType === "POP" || location.state?.clearUpstreamSearch)
      setSearchReset((current) => current + 1);
  }
  useLayoutEffect(() => {
    cancelKeywords();
    pendingKeywords.current.clear();
  }, [searchReset, cancelKeywords]);
  const [revision, setRevision] = useState(0);
  const [silentRevisions, setSilentRevisions] = useState<
    Partial<Record<ColumnPath, number>>
  >({});
  const siteId = search.get("site"),
    accountId = search.get("account"),
    keyId = search.get("key");
  const [resourceDialog, setResourceDialog] = useState<{
    edit: Edit;
    isOpen: boolean;
    key: number;
  } | null>(() => {
    const site = enrollmentSite(search);
    return site ? { edit: { path: "accounts", siteId: site, quickEntry: true }, isOpen: true, key: 1 } : null;
  });
  const [models, setModels] = useState<Model[]>([]);
  const [keyGroups] = useState(createKeyGroupCache);
  const refresh = () => setRevision((current) => current + 1);
  const startBatch = useBatchTask(refresh);
  const refreshColumns = (...paths: ColumnPath[]) =>
    setSilentRevisions((current) => {
      const next = { ...current };
      for (const path of paths) next[path] = (next[path] ?? 0) + 1;
      return next;
    });
  const watchSync = useEnrollmentSync(() => refreshColumns("accounts", "api-keys", "upstream-models"));
  const openResourceDialog = (edit: Edit) =>
    setResourceDialog((current) => ({
      edit,
      isOpen: true,
      key: (current?.key ?? 0) + 1,
    }));
  const closeResourceDialog = (savedId?: string) => {
    const edit = resourceDialog?.edit;
    setResourceDialog((current) => current && { ...current, isOpen: false });
    if (!edit) return;
    const selectSaved = savedId && !edit.row && edit.path !== "models";
    if (!selectSaved && !edit.quickEntry) return;
    setSearch((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("enroll");
      if (selectSaved) {
        next.delete("key");
        if (edit.path === "sites") {
          next.set("site", savedId);
          next.delete("account");
        } else if (edit.path === "api-keys") next.set("key", savedId);
        else next.set("account", savedId);
      }
      return next;
    }, { replace: edit.quickEntry });
  };
  useEffect(() => {
    const controller = new AbortController();
    void api<Model[]>("/models", { signal: controller.signal })
      .then(setModels)
      .catch((cause) => {
        if (!controller.signal.aborted) toast.danger(message(cause));
      });
    return () => controller.abort();
  }, [revision]);

  return (
    <TooltipTriggerContext.Provider value={tooltipTrigger}>
      <Toast.Provider />
      <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">上游管理</h1>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onPress={() => {
            keyGroups.clear();
            refresh();
          }}>
            <ArrowRotateRight /> 刷新
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onPress={() => {
              cancelKeywords();
              pendingKeywords.current.clear();
              setSearch({}, { replace: true, state: { clearUpstreamSearch: true } });
            }}
          >
            清除筛选
          </Button>
          <Button size="sm" variant="ghost" onPress={installScript}>
            囤囤鼠脚本
          </Button>
        </div>
      </header>
      <ResourceConnections>
        <div
          aria-label="上游资源面板，可左右滑动"
          className="flex w-full min-w-0 snap-x snap-mandatory gap-3 overflow-x-auto overscroll-x-contain pb-3 [scrollbar-width:thin]"
        >
          {columns.map((column, index) => {
            const filters = new URLSearchParams();
            for (const { keyword } of columns) {
              const value = search.get(keyword)?.trim();
              if (value) filters.set(keyword, value);
            }
            if (index > 0 && siteId) filters.set("siteId", siteId);
            if (index > 1 && accountId) filters.set("accountId", accountId);
            if (index > 2 && keyId) filters.set("apiKeyId", keyId);
            return (
              <ResourceColumn
                key={column.path}
                column={column}
                filters={filters.toString()}
                revision={revision}
                silentRevision={silentRevisions[column.path] ?? 0}
                refresh={refresh}
                refreshColumns={refreshColumns}
                models={models}
                edit={openResourceDialog}
                siteId={siteId}
                accountId={accountId}
                startBatch={startBatch}
                selected={column.selection ? search.get(column.selection) : null}
                keyword={search.get(column.keyword) ?? ""}
                searchReset={searchReset}
                search={(value) => {
                  pendingKeywords.current.set(column.keyword, value);
                  commitKeywords();
                }}
                pick={(id) =>
                  setSearch((previous) => {
                    const next = new URLSearchParams(previous);
                    if (!column.selection) return next;
                    if (next.get(column.selection) === id)
                      next.delete(column.selection);
                    else next.set(column.selection, id);
                    for (const lower of columns.slice(index + 1))
                      if (lower.selection) next.delete(lower.selection);
                    return next;
                  })
                }
              />
            );
          })}
        </div>
      </ResourceConnections>
      {resourceDialog && (
        <ResourceDialog
          key={resourceDialog.key}
          edit={resourceDialog.edit}
          isOpen={resourceDialog.isOpen}
          loadGroups={keyGroups.load}
          close={() => closeResourceDialog()}
          saved={({ id, warning, updated, taskId }) => {
            const { edit } = resourceDialog;
            if (edit.path === "sites") keyGroups.clear();
            if (edit.path === "accounts" && id) keyGroups.invalidate(id);
            closeResourceDialog(id);
            refresh();
            if (taskId) watchSync(taskId);
            if (warning) toast.warning(warning);
            else if (edit.quickEntry) toast.success(updated ? "已更新" : "已录入");
            else toast.success("已保存");
          }}
        />
      )}
    </TooltipTriggerContext.Provider>
  );
}
