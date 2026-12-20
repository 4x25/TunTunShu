import { z } from "zod";
import "./env.ts";

const count = z.coerce.number().int().positive();
export const limits = z.object({
  TASK_CONCURRENCY: count.default(32),
  SITE_CHECK_CONCURRENCY: count.default(32),
  ACCOUNT_SYNC_CONCURRENCY: count.default(16),
  ACCOUNT_CHECKIN_CONCURRENCY: count.default(32),
  KEY_MODEL_SYNC_CONCURRENCY: count.default(8),
  DATABASE_POOL_SIZE: count.default(10),
}).parse(process.env);

export function createLimiter(max: number) {
  const waiters: (() => void)[] = [];
  let active = 0;

  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiters.push(resolve));
    try {
      return await work();
    } finally {
      // Transfer the slot directly to the oldest waiter.
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}
