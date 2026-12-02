import { installUpstreamLogin } from "./upstream-login.js";
import { TTS_UPSTREAM_UI as capsule } from "./capsule.js";
import { detectNewApi, runQuickEntry } from "./quick-entry.ts";

installUpstreamLogin(capsule);

async function mount() {
  if (
    !capsule.engaged() &&
    (await detectNewApi()) &&
    document.body &&
    !capsule.engaged()
  ) {
    capsule.idleClick(runQuickEntry);
    capsule.showIdle();
  }
}

if (document.readyState === "loading")
  document.addEventListener("DOMContentLoaded", () => void mount(), {
    once: true,
  });
else void mount();
