export const VIEWPORT = { width: 1024, height: 768 } as const;

export type BrowserStatus = {
  sessionId: string;
  status: "running" | "stopping";
  pid: number | null;
  currentUrl: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  networkCheck?: NetworkCheck;
  startedAt: string;
  lastUsedAt: string;
};

export type BrowserAction =
  | { action: "click"; x: number; y: number }
  | { action: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { action: "key"; key: string; code?: string; modifiers?: number }
  | { action: "text"; text: string }
  | { action: "back" | "forward" | "reload" };

export type NetworkCheck = { sameIp: boolean; sameUserAgent: boolean; checkedAt: string };
