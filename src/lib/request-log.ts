export type RequestLogContext = Record<string, string | number | boolean | null | undefined>;

export type RequestLogger = {
  info: (message: string, context?: RequestLogContext) => void;
  warn: (message: string, context?: RequestLogContext) => void;
  error: (message: string, error?: unknown, context?: RequestLogContext) => void;
};

export type RequestScope = "signup" | "generation";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Accept a safe inbound correlation ID, or make one when it is absent/invalid. */
export function resolveRequestId(raw: unknown, generate: () => string = () => crypto.randomUUID()): string {
  const value = typeof raw === "string" ? raw.trim() : "";
  return REQUEST_ID_PATTERN.test(value) ? value : generate();
}

function errorDetails(error: unknown): { name: string; message: string } | undefined {
  if (error === undefined) return undefined;
  if (error instanceof Error) {
    return { name: error.name, message: error.message.slice(0, 1000) };
  }
  return { name: "Error", message: String(error).slice(0, 1000) };
}

/**
 * One JSON object per line. Callers pass only safe operational context: IDs,
 * outcome codes and counts — never credentials, keys or merchant product text.
 */
export function createRequestLogger(
  scope: RequestScope,
  requestId: string,
  emit: (level: "info" | "warn" | "error", line: string) => void = (level, line) => {
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  },
): RequestLogger {
  const write = (level: "info" | "warn" | "error", message: string, context?: RequestLogContext, error?: unknown) => {
    emit(
      level,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level,
        service: "copyshelf",
        scope,
        requestId,
        message,
        ...context,
        error: errorDetails(error),
      }),
    );
  };
  return {
    info: (message, context) => write("info", message, context),
    warn: (message, context) => write("warn", message, context),
    error: (message, error, context) => write("error", message, context, error),
  };
}

/** Resolve and return the ID on both the response header and the RPC result. */
export async function beginRequest(scope: RequestScope): Promise<{
  requestId: string;
  log: RequestLogger;
}> {
  let inbound: string | undefined;
  let headerError: unknown;
  try {
    const { getRequestHeader } = await import("@tanstack/react-start/server");
    inbound = getRequestHeader("x-request-id");
  } catch (error) {
    headerError = error;
  }
  const requestId = resolveRequestId(inbound);
  const log = createRequestLogger(scope, requestId);
  if (headerError) log.error("could not read inbound request ID", headerError);
  try {
    const { setResponseHeader } = await import("@tanstack/react-start/server");
    setResponseHeader("x-request-id", requestId);
  } catch (error) {
    log.error("could not set response request ID", error);
  }
  return { requestId, log };
}
