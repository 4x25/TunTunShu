import { existsSync } from "node:fs";
import { z } from "zod";

if (existsSync(".env")) process.loadEnvFile(".env");

const timeZone = z.string().refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
});

const config = z.object({
  AUTH_KEY: z
    .string()
    .min(1)
    .refine((value) => value === value.trim()),
  DATABASE_DSN: z.string().startsWith("postgres"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4025),
  TZ: timeZone.default("Asia/Shanghai"),
});

export function readEnv() {
  const env = config.safeParse(process.env);
  if (!env.success) {
    throw new Error(
      `环境配置无效：${env.error.issues.map((issue) => issue.path.join(".")).join(", ")}`,
    );
  }
  return env.data;
}
