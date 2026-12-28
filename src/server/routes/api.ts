import { readEnv } from "../env.ts";
import { adminApi } from "../auth.ts";
import { resources } from "../resources.ts";
import { logs } from "../logs.ts";
import { browser } from "../browser.ts";

const api = adminApi(readEnv().AUTH_KEY);
api.get("/health", (c) => c.json({ status: "ok" }));
api.route("/", resources);
api.route("/logs", logs);
api.route("/browser", browser);
export default api;
