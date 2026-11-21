import { createHmac } from "node:crypto";
import net from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { FakeDb } from "./fake-db";
import { STRIPE_WEBHOOK_PATH, setWebhookDatabaseForTests } from "../stripe-webhook";
import { issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests, type AllowlistedPrice } from "../prices";
// The real serving-layer dispatch. serve.ts only binds port 3000 when it is the
// entry point (import.meta.main), so importing it here starts no server — the
// tests bind the same exported `handleRequest` on their own ephemeral port.
import { handleRequest } from "../../../../serve";

/**
 * BUG-1 regression tests — the webhook HTTP serving path (serve.ts).
 *
 * BUG-1 (pre-deployment report 2026-11-14 §4): `secure(handleStripeWebhookRequest(req))`
 * handed the security wrapper a Promise, not a Response — the client got an empty
 * 200 for every delivery, and when the request stream was torn down after that
 * premature response, the handler's aborted body read rejected UNHANDLED and Bun
 * exited, killing the whole server. The fix awaits the handler inside try/catch
 * before wrapping: 400 on a signature failure, 200 on success, 500 on an
 * unexpected rejection — and the server survives all of them.
 *
 * These tests drive the REAL dispatch over real HTTP (an ephemeral Bun.serve
 * bound to `handleRequest` from serve.ts), with the webhook database swapped for
 * the in-memory fake via `setWebhookDatabaseForTests`, so nothing here touches
 * the network or a real Stripe secret. The serving-secret is a throwaway test
 * value, saved/restored around the run so no other suite sees it.
 */

const SECRET = "whsec_serving_regression_not_a_real_one";
const ACCOUNT_EMAIL = "serving-regression@example.com";

const TEST_PRICES: Record<string, AllowlistedPrice> = {
  price_test_monthly: { product: "prod_test_pro", amount: 1200, currency: "usd" },
};

/** Stripe's signature header: HMAC over `${timestamp}.${payload}` (T-round pattern). */
function signedPayload(payload: string, secret: string = SECRET, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret).update(`${String(t)}.${payload}`).digest("hex");
  return `t=${String(t)},v1=${signature}`;
}

const VALID_EVENT = JSON.stringify({
  id: "evt_serving_valid",
  type: "checkout.session.completed",
  created: Math.floor(Date.now() / 1000),
  // Since 2026-11-19 the endpoint is live-only: a real Stripe envelope always
  // carries `livemode`, and the handler refuses anything that is not exactly
  // true. Fixtures must therefore say which mode they are.
  livemode: true,
  data: {
    object: {
      object: "checkout.session",
      mode: "subscription",
      status: "complete",
      payment_status: "paid",
      customer_details: { email: ACCOUNT_EMAIL },
      customer: "cus_serving_regression",
      subscription: "sub_serving_regression",
    },
  },
});

function webhookUrl(server: Bun.Server, path = STRIPE_WEBHOOK_PATH): string {
  return `http://127.0.0.1:${String(server.port)}${path}`;
}

function postEvent(server: Bun.Server, payload: string, signatureHeader: string | null): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signatureHeader !== null) headers["stripe-signature"] = signatureHeader;
  return fetch(webhookUrl(server), { method: "POST", headers, body: payload });
}

let fake: FakeDb;
beforeEach(() => {
  fake = new FakeDb();
  // The webhook's HTTP path builds its own db handle; point it at the fake.
  setWebhookDatabaseForTests(fake.sql);
});

// --- console capture: the serving layer must log what happened to Stripe ----
const originalConsole = {
  error: console.error,
  log: console.log,
  warn: console.warn,
};
let errLines: string[];
let logLines: string[];
let warnLines: string[];

const savedWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const savedTestSecret = process.env.STRIPE_TEST_WEBHOOK_SECRET;
let server: Bun.Server;

beforeAll(() => {
  // A known secret (and no test-mode fallback) so signatures here decide the
  // outcome on their own.
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  delete process.env.STRIPE_TEST_WEBHOOK_SECRET;

  errLines = [];
  logLines = [];
  warnLines = [];
  console.error = (...args: unknown[]) => {
    errLines.push(args.map(String).join(" "));
  };
  console.log = (...args: unknown[]) => {
    logLines.push(args.map(String).join(" "));
  };
  console.warn = (...args: unknown[]) => {
    warnLines.push(args.map(String).join(" "));
  };

  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handleRequest });
});

