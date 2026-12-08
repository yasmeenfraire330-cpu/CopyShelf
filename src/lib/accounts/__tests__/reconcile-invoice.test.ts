import { afterEach, beforeEach, expect, test } from "bun:test";

import { reconcileInvoice } from "../../../../scripts/reconcile-invoice";
import { bindReferenceToSubscription, issuePurchaseReference } from "../purchases";
import { setCopyShelfPricesForTests } from "../prices";
import { FakeDb } from "./fake-db";

beforeEach(() => setCopyShelfPricesForTests(null));
afterEach(() => setCopyShelfPricesForTests(null));

test("reconcile grants a stored invoice once and a second run adds no purchases row", async () => {
  const fake = new FakeDb();
  const accountId = "00000000-0000-4000-8000-000000000001";
  fake.users.push({
    id: accountId,
    email: "merchant@example.com",
    password_hash: "hash",
    is_pro: false,
    created_at: new Date().toISOString(),
  });
  const issued = await issuePurchaseReference(fake.sql, accountId);
  if (!issued.ok) throw new Error("could not issue test reference");
  const reference = fake.purchaseReferences[0];
  if (!reference) throw new Error("missing test reference");
  await bindReferenceToSubscription(
    fake.sql,
    String(reference.id),
    "sub_reconcile",
    "cs_reconcile",
  );

  const eventId = "evt_reconcile_invoice";
  fake.stripeEvents.push({
    id: 1,
    event_id: eventId,
    type: "invoice.paid",
    customer_id: "cus_reconcile",
    subscription_id: "sub_reconcile",
    email: "merchant@example.com",
    event_created: 1_700_000_000,
    payload: {
      id: "in_reconcile",
      status: "paid",
      amount_paid: 1200,
      currency: "usd",
      customer: "cus_reconcile",
      subscription: "sub_reconcile",
      lines: { data: [{ price: { id: "price_1UhIQpLthLGuGXfz4Hryk2F9" } }] },
    },
  });

  const first = await reconcileInvoice(fake.sql, eventId);
  expect(first).toEqual({ ok: true, applied: true, matched: 1 });
  expect(fake.users[0]?.is_pro).toBe(true);
  expect(fake.purchases).toHaveLength(1);

  await reconcileInvoice(fake.sql, eventId);
  expect(fake.purchases).toHaveLength(1);
});
