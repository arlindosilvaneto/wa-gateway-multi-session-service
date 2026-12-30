/** Stable error envelope for every proxy response. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    upstream?: { status: number; body: unknown };
  };
}

export function errorBody(code: string, message: string, upstream?: { status: number; body: unknown }): ErrorBody {
  return upstream ? { error: { code, message, upstream } } : { error: { code, message } };
}

/** Gateway call failed at the HTTP/transport layer. */
export class GatewayError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message?: string) {
    super(message ?? `Gateway request failed with status ${status}`);
    this.name = "GatewayError";
    this.status = status;
    this.body = body;
  }
}
