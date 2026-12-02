export function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function taggedError(message: string, kind: string) {
  return Object.assign(new Error(message), { kind });
}

export function responseMessage(
  json: { message?: unknown; error?: unknown } | null,
  fallback: string,
) {
  const message = json?.message || json?.error;
  return typeof message === "string" && message ? message : fallback;
}

export function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}
