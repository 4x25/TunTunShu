// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  installUpstreamLogin: vi.fn((_ui: unknown) => false),
  capsule: {
    engaged: vi.fn(() => false),
    idleClick: vi.fn(),
    showIdle: vi.fn(),
  },
  detectUpstream: vi.fn<() => Promise<unknown>>(),
  runQuickEntry: vi.fn(),
}));

vi.mock("./upstream-login.ts", () => ({
  installUpstreamLogin: mocks.installUpstreamLogin,
}));
vi.mock("./capsule.ts", () => ({ TTS_UPSTREAM_UI: mocks.capsule }));
vi.mock("./quick-entry.ts", () => ({
  detectUpstream: mocks.detectUpstream,
  runQuickEntry: mocks.runQuickEntry,
}));
vi.mock("./config.ts", () => ({
  config: { baseUrl: "https://admin.example", key: "synthetic" },
}));

const topDescriptor = Object.getOwnPropertyDescriptor(window, "top");
const readyStateDescriptor = Object.getOwnPropertyDescriptor(document, "readyState");

function restoreProperty(target: object, name: string, descriptor: PropertyDescriptor | undefined) {
  if (descriptor) Object.defineProperty(target, name, descriptor);
  else Reflect.deleteProperty(target, name);
}

afterEach(() => {
  restoreProperty(window, "top", topDescriptor);
  restoreProperty(document, "readyState", readyStateDescriptor);
  mocks.installUpstreamLogin.mockClear();
  mocks.detectUpstream.mockReset();
  mocks.runQuickEntry.mockClear();
  mocks.capsule.engaged.mockClear();
  mocks.capsule.idleClick.mockClear();
  mocks.capsule.showIdle.mockClear();
  vi.resetModules();
});

function completeDocument() {
  Object.defineProperty(document, "readyState", {
    value: "complete",
    configurable: true,
  });
}

it("mounts quick entry in the top frame", async () => {
  completeDocument();
  mocks.detectUpstream.mockResolvedValue({ siteType: "new_api", name: "Top" });
  await import("./main.ts");

  await vi.waitFor(() => expect(mocks.detectUpstream).toHaveBeenCalledOnce());
  expect(mocks.installUpstreamLogin).toHaveBeenCalledExactlyOnceWith(mocks.capsule);
  expect(mocks.capsule.showIdle).toHaveBeenCalledOnce();
});

it("covers embedded frames without mounting quick entry or showing the capsule", async () => {
  completeDocument();
  Object.defineProperty(window, "top", { value: {}, configurable: true });
  await import("./main.ts");
  await Promise.resolve();

  expect(mocks.installUpstreamLogin).toHaveBeenCalledExactlyOnceWith(null);
  expect(mocks.detectUpstream).not.toHaveBeenCalled();
  expect(mocks.capsule.showIdle).not.toHaveBeenCalled();
});
