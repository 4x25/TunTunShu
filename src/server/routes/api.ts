import { readEnv } from "../env.ts";
import { adminApi } from "../auth.ts";
import { resources } from "../resources.ts";

const api = adminApi(readEnv().AUTH_KEY);
api.get("/health", (c) => c.json({ status: "ok" }));
api.route("/", resources);
export default api;
