// messages.js — the wording of the emails staff send from the dashboard:
//   "paid"     → payment received, with the session details
//   "reminder" → payment is still due, with the payment link
//   "cancelled" → the booking was cancelled (different wording if it was paid)
//   "week"     → "It's picture week!" (sent to every active booking)
//   "eve"      → "See you tomorrow!" (sent the day before the session)
// The dashboard preview AND the server (lib/email.js) both use this file, so what
// staff see in the preview is what the family receives. Edit the wording here.
import { EVENT } from "../config.js";
import { formatDate, formatMoney, formatTime, paymentUrl } from "./utils.js";

export const MESSAGE_KINDS = ["paid", "reminder", "cancelled", "week", "eve"];

const VENUE = "Community Matters 2, Inc., 50 North Hamilton Street, Poughkeepsie, NY 12601";
const firstName = (b) => String(b.parentName || "").trim().split(/\s+/)[0] || "there";

// `b` is a booking as the website sees it (camelCase).
// `base` is the site address, for links back to the booking page.
// Returns { subject, eyebrow, title, blocks } where each block is one of:
//   { p: "text" }  { heading: "text" }  { rows: [[label, value], …] }
//   { link: { label, text, href } }     { signoff: ["line", …] }
export function buildMessage(kind, b, base) {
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
  if (kind === "cancelled") {
    const paid = b.paymentStatus === "paid";
    return {
      subject: `Your Christmas in Focus session has been cancelled (${b.code})`,
      eyebrow: "Booking update",
      title: "Your session has been cancelled",
      blocks: [
        { p: "Hello," },
        { p: "Thank you for your interest in Christmas in Focus – Our Community Through Our Lens. We're writing to let you know that your photography session has been cancelled." },
        { heading: "Cancelled Session:" },
        { rows: [
          ["Date", formatDate(b.date)],
          ["Time", formatTime(b.time)],
          ["Booking code", b.code],
        ] },
        ...(paid ? [
          { p: `Our records show that you paid ${exact} for this session. Our team will contact you about your payment, or you can simply reply to this email and we'll be glad to help.` },
        ] : [
          { p: "Your time slot has been released. If you would still like to join us, you're warmly welcome to book another session while times are available." },
          { link: { label: "Book Another Time", text: "See open times", href: `${base}/` } },
          { p: "If you have already made a payment, please reply to this email so we can help." },
        ]),
        { p: "If you added this session to your calendar, please remove it. If you have any questions or believe this was a mistake, just reply to this email." },
        { p: "We're sorry we won't be seeing you for this session, and we wish you and your family a joyful holiday season. 🎄" },
        { signoff: ["Warm wishes,", "The CM2 Team", "Community Matters 2, Inc."] },
      ],
    };
  }
  if (kind === "week") {
    return {
      subject: "🎄 Christmas in Focus – It's Picture Week! 📸",
      eyebrow: "It's picture week",
      title: "It's Picture Week!",
      blocks: [
        { p: `Hi ${firstName(b)},` },
        { p: "The countdown is over – it's picture week! 🎄✨" },
        { p: "Thank you for booking your Christmas in Focus photography session with us. We can't wait to see you and your family this week!" },
        { p: "Be on the lookout for a friendly reminder with your scheduled date and time the day before your session." },
        { p: "Get your festive outfits and holiday smiles ready! 📸" },
        { signoff: ["Happy Holidays,", "The CM2 Team"] },
      ],
    };
  }
  if (kind === "eve") {
    return {
      subject: "🎄 Christmas in Focus – See You Tomorrow! 📸",
      eyebrow: "See you tomorrow",
      title: "See You Tomorrow!",
      blocks: [
        { p: `Hi ${firstName(b)},` },
        { p: "It's almost time to capture some Christmas magic! 🎄✨ We can't wait to see you and your family tomorrow for Christmas in Focus!" },
        { heading: "Your Session Details:" },
        { rows: [
          ["Date", formatDate(b.date)],
          ["Time", formatTime(b.time)],
          ["Number of Family Members", String(b.members)],
          ["Location", VENUE],
        ] },
        { p: `Please arrive ${EVENT.arriveEarlyMinutes} minutes before your scheduled session to allow time for check-in.` },
        { p: "Bring your festive outfits, brightest smiles, and holiday cheer! We look forward to capturing beautiful memories with your family. 📸" },
        { signoff: ["Happy Holidays,", "The CM2 Team"] },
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
