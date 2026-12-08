import { pathToFileURL } from "node:url";

import { sql } from "../src/db";
import {
  applyInvoiceGrant,
  type StripeEventResult,
} from "../src/lib/accounts/stripe-webhook";
import type { Row, Sql } from "../src/lib/accounts/types";

/**
 * Re-apply one paid-invoice payload already stored by the webhook, through the
 * ordinary invoice grant path. Usage: bun scripts/reconcile-invoice.ts <event-id>
 */
export async function reconcileInvoice(db: Sql, eventId: string): Promise<StripeEventResult> {
  const rows = await db<Row>`
    select event_id, type, event_created, payload
      from stripe_events
     where event_id = ${eventId}
     limit 1
  `;
  const row = rows[0];
  if (!row) throw new Error(`No stripe_events row found for ${eventId}`);

  const type = typeof row.type === "string" ? row.type : "";
  if (type !== "invoice.paid" && type !== "invoice.payment_succeeded") {
    throw new Error(`Event ${eventId} is not a paid-invoice event`);
  }
  const payload = row.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(`Event ${eventId} has no stored invoice payload`);
  }
  const storedEventId = typeof row.event_id === "string" ? row.event_id : eventId;
  const created = row.event_created == null ? null : Number(row.event_created);

  return applyInvoiceGrant(
    db,
    type,
    payload as Record<string, unknown>,
    storedEventId,
    created !== null && Number.isFinite(created) ? created : null,
  );
}

async function main(): Promise<void> {
  const eventId = process.argv[2]?.trim() ?? "";
  if (!eventId) {
    throw new Error("Usage: bun scripts/reconcile-invoice.ts <stripe-event-id>");
  }
  const result = await reconcileInvoice(sql() as unknown as Sql, eventId);
  console.log(JSON.stringify(result));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
