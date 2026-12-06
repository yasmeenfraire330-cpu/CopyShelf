import { describe, expect, test } from "bun:test";

import { createRequestLogger, resolveRequestId } from "../request-log";

describe("request IDs", () => {
  test("accepts a safe inbound ID", () => {
    expect(resolveRequestId("req_ABC-123:45.6")).toBe("req_ABC-123:45.6");
  });

  test("generates an ID when the inbound value is absent or unsafe", () => {
    expect(resolveRequestId(undefined, () => "generated-id")).toBe("generated-id");
    expect(resolveRequestId("bad id\nforged-line", () => "generated-id")).toBe("generated-id");
  });
});

describe("structured request logging", () => {
  test("every line carries the scope and request ID, including failures", () => {
    const lines: { level: string; body: Record<string, unknown> }[] = [];
    const log = createRequestLogger("generation", "req-live-check", (level, line) => {
      lines.push({
        level,
        body: JSON.parse(line) as Record<string, unknown>,
      });
    });

    log.info("started", { stage: "test" });
    log.warn("refused", { code: "account_cap" });
    log.error("failed", new Error("database unavailable"), { stage: "save" });

    expect(lines.map((line) => line.level)).toEqual(["info", "warn", "error"]);
    for (const line of lines) {
      expect(line.body.requestId).toBe("req-live-check");
      expect(line.body.scope).toBe("generation");
      expect(line.body.service).toBe("copyshelf");
    }
    expect(lines[2]?.body.error).toEqual({
      name: "Error",
      message: "database unavailable",
    });
  });
});
