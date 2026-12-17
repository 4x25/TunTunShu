import { verifySub2ApiUser } from "./sub2api.ts";

export async function completeSub2ApiLogin(accessToken: string, userId: string) {
  const user = await verifySub2ApiUser({ accessToken, userId });
  delete user.run_mode;
  sessionStorage.removeItem("refresh_token");
  sessionStorage.removeItem("token_expires_at");
  sessionStorage.removeItem("pending_auth_session");
  sessionStorage.removeItem("auth_expired");
  sessionStorage.setItem("auth_user", JSON.stringify(user));
  sessionStorage.setItem("auth_token", accessToken);
}
