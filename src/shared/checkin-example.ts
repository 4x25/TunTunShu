export const checkinExample = `// New API 示例。其他上游请按实际接口调整路径和响应判断。
async function supportsCheckin(site: Site, account: Account): Promise<boolean> {
  const data = await query(site, account, "/api/status");
  return data.checkin_enabled;
}

async function isCheckedIn(site: Site, account: Account): Promise<boolean> {
  const data = await query(site, account, "/api/user/checkin");
  return data.stats.checked_in_today;
}

async function checkin(site: Site, account: Account): Promise<CheckinResult> {
  const res = await fetch(site.origin + "/api/user/checkin", {
    method: "POST",
    headers: headers(account),
  });
  if (res.headers.get("cf-mitigated") === "challenge") return { state: "manual_required" };
  if (res.status === 404) return { state: "disabled" };
  const json = await res.json();
  const message = json.message_key || json.message || "";
  if (res.ok && (json.success || /已签到|已经签到|already checked in/i.test(message))) {
    return { state: "checked", quota: json.data?.quota_awarded ?? undefined };
  }
  if (/turnstile|captcha|验证码|人机验证/i.test(message)) return { state: "manual_required" };
  return { state: "failed", message: message || "HTTP " + res.status };
}

function headers(account: Account) {
  return {
    Authorization: "Bearer " + account.access_token,
    "New-Api-User": account.user_id,
  };
}

async function query(site: Site, account: Account, path: string) {
  const res = await fetch(site.origin + path, { headers: headers(account) });
  const json = await res.json();
  if (!res.ok || !json.success) throw new Error(json.message || "HTTP " + res.status);
  return json.data;
}
`;
