/** 站点完整记录，ID 和 bigint 字段使用字符串。 */
export interface Site {
  /** 囤囤鼠站点 ID */
  id: string;
  /** 上游地址，例如 https://example.com */
  origin: string;
  /** 站点类型 */
  site_type: "new_api" | "sub2api";
  /** 站点名称 */
  name: string;
  /** 站点备注 */
  remark: string | null;
  /** 是否启用站点 */
  enabled: boolean;
  /** 已保存的请求头覆盖配置 */
  request_headers: Record<string, string>;
  /** 是否应用请求头覆盖 */
  request_headers_enabled: boolean;
  /** 最近一次站点检测结果 */
  status: string;
  /** 上游状态接口的快照 */
  status_data: { checkin_enabled?: boolean; quota_per_unit?: number; [key: string]: unknown } | null;
  /** 上游性能数据 */
  perf_metrics: Record<string, unknown> | null;
  /** 上次检测时间 */
  last_checked_at: Date | null;
  /** 是否启用自定义签到 */
  custom_checkin_enabled: boolean;
  /** 当前站点的签到脚本源码 */
  custom_checkin_script: string;
  /** 最近一次脚本判断的签到能力，null 表示尚未确定 */
  custom_checkin_supported: boolean | null;
  /** 录入时间 */
  created_at: Date;
  /** 更新时间 */
  updated_at: Date;
}

/** 当前账号完整记录。令牌仅在服务端执行时提供。 */
export interface Account {
  /** 囤囤鼠账号 ID */
  id: string;
  /** 所属站点 ID */
  site_id: string;
  /** 上游用户 ID */
  user_id: string;
  /** 账号名称 */
  name: string;
  /** 当前账号的访问令牌 */
  access_token: string;
  /** Sub2API 刷新令牌 */
  refresh_token: string | null;
  /** 访问令牌过期时间 */
  access_token_expires_at: Date | null;
  /** 上次刷新令牌的时间 */
  token_refreshed_at: Date | null;
  /** 下次可尝试续期的时间 */
  refresh_retry_at: Date | null;
  /** 凭据版本 */
  credential_version: string;
  /** Key 快照版本 */
  key_snapshot_version: string;
  /** 是否启用账号 */
  enabled: boolean;
  /** 账号检测状态 */
  status: string;
  /** 最近一次鉴权错误 */
  auth_error: string | null;
  /** 剩余额度（整数的字符串形式） */
  quota: string;
  /** 已用额度（整数的字符串形式） */
  used_quota: string;
  /** 最近同步的账号资料 */
  profile: { username?: string; [key: string]: unknown } | null;
  /** 上次签到状态 */
  checkin_status: "unknown" | "unchecked" | "checked" | "disabled" | "manual_required" | "failed";
  /** 上次签到日期 YYYY-MM-DD */
  checkin_date: string | null;
  /** 上次签到奖励额度 */
  checkin_quota: string | null;
  /** 上次同步时间 */
  last_synced_at: Date | null;
  /** 录入时间 */
  created_at: Date;
  /** 更新时间 */
  updated_at: Date;
}

export interface CheckinResult {
  /** 已签到、未开放、需手动验证或失败 */
  state: "checked" | "disabled" | "manual_required" | "failed";
  /** 本次操作的提示信息 */
  message?: string;
  /** 本次签到奖励的整数额度 */
  quota?: number;
}

/** 站点签到能力、账号今日状态、签到动作。 */
export interface CheckinScript {
  supportsCheckin(site: Site, account: Account): Promise<boolean>;
  isCheckedIn(site: Site, account: Account): Promise<boolean>;
  checkin(site: Site, account: Account): Promise<CheckinResult>;
}
