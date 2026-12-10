// /api/admin — everything staff do.
//   GET                                   → all bookings (must be logged in)
//   POST { action: "login", password }    → sets the login cookie
//   POST { action: "logout" }             → clears it
//   POST { action: "checkin", code }
//   POST { action: "uncheckin", code }  → undo a check-in (back to "booked")
//   POST { action: "cancel",  code }      → frees the slot + email automatically
//                                           (does NOT refund; staff refund in Stripe.
//                                           Sends no email; use "message" for that)
//   POST { action: "notes",   code, notes }
//   POST { action: "paid",    code }      → staff confirmed the $20 in Stripe
//   POST { action: "unpaid",  code }      → undo "paid"
//   POST { action: "resend",  code }      → send both booking emails again
//   POST { action: "message", code, kind, expectedCount }
//                                         → kind "paid" (payment received), "reminder"
//                                           (payment due) or "cancelled" email to the family
//   POST { action: "testemail" }          → send a test email to the office
import { db } from "../lib/db.js";
import { emailConfigured, sendBookingEmails, sendStaffMessage, sendTestEmail } from "../lib/email.js";
import { checkPassword, isAdmin, loginCookie, logoutCookie } from "../lib/auth.js";
import { fail, json, readJson, route, toBooking } from "../lib/http.js";
import { MESSAGE_KINDS } from "../public/js/messages.js";
import { CODE_PATTERN, normalizeCode } from "../public/js/utils.js";

const notLoggedIn = () => fail(401, "unauthorized", "Please sign in.");

export const GET = route(async (request) => {
  if (!isAdmin(request)) return notLoggedIn();
  const sql = await db();
  const rows = await sql`SELECT * FROM bookings ORDER BY date, time, created_at`;
  return json({ bookings: rows.map(toBooking), emailConfigured: emailConfigured() });
});

export const POST = route(async (request) => {
  const body = await readJson(request);

  if (body.action === "login") {
    if (!checkPassword(body.password)) {
      await new Promise((r) => setTimeout(r, 800)); // slow down password guessing
      return fail(401, "bad_password", "That password isn't right.");
    }
    return json({ ok: true }, 200, { "set-cookie": loginCookie() });
  }

  if (body.action === "logout") {
    return json({ ok: true }, 200, { "set-cookie": logoutCookie() });
  }

  if (!isAdmin(request)) return notLoggedIn();

  if (body.action === "testemail") {
    try {
      const to = await sendTestEmail(request);
      return json({ ok: true, to });
    } catch (err) {
      console.error(err);
      return fail(502, "email_failed", `Test email failed: ${err.message}`);
    }
  }

  const code = normalizeCode(body.code);
  if (!CODE_PATTERN.test(code)) return fail(400, "invalid", "Missing booking code.");
  const sql = await db();
  let rows;

  if (body.action === "checkin") {
    rows = await sql`
      UPDATE bookings SET status = 'checked_in', checked_in_at = now()
      WHERE code = ${code} AND status = 'booked' RETURNING *`;
  } else if (body.action === "uncheckin") {
    rows = await sql`
      UPDATE bookings SET status = 'booked', checked_in_at = NULL
      WHERE code = ${code} AND status = 'checked_in' RETURNING *`;
  } else if (body.action === "cancel") {
    rows = await sql`
      UPDATE bookings SET status = 'cancelled', cancelled_at = now()
      WHERE code = ${code} AND status <> 'cancelled' RETURNING *`;
  } else if (body.action === "paid") {
    rows = await sql`
      UPDATE bookings SET payment_status = 'paid', paid_at = now()
      WHERE code = ${code} AND status <> 'cancelled' AND payment_status <> 'paid' RETURNING *`;
  } else if (body.action === "unpaid") {
    rows = await sql`
      UPDATE bookings SET payment_status = 'unpaid', paid_at = NULL, paid_emailed_at = NULL
      WHERE code = ${code} AND payment_status = 'paid' RETURNING *`;
  } else if (body.action === "message") {
    const expected = body.expectedCount;
    if (!MESSAGE_KINDS.includes(body.kind) || !Number.isInteger(expected) || expected < 0) {
      return fail(400, "invalid", "Unknown email.");
    }
    const result = await sendStaffMessage(sql, code, body.kind, expected, request);
    if (result.conflict) return fail(409, "no_change", "Not sent: this booking just changed, or this email was already sent. Check the latest details and try again.");
    if (result.error) return fail(502, "email_failed", `Email failed: ${result.error}`);
    rows = [result.row];
  } else if (body.action === "resend") {
    const [row] = await sql`SELECT * FROM bookings WHERE code = ${code} AND status <> 'cancelled'`;
    if (!row) return fail(409, "no_change", "Only active bookings can be emailed.");
    const result = await sendBookingEmails(sql, row, request);
    if (!result.familySent || !result.officeSent) {
      return fail(502, "email_failed", `Some emails failed: ${result.row.email_error || "unknown error"}`);
    }
    rows = [result.row];
  } else if (body.action === "notes") {
    const notes = typeof body.notes === "string" ? body.notes.trim().slice(0, 200) : "";
    rows = await sql`UPDATE bookings SET notes = ${notes} WHERE code = ${code} RETURNING *`;
  } else {
    return fail(400, "invalid", "Unknown action.");
  }

  if (!rows.length) return fail(409, "no_change", "That booking couldn't be updated. It may have changed already. Refresh and try again.");
  return json({ booking: toBooking(rows[0]) });
});
