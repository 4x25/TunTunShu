import { installUpstreamLogin } from "./upstream-login.ts";
import { TTS_UPSTREAM_UI as capsule } from "./capsule.ts";
import { detectUpstream, runQuickEntry } from "./quick-entry.ts";
import { config } from "./config.ts";
import { bootstrapSub2ApiLogin } from "./sub2api-login.ts";

installUpstreamLogin(capsule);
const handlingSub2ApiLogin = bootstrapSub2ApiLogin();

async function mount() {
  if (handlingSub2ApiLogin || capsule.engaged() || location.origin === config.baseUrl) return;
  const site = await detectUpstream();
  if (site && document.body && !capsule.engaged()) {
    capsule.idleClick(() => void runQuickEntry(site));
    capsule.showIdle();
  }
}

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", () => void mount(), {
    once: true,
  });
else void mount();
