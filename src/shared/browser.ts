export const VIEWPORT = { width: 1440, height: 900 } as const;

export type BrowserStatus = {
  sessionId: string;
  pageVersion: number;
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

export function browserHeaders(session: Pick<BrowserStatus, "sessionId" | "pageVersion">) {
  return {
    "X-TTS-Browser-Session": session.sessionId,
    "X-TTS-Browser-Page": String(session.pageVersion),
  };
}

export type BrowserAction =
  | { action: "click"; x: number; y: number }
  | { action: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { action: "key"; key: string; code?: string; modifiers?: number }
  | { action: "text"; text: string }
  | { action: "back" | "forward" | "reload" };

export type NetworkCheck = { sameIp: boolean; sameUserAgent: boolean; checkedAt: string };
