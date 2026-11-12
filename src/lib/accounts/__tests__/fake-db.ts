import type { Row, Sql } from "~/lib/accounts/types";

/**
 * A tiny in-memory stand-in for the pieces of Postgres the accounts core uses.
 *
 * The accounts modules take a `Sql` tagged-template function, so tests can pass
 * this instead of a real database. It implements only the handful of statements
 * those modules issue — including the unique lower(email) index and the
 * foreign-key-style ownership checks that make the duplicate-email and per-account
 * counting behaviour real rather than assumed.
 */

function normalise(strings: TemplateStringsArray): string {
  return strings
    .join(" ? ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function asTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return new Date(String(value)).getTime();
}

function duplicateKeyError(message: string): Error {
  return Object.assign(new Error(message), { code: "23505" });
}

export class FakeDb {
  users: Row[] = [];
  sessions: Row[] = [];
  generations: Row[] = [];
  /** Every statement text that reached the fake, in order (for "no query ran" assertions). */
  statements: string[] = [];
  /** When set, any matching statement throws — used to simulate storage failures. */
  failOn: RegExp | null = null;
  private nextId = 1;

  private id(): string {
    const value = this.nextId++;
    return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
  }

  readonly sql: Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => this.run(strings, values)) as Sql;

  private async run(strings: TemplateStringsArray, values: unknown[]): Promise<Row[]> {
    const text = normalise(strings);
    this.statements.push(text);

    if (this.failOn && this.failOn.test(text)) {
      throw new Error("simulated database failure");
    }

    // Schema DDL is a no-op: the tables always exist here.
    if (text.startsWith("create ") || text.startsWith("alter ")) return [];

    // --- users -------------------------------------------------------------
    if (text.startsWith("insert into users")) {
      const email = String(values[0]);
      const passwordHash = String(values[1]);
      if (this.users.some((user) => String(user.email).toLowerCase() === email.toLowerCase())) {
        throw duplicateKeyError("duplicate key value violates unique constraint users_email_key");
      }
      const row: Row = {
        id: this.id(),
        email,
        password_hash: passwordHash,
        is_pro: false,
        created_at: new Date().toISOString(),
      };
      this.users.push(row);
      return [{ id: row.id, email: row.email, is_pro: false, created_at: row.created_at }];
    }

    if (text.startsWith("select id from users where email = ?")) {
      const email = String(values[0]).toLowerCase();
      return this.users
        .filter((user) => String(user.email).toLowerCase() === email)
        .slice(0, 1)
        .map((user) => ({ id: user.id }));
    }

    if (text.startsWith("select id, email, password_hash, is_pro, created_at from users where email = ?")) {
      const email = String(values[0]).toLowerCase();
      return this.users
        .filter((user) => String(user.email).toLowerCase() === email)
        .slice(0, 1);
    }

    if (text.startsWith("update users set is_pro = true, stripe_customer_id = coalesce")) {
      // checkout.session.completed: flag + persist the Stripe ids when present
      // (a null id keeps whatever is already stored, like the real coalesce).
      const customerId = values[0] == null ? null : String(values[0]);
      const subscriptionId = values[1] == null ? null : String(values[1]);
      const email = String(values[2]).toLowerCase();
      const matched = this.users.filter((user) => String(user.email).toLowerCase() === email);
      for (const user of matched) {
        user.is_pro = true;
        if (customerId !== null) user.stripe_customer_id = customerId;
        if (subscriptionId !== null) user.stripe_subscription_id = subscriptionId;
      }
      return matched.map((user) => ({ id: user.id }));
    }

    if (text.startsWith("update users set is_pro = false where stripe_customer_id = ?")) {
      const customerId = String(values[0]);
      const matched = this.users.filter((user) => user.stripe_customer_id === customerId);
      for (const user of matched) user.is_pro = false;
      return matched.map((user) => ({ id: user.id }));
    }

    if (text.startsWith("update users set is_pro = false where stripe_subscription_id = ?")) {
      const subscriptionId = String(values[0]);
      const matched = this.users.filter((user) => user.stripe_subscription_id === subscriptionId);
      for (const user of matched) user.is_pro = false;
      return matched.map((user) => ({ id: user.id }));
    }

    if (text.startsWith("update users set is_pro = false where lower(email) = ?")) {
      // customer.subscription.deleted, email fallback path.
      const email = String(values[0]).toLowerCase();
      const matched = this.users.filter((user) => String(user.email).toLowerCase() === email);
      for (const user of matched) user.is_pro = false;
      return matched.map((user) => ({ id: user.id }));
    }

    // --- sessions ----------------------------------------------------------
    if (text.startsWith("insert into sessions")) {
      const [tokenHash, userId, createdAt, expiresAt] = values;
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error("insert or update on table sessions violates foreign key constraint");
      }
      this.sessions.push({
        token_hash: String(tokenHash),
        user_id: String(userId),
        created_at: String(createdAt),
        expires_at: String(expiresAt),
      });
      return [];
    }

    if (text.startsWith("select s.expires_at, u.id, u.email, u.is_pro, u.created_at from sessions s")) {
      const tokenHash = String(values[0]);
      const session = this.sessions.find((row) => row.token_hash === tokenHash);
      if (!session) return [];
      const user = this.users.find((candidate) => candidate.id === session.user_id);
      if (!user) return [];
      return [
        {
          expires_at: session.expires_at,
          id: user.id,
          email: user.email,
          is_pro: user.is_pro === true,
          created_at: user.created_at,
        },
      ];
    }

    if (text.startsWith("delete from sessions where token_hash = ?")) {
      const tokenHash = String(values[0]);
      const removed = this.sessions.filter((row) => row.token_hash === tokenHash);
      this.sessions = this.sessions.filter((row) => row.token_hash !== tokenHash);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    if (text.startsWith("delete from sessions where expires_at <= ?")) {
      const now = asTime(values[0]);
      const removed = this.sessions.filter((row) => asTime(row.expires_at) <= now);
      this.sessions = this.sessions.filter((row) => asTime(row.expires_at) > now);
      return removed.map((row) => ({ token_hash: row.token_hash }));
    }

    // --- generations -------------------------------------------------------
    if (text.startsWith("select count(*)::int as used from generations")) {
      const userId = String(values[0]);
      const since = asTime(values[1]);
      const used = this.generations.filter(
        (row) => row.user_id === userId && asTime(row.created_at) >= since,
      ).length;
      return [{ used }];
    }

    if (text.startsWith("insert into generations")) {
      const [userId, inputs, outputs] = values;
      if (!this.users.some((user) => user.id === userId)) {
        throw new Error("insert or update on table generations violates foreign key constraint");
      }
      const row: Row = {
        id: this.id(),
        user_id: String(userId),
        inputs: JSON.parse(String(inputs)) as unknown,
        outputs: JSON.parse(String(outputs)) as unknown,
        created_at: new Date().toISOString(),
      };
      this.generations.push(row);
      return [{ id: row.id }];
    }

    if (text.startsWith("select id, inputs, outputs, created_at from generations")) {
      const userId = String(values[0]);
      const limit = Number(values[1]);
      return this.generations
        .filter((row) => row.user_id === userId)
        .sort((a, b) => asTime(b.created_at) - asTime(a.created_at))
        .slice(0, limit);
    }

    throw new Error(`FakeDb does not implement this statement: ${text.slice(0, 120)}`);
  }
}
