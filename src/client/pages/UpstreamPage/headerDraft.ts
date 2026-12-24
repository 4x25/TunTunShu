import {
  validateHeaderRows, validateRequestHeaders, type HeaderValidation, type RequestHeaders,
} from "../../../shared/request-headers";

type HeaderRow = { id: number; name: string; value: string; autoFocus?: boolean };
export type HeaderDraft = HeaderRow[] | string;

export function headerRows(headers: RequestHeaders): HeaderRow[] {
  return Object.entries(headers).map(([name, value], id) => ({ id, name, value }));
}

export function validateDraft(draft: HeaderDraft): HeaderValidation {
  if (typeof draft !== "string") return validateHeaderRows(draft);
  if (!draft.trim()) return { error: "请填写 JSON 对象，使用 {} 清空请求头" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(draft);
  } catch {
    return { error: "JSON 格式无效，请检查双引号、逗号和括号" };
  }
  const result = validateRequestHeaders(parsed);
  // 每个合法条目恰好有两个字符串。JSON.parse 合并了同名键（含转义写法）时，原文会多出字符串。
  if (result.headers && (draft.match(/"(?:[^"\\]|\\.)*"/g)?.length ?? 0) > Object.keys(result.headers).length * 2)
    return { error: "请求头名称重复，请为每个名称只保留一个值" };
  return result;
}
