import postgres from "postgres";
import { limits } from "../concurrency.ts";

const state = globalThis as typeof globalThis & {
  ttsDatabase?: ReturnType<typeof postgres>;
};

export function database() {
  if (!process.env.DATABASE_DSN) throw new Error("DATABASE_DSN is required");
  return (state.ttsDatabase ??= postgres(process.env.DATABASE_DSN, {
    max: limits.DATABASE_POOL_SIZE,
    connect_timeout: 10,
    idle_timeout: 20,
    // Server notices can contain values from the query or a database trigger.
    onnotice: () => {},
    connection: { search_path: "public" },
  }));
}
