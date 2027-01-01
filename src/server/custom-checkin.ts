import { z } from "zod";
import type { Account, CheckinScript, Site } from "../shared/checkin-script.d.ts";
import { today, type CheckinResult } from "./checkin.ts";
import { database } from "./db/client.ts";
import { applyRequestHeaders, redactUpstream } from "./request-headers.ts";
import { ensureSubSession } from "./sub2api-session.ts";

const functions = ["supportsCheckin", "isCheckedIn", "checkin"] as const;
const resultSchema = z.object({
  state: z.enum(["checked", "disabled", "manual_required", "failed"]),
  message: z.string().optional(),
  quota: z.int().optional(),
});
type Factory = (fetch: typeof globalThis.fetch) => CheckinScript;
const compiled = new Map<string, Factory>();

// Only the compiled factory is shared. Each run gets fresh top-level variables and its own fetch.
export async function compileCheckin(source: string): Promise<Factory> {
  const cached = compiled.get(source);
  if (cached) return cached;
  const ts = await import("typescript");
  const { outputText, diagnostics } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleDetection: ts.ModuleDetectionKind.Legacy },
    reportDiagnostics: true,
  });
  const error = diagnostics?.find(d => d.category === ts.DiagnosticCategory.Error);
  if (error) {
    const position = error.file?.getLineAndCharacterOfPosition(error.start ?? 0);
    const location = position ? `第 ${position.line + 1} 行，第 ${position.character + 1} 列：` : "";
    throw new Error(location + ts.flattenDiagnosticMessageText(error.messageText, "\n"));
  }
  // Check the emitted declarations without executing any user code when saving a site.
  const file = ts.createSourceFile("checkin.js", outputText, ts.ScriptTarget.ES2023);
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) names.add(statement.name.text);
    if (ts.isVariableStatement(statement)) {
      for (const { name, initializer } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name) && initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)))
          names.add(name.text);
      }
    }
  }
  const missing = functions.filter(name => !names.has(name));
  if (missing.length) throw new Error(`缺少函数：${missing.join("、")}`);
  const factory = new Function("fetch", `"use strict";\n${outputText}\nreturn { ${functions.join(", ")} };`) as Factory;
  if (compiled.size >= 64) compiled.delete(compiled.keys().next().value!);
  compiled.set(source, factory);
  return factory;
}

function siteFetch(site: Site): typeof globalThis.fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request?.url ?? String(input), site.origin);
    if (url.origin !== site.origin) return fetch(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    return fetch(request ?? url.href, {
      ...init,
      headers: applyRequestHeaders(headers, site.request_headers_enabled ? site.request_headers : undefined),
      signal: init?.signal ?? request?.signal ?? AbortSignal.timeout(15_000),
      redirect: init?.redirect ?? "error",
    });
  };
}

export async function customCheckin(site: Site, account: Account) {
  // The administrator's script runs as trusted Node.js code. Keep DB identity and secrets
  // used for write guards/redaction independent of mutations inside the script.
  const args = structuredClone([site, account] as const);
  const message = (value: string) => redactUpstream(value, {
    ...site.request_headers, refresh: account.refresh_token ?? "",
  }, account.access_token).replace(/\s+/g, " ").trim().slice(0, 300);
  let script: CheckinScript;
  try {
    script = (await compileCheckin(site.custom_checkin_script))(siteFetch(site));
  } catch (error) {
    throw new Error(message(error instanceof Error ? error.message : "脚本加载失败"));
  }
  async function run(name: keyof CheckinScript) {
    try {
      return await script[name](...args);
    } catch (error) {
      throw new Error(`${name}：${message(error instanceof Error ? error.message : String(error))}`);
    }
  }
  async function test(name: "supportsCheckin" | "isCheckedIn") {
    const result = await run(name);
    if (typeof result !== "boolean") throw new Error(`${name} 必须返回 boolean`);
    return result;
  }
  return {
    site, account,
    supportsCheckin: () => test("supportsCheckin"),
    isCheckedIn: () => test("isCheckedIn"),
    async checkin(): Promise<CheckinResult> {
      const result = resultSchema.safeParse(await run("checkin"));
      if (!result.success) throw new Error("checkin 必须返回有效的 CheckinResult");
      const { state, quota, message: detail } = result.data;
      return {
        state, message: detail ? message(detail) : undefined,
        record: state === "checked" ? { checkin_date: today(), quota_awarded: quota } : undefined,
      };
    },
  };
}

export async function loadCustomCheckin(siteId: string, accountId?: string) {
  const db = database();
  const [[site], [account]] = await Promise.all([
    db<Site[]>`select * from public.sites where id=${siteId} and custom_checkin_enabled`,
    db<Account[]>`select * from public.accounts where site_id=${siteId}
      and ${accountId ? db`id=${accountId}` : db`enabled`} order by id limit 1`,
  ]);
  if (!site || (!account && accountId)) throw new Error("站点或账号已变更，请重试");
  if (!account) return null;
  if (site.site_type === "sub2api") {
    // Only refresh the session here. Never run the action inside a retriable read.
    const { origin: _origin, request_headers: _headers, ...fresh } = await ensureSubSession({ ...account, origin: site.origin,
      request_headers: site.request_headers_enabled ? site.request_headers : {} });
    return customCheckin(site, fresh);
  }
  return customCheckin(site, account);
}

type Script = Awaited<ReturnType<typeof customCheckin>>;

export async function syncCustomCheckin(siteId: string, accountId: string) {
  const script = await loadCustomCheckin(siteId, accountId);
  if (!script) return;
  const { site, account } = script;
  const db = database();
  const supported = site.custom_checkin_supported ?? await script.supportsCheckin();
  if (site.custom_checkin_supported === null)
    await db`update public.sites set custom_checkin_supported=${supported} where id=${siteId} and custom_checkin_enabled`;
  if (!supported) return;
  const checked = await script.isCheckedIn();
  const date = checked ? today() : null;
  await db`update public.accounts set
    checkin_status=case when ${checked} then 'checked' when checkin_status in ('manual_required','failed') then checkin_status else 'unchecked' end,
    checkin_quota=case when checkin_date=${date} then checkin_quota else null end,checkin_date=${date}
    where id=${account.id} and credential_version=${account.credential_version} and user_id=${account.user_id}`;
}

export async function runCustomCheckin(script: Script): Promise<CheckinResult & { alreadyChecked?: boolean }> {
  if (!await script.supportsCheckin()) return { state: "disabled" };
  if (await script.isCheckedIn()) {
    const account = script.account;
    return { state: "checked", alreadyChecked: true, record: { checkin_date: today(),
      quota_awarded: account.checkin_date === today() && account.checkin_quota !== null ? Number(account.checkin_quota) : null } };
  }
  const result = await script.checkin();
  if (result.state === "manual_required") {
    if (!await script.supportsCheckin()) return { state: "disabled" };
    if (await script.isCheckedIn()) return { state: "checked", record: { checkin_date: today() } };
  }
  return result;
}
