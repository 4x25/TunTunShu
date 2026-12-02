export interface UpstreamReply<T = unknown> {
  success?: boolean;
  code?: string;
  message?: string;
  error?: string;
  data?: T;
}

export interface UpstreamUser {
  id: number | string;
  username?: string;
}

export interface DashboardBundle {
  user: UpstreamUser;
  access_token: string;
  access_expires_at: number;
}

export interface DashboardAuth {
  mode: "legacy" | "modern";
  userId: string;
  user: UpstreamUser;
  dashboardToken: string | null;
  accessExpiresAt: number | null;
}

export interface TokenGrant {
  scopes: string[];
  expires_at: number;
}
