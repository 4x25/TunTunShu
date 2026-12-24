export type RequestHeaders = Record<string, string>;

export type HeaderValidation =
  | { headers: RequestHeaders; error?: never }
  | { headers?: never; error: string; index?: number; field?: "name" | "value" };

// Validate before converting rows to an object so a duplicate never replaces an earlier value.
export function validateHeaderRows(rows: { name: string; value: unknown }[]): HeaderValidation {
  const entries: [string, string][] = [];
  const names = new Set<string>();
  for (const [index, row] of rows.entries()) {
    const name = row.name.trim();
    if (!name) return { index, field: "name", error: "请填写请求头名称" };
    if (/[\r\n]/.test(row.name) || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name))
      return { index, field: "name", error: "请求头名称含有非法字符" };
    const key = name.toLowerCase();
    if (names.has(key)) return { index, field: "name", error: `请求头名称重复：${name}` };
    names.add(key);
    if (typeof row.value !== "string")
      return { index, field: "value", error: `请求头 ${name} 的值必须是字符串` };
    // Node fetch accepts HTTP field bytes (including horizontal tab), not arbitrary Unicode.
    if (/[^\t\x20-\x7e\x80-\xff]/.test(row.value))
      return { index, field: "value", error: `请求头 ${name} 的值含有换行、控制字符或无法发送的字符` };
    entries.push([name, row.value]);
  }
  return { headers: Object.fromEntries(entries) };
}

export function validateRequestHeaders(value: unknown): HeaderValidation {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return { error: "请求头必须是 JSON 对象" };
  return validateHeaderRows(Object.entries(value).map(([name, value]) => ({ name, value })));
}