afterAll(() => {
  server.stop(true);
  console.error = originalConsole.error;
  console.log = originalConsole.log;
  console.warn = originalConsole.warn;
  setWebhookDatabaseForTests(null);
  if (savedWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = savedWebhookSecret;
  if (savedTestSecret === undefined) delete process.env.STRIPE_TEST_WEBHOOK_SECRET;
  else process.env.STRIPE_TEST_WEBHOOK_SECRET = savedTestSecret;
});

/**
 * D3 fixture: the same checkout shape carrying a purchase reference and the
 * allowlisted price — the payload that actually grants through the serving path.
 */
function validDeliveryWithReference(token: string): { payload: string; header: string } {
  const event = {
    id: "evt_serving_valid",
    type: "checkout.session.completed",
    created: Math.floor(Date.now() / 1000),
    // #15 fail-closed gate: the endpoint applies live events only, so the
    // delivery must carry livemode: true to be processed at all.
    livemode: true,
    data: {
      object: {
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        payment_status: "paid",
        customer_details: { email: ACCOUNT_EMAIL },
        customer: "cus_serving_regression",
        subscription: "sub_serving_regression",
        amount_total: 1200,
        currency: "usd",
        line_items: { data: [{ price: { id: "price_test_monthly" } }] },
        client_reference_id: token,
      },
    },
  };
  const payload = JSON.stringify(event);
  return { payload, header: signedPayload(payload) };
}

function seededAccount(): void {
  fake.users.push({
    id: "00000000-0000-4000-8000-000000000001",
    email: ACCOUNT_EMAIL,
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
}

describe("BUG-1 webhook serving path (serve.ts dispatch)", () => {
  test("an invalid signature is answered 400 and the server keeps serving", async () => {
    seededAccount();

    // Signed with the wrong secret — the exact request that used to return an
    // empty 200 and kill the server after the response tore the stream down.
    const response = await postEvent(server, VALID_EVENT, signedPayload(VALID_EVENT, "whsec_wrong_secret"));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Signature check failed.");
    // Still wrapped by the security-headers layer.
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    // The server survives: the same endpoint answers again (405 = dispatch
    // intact for a non-POST), and a second bad signature is still a 400.
    const probe = await fetch(webhookUrl(server));
    expect(probe.status).toBe(405);
    const again = await postEvent(server, VALID_EVENT, signedPayload(VALID_EVENT, "whsec_wrong_secret"));
    expect(again.status).toBe(400);
    // The rejection was logged, not swallowed.
    expect(errLines.some((line) => line.includes("Stripe webhook rejected an event"))).toBe(true);
    // Nothing was applied.
    expect(fake.users[0]?.is_pro).toBe(false);
  });

  test("a handler rejection is answered 500, logged, and the server keeps serving", async () => {
    seededAccount();

    // Make the handler's promise reject the way production does: the request
    // body read aborts mid-flight (client gone / stream torn down). The
    // dispatch must catch it, log it, answer 500 — and never let the rejection
    // escape unhandled (pre-fix, that unhandled rejection was what killed the
    // process).
    const encoder = new TextEncoder();
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("{ \"id\": \"evt_rejected\""));
        controller.error(new Error("simulated request-stream failure (BUG-1)"));
      },
    });
    const rejecting = new Request(webhookUrl(server), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": signedPayload(VALID_EVENT),
      },
      body: broken,
      duplex: "half",
    });
    const response = await handleRequest(rejecting);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Webhook processing error.");
    expect(errLines.some((line) => line.includes("Stripe webhook handler failed unexpectedly"))).toBe(true);

    // And the live server still serves: signature failures still answer 400.
    const alive = await postEvent(server, VALID_EVENT, signedPayload(VALID_EVENT, "whsec_wrong_secret"));
    expect(alive.status).toBe(400);
  });

  test("a client that hangs up mid-body is survived (raw malformed POST)", async () => {
    seededAccount();

    // The production failure shape: a POST that declares more body than it
    // sends, then the connection dies while the handler is still reading.
    await new Promise<void>((resolve) => {
      const socket = net.connect({ port: server.port, host: "127.0.0.1" }, () => {
        socket.write(
          `POST ${STRIPE_WEBHOOK_PATH} HTTP/1.1\r\n` +
            "Host: 127.0.0.1\r\n" +
            "Content-Type: application/json\r\n" +
            "stripe-signature: t=1,v1=unsigned\r\n" +
            "Content-Length: 1000\r\n" +
            "\r\n" +
            '{"partial":',
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
      socket.on("error", () => resolve());
    });
    // Give the server a beat to surface the aborted read through the catch.
    await Bun.sleep(300);

    // The catch ran (the abort was logged, not left unhandled), and the
    // process is alive enough to keep answering.
    const probe = await fetch(webhookUrl(server));
    expect(probe.status).toBe(405);
    const again = await postEvent(server, VALID_EVENT, signedPayload(VALID_EVENT, "whsec_wrong_secret"));
    expect(again.status).toBe(400);
  });

  test("a valid signed delivery is processed normally", async () => {
    seededAccount();
    setCopyShelfPricesForTests(TEST_PRICES);
    // D3: the account signed in before paying; the delivery carries the
    // purchase reference issued to it and the allowlisted price.
    const issued = await issuePurchaseReference(fake.sql, String(fake.users[0]!.id));
    if (!issued.ok) throw new Error(`reference issue failed: ${issued.code}`);

    const delivery = validDeliveryWithReference(issued.token);
    const response = await postEvent(server, delivery.payload, delivery.header);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify({ received: true }));
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    // The event was actually applied through the serving path: Pro granted,
    // Stripe ids recorded, and the processing logged.
    expect(fake.users[0]?.is_pro).toBe(true);
    expect(fake.users[0]?.stripe_subscription_id).toBe("sub_serving_regression");
    expect(logLines.some((line) => line.includes("applied checkout.session.completed"))).toBe(true);
    setCopyShelfPricesForTests(null);
  });
});
