export class ApiError extends Error {
  constructor(
    public status: number,
    public payload: unknown,
  ) {
    super("AgentCI HTTP " + status + " " + JSON.stringify(payload));
  }
}

export function client(
  token: string,
  base = process.env.AGENTCI_URL ?? "http://127.0.0.1:8787",
) {
  return async <T>(
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> => {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer " + token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const result = await response.json();
    if (!response.ok) throw new ApiError(response.status, result);
    return result as T;
  };
}
