// messages.js — the wording of the two emails staff send from the dashboard:
//   "paid"     → payment received, with the session details
//   "reminder" → payment is still due, with the payment link
// The dashboard preview AND the server (lib/email.js) both use this file, so what
// staff see in the preview is what the family receives. Edit the wording here.
import { EVENT } from "../config.js";
import { formatDate, formatMoney, formatTime, paymentUrl } from "./utils.js";

export const MESSAGE_KINDS = ["paid", "reminder"];

// `b` is a booking as the website sees it (camelCase).
// Returns { subject, eyebrow, title, blocks } where each block is one of:
//   { p: "text" }  { heading: "text" }  { rows: [[label, value], …] }
//   { link: { label, text, href } }     { signoff: ["line", …] }
export function buildMessage(kind, b) {
  const exact = formatMoney(b.amountCents ?? EVENT.priceCents); // $20.00
  const short = exact.replace(/\.00$/, "");                     // $20

  if (kind === "paid") {
    return {
      subject: `Payment received! You're all set for Christmas in Focus (${b.code})`,
      eyebrow: "Payment received",
      title: "You're all set!",
      blocks: [
        { p: "Hello," },
        { p: "It's official! Your payment has been received, and your family is all set for Christmas in Focus – Our Community Through Our Lens! 🎄✨" },
        { heading: "Your Session Details:" },
        { rows: [
          ["Date", formatDate(b.date)],
          ["Time", formatTime(b.time)],
          ["Location", EVENT.location],
          ["Payment", `${exact} – Paid in Full`],
        ] },
        { p: "Get your festive outfits ready, bring your brightest smiles, and let us capture the magic of Christmas with your family!" },
        { p: "We can't wait to see you! 📸" },
        { signoff: ["Happy Holidays,", "The CM2 Team", "Community Matters 2, Inc."] },
      ],
    };
  }
  if (kind === "reminder") {
    return {
      subject: `Payment reminder: secure your Christmas in Focus session (${b.code})`,
      eyebrow: "Friendly reminder",
      title: "Please complete your payment",
      blocks: [
        { p: "Hello," },
        { p: "We're excited to capture holiday memories with your family! 📸" },
        { p: `Just a friendly reminder that your ${short} payment is required to secure your photography session.` },
        { link: { label: "Payment Link", text: `Pay ${short} now`, href: paymentUrl(b.code, b.email) } },
        { p: "Due to limited availability, if payment is not received promptly, your time slot will be reopened for other families to book." },
        { p: "We look forward to seeing you!" },
        { signoff: ["Happy Holidays,", "The CM2 Team 🎄"] },
      ],
    };
  }
  throw new Error(`Unknown message: ${kind}`);
}

export function messageText({ blocks }) {
  return blocks.map((x) => {
    if (x.rows) return x.rows.map(([k, v]) => `${k}: ${v}`).join("\n");
    if (x.link) return `${x.link.label}: ${x.link.href}`;
    if (x.signoff) return x.signoff.join("\n");
    return x.heading ?? x.p;
  }).join("\n\n");
}
