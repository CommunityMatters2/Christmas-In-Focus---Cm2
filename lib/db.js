// lib/db.js — connects to the Supabase Postgres database and creates the table
// the first time it's needed (so there's no separate "set up the database" step).
//
// Only ONE table: bookings. The list of slots comes from public/config.js.
// A slot is "taken" when it has a booking that isn't cancelled.
//
// DATABASE_URL = Supabase → Connect → "Transaction pooler" connection string
// (port 6543), which suits Vercel's short-lived serverless functions.
import postgres from "postgres";

let sql = null;
let schemaReady = false;

function getSql() {
  if (!sql) {
    const url = (process.env.DATABASE_URL || "").trim();
    if (!url) {
      throw new Error("DATABASE_URL is not set. Add the Supabase transaction-pooler connection string to your environment variables.");
    }
    // Check the shape ourselves so a bad value never gets printed (with its password) into the logs.
    if (!/^postgres(ql)?:\/\/[^\s]+@[^\s]+$/.test(url)) {
      throw new Error("DATABASE_URL looks wrong. It must start with postgresql:// (copy the full Supabase transaction-pooler URI).");
    }
    sql = postgres(url, {
      ssl: "require",
      prepare: false,   // required by Supabase's transaction pooler
      max: 1,           // one connection per serverless instance
      idle_timeout: 20,
      connect_timeout: 8,
      onnotice: () => {}, // hide harmless "already exists, skipping" notices
    });
  }
  return sql;
}

async function ensureSchema(sql) {
  await sql`
    CREATE TABLE IF NOT EXISTS bookings (
      code          text PRIMARY KEY,
      slot_id       text NOT NULL,
      date          text NOT NULL,
      time          text NOT NULL,
      parent_name   text NOT NULL,
      email         text NOT NULL,
      phone         text NOT NULL,
      members       int  NOT NULL CHECK (members BETWEEN 1 AND 20),
      family_name   text NOT NULL DEFAULT '',
      notes         text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 200),
      status        text NOT NULL DEFAULT 'booked'
                    CONSTRAINT bookings_status_check
                    CHECK (status IN ('pending_payment', 'booked', 'checked_in', 'cancelled')),
      created_at    timestamptz NOT NULL DEFAULT now(),
      checked_in_at timestamptz,
      cancelled_at  timestamptz
    )`;

  // --- Payment + email tracking (added later; safe to run on an existing table) ---
  // Families pay through the Stripe payment link in their email. Staff confirm it
  // in Stripe and press "Mark paid", which sets payment_status = 'paid'.
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid'`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS amount_cents int`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS family_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS office_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS email_error text`;
  // Emails staff send from the dashboard: "payment received", "payment reminder", "cancelled".
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS paid_email_count int NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminded_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reminder_count int NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS message_error text`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancel_email_count int NOT NULL DEFAULT 0`;
  // "It's picture week!" and "See you tomorrow!" emails.
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS week_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS week_email_count int NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS eve_emailed_at timestamptz`;
  await sql`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS eve_email_count int NOT NULL DEFAULT 0`;
  // An earlier version had a 'pending_payment' status; keep the rule accepting it
  // so old rows stay valid. New bookings are always 'booked' straight away.
  await sql`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'bookings_status_check'
          AND pg_get_constraintdef(oid) LIKE '%pending_payment%'
      ) THEN
        ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_status_check;
        ALTER TABLE bookings ADD CONSTRAINT bookings_status_check
          CHECK (status IN ('pending_payment', 'booked', 'checked_in', 'cancelled'));
      END IF;
    END $$`;
  // These two rules are what make double-booking impossible: the database
  // itself rejects a 2nd active booking for the same slot or the same email.
  // Cancelled bookings don't count, so cancelling frees both.
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_per_slot
    ON bookings (slot_id) WHERE status <> 'cancelled'`;
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_per_email
    ON bookings (email) WHERE status <> 'cancelled'`;

  // IMPORTANT for Supabase: its public "publishable/anon" key can read any table
  // that isn't locked down. Turning on Row Level Security with NO policies (and
  // revoking access) means only this server, using DATABASE_URL, can see bookings.
  await sql`ALTER TABLE bookings ENABLE ROW LEVEL SECURITY`;
  await sql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON TABLE bookings FROM anon, authenticated;
      END IF;
    END $$`;
}

// Is everything ensureSchema() makes already there? One quick read, so a normal
// cold start never runs ALTER TABLE (which would briefly lock the table).
// If you add something to ensureSchema(), check for it here too.
async function schemaIsCurrent(sql) {
  const [row] = await sql`
    SELECT
      EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('bookings')
                AND attname = 'eve_email_count' AND NOT attisdropped)
      AND to_regclass('bookings_one_per_slot') IS NOT NULL
      AND to_regclass('bookings_one_per_email') IS NOT NULL
      AND COALESCE((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('bookings')), false)
      AS current`;
  return row.current;
}

function withTimeout(promise, ms) {
  let t;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`Database did not answer within ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

async function ready(s) {
  if (schemaReady) return s`SELECT 1`; // proves the connection is still alive
  if (!(await schemaIsCurrent(s))) await ensureSchema(s);
  schemaReady = true;
}

// Use this in every API route: `const sql = await db();`
// A serverless instance can wake up holding a dead connection, and a query on it
// would wait forever. So check it first, and reconnect once if it doesn't answer.
export async function db() {
  for (let attempt = 1; ; attempt++) {
    const s = getSql();
    try {
      await withTimeout(ready(s), schemaReady ? 4000 : 12000);
      return s;
    } catch (err) {
      console.error(`Database check failed (attempt ${attempt}):`, err.message);
      if (sql === s) sql = null; // next getSql() opens a fresh connection
      s.end({ timeout: 5 }).catch(() => {}); // lets any running query finish
      if (attempt === 2) throw err;
    }
  }
}

// Did this error come from one of our unique rules? Returns its name, or null.
export function uniqueViolation(err) {
  if (err?.code !== "23505") return null;
  const text = `${err.constraint_name ?? ""} ${err.constraint ?? ""} ${err.message ?? ""}`;
  for (const name of ["bookings_one_per_slot", "bookings_one_per_email", "bookings_pkey"]) {
    if (text.includes(name)) return name;
  }
  return "unknown";
}
