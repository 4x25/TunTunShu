import { installUpstreamLogin } from "./upstream-login.ts";
import { TTS_UPSTREAM_UI as capsule } from "./capsule.ts";
import { detectUpstream, runQuickEntry } from "./quick-entry.ts";
import { config } from "./config.ts";

const topFrame = window.top === window;
const handlingLogin = installUpstreamLogin(topFrame ? capsule : null);

async function mount() {
  if (!topFrame || handlingLogin || capsule.engaged() || location.origin === config.baseUrl) return;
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
