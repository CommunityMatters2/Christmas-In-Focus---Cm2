// admin.js — runs admin.html.
// Logs in through /api/admin (the server sets a secure cookie), then loads all
// bookings and refreshes them every 15 seconds. Every button calls the server;
// the server re-checks the login cookie on every request.
//
// Payments: families pay through the Stripe payment link in their email. Staff
// find the payment in Stripe (the booking code is its "client reference ID")
// and press "Mark paid" here, which offers to email the payment confirmation.
import { api } from "./api.js";
import { EVENT } from "../config.js";
import { buildMessage } from "./messages.js";
import {
  STATUS_LABELS, configSlots, dayLabel, downloadFile, escapeHtml, formatDate, formatMoney, formatTime, paymentLabel,
} from "./utils.js";

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 15000;
const SEND_GAP_MS = 700; // pause between bulk emails (Resend limits sends per second)
const allSlots = configSlots();

let bookings = [];
let emailOn = true;
let timer = null;
let lastRendered = "";
let payFilter = "all";
let mail = null; // the open send dialog: { kind, list, first, sending, done }

const active = (b) => b.status !== "cancelled";
const isPaid = (b) => b.paymentStatus === "paid";
const isDue = (b) => active(b) && !isPaid(b);
const needsPaidEmail = (b) => active(b) && isPaid(b) && !b.paidEmailedAt;
const nameOf = (b) => b.familyName ? `${b.parentName} (${b.familyName})` : b.parentName;
const price = (b) => b.amountCents ?? EVENT.priceCents;
const sumMoney = (list) => formatMoney(list.reduce((s, b) => s + price(b), 0));
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const families = (n) => plural(n, "family", "families");
const shortDate = (iso) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const sentCount = (b, kind) => ({ paid: b.paidEmailCount, reminder: b.reminderCount, cancelled: b.cancelEmailCount,
  week: b.weekEmailCount, eve: b.eveEmailCount }[kind]) ?? 0;
// Tomorrow's date (YYYY-MM-DD) on this computer, for the "see you tomorrow" emails.
const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
const needsWeekEmail = (b) => active(b) && !b.weekEmailedAt;
const needsEveEmail = (b) => active(b) && b.date === tomorrow() && !b.eveEmailedAt;
const BULK = { paid: needsPaidEmail, reminder: isDue, week: needsWeekEmail, eve: needsEveEmail };
const post = (body) => api("/api/admin", { method: "POST", body });

// ---------- views ----------
function show(view) {
  for (const id of ["loading-view", "login-view", "dash-view"]) $(id).hidden = id !== view;
  $("topbar-actions").hidden = view !== "dash-view";
  if (view !== "dash-view") $("updated").textContent = "";
}

let toastTimer = null;
function flash(text, isError = false) {
  $("toast").textContent = text;
  $("toast").classList.toggle("error", isError);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").textContent = ""; }, isError ? 12000 : 6000);
}

function signedOut() {
  clearInterval(timer);
  timer = null;
  bookings = [];
  lastRendered = "";
  if ($("mail-dialog").open) $("mail-dialog").close();
  // Don't leave families' details in the page behind the sign-in form.
  for (const id of ["kpis", "alerts", "day-meters", "email-tasks", "day-tables", "print-sheet", "mail-recipients", "mail-preview"]) $(id).innerHTML = "";
  show("login-view");
}

// ---------- data ----------
async function loadBookings() {
  try {
    const data = await api("/api/admin");
    bookings = data.bookings;
    emailOn = data.emailConfigured;
    $("email-warning").textContent = emailOn ? "" :
      "Emails are OFF: RESEND_API_KEY isn't set in Vercel. Families get no emails. Add the key, then redeploy.";
    show("dash-view");
    $("updated").textContent = `· updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    // Redraw only when something changed, and never while a menu is open.
    const snapshot = JSON.stringify(data);
    if (snapshot !== lastRendered && !document.querySelector(".more[open]")) {
      lastRendered = snapshot;
      render();
    }
    if (!timer) timer = setInterval(() => { if (!document.hidden && !mail?.sending) loadBookings(); }, REFRESH_MS);
  } catch (err) {
    if (err.status === 401) {
      signedOut();
    } else {
      show("dash-view");
      flash(`Couldn't load bookings: ${err.message}`, true);
    }
  }
}

// ---------- login / logout ----------
$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  $("login-btn").disabled = true;
  try {
    await post({ action: "login", password: $("admin-password").value });
    $("admin-password").value = "";
    await loadBookings();
  } catch (err) {
    $("login-error").textContent = err.message;
  } finally {
    $("login-btn").disabled = false;
  }
});

$("logout-btn").addEventListener("click", async () => {
  await post({ action: "logout" }).catch(() => {});
  signedOut();
});

$("refresh-btn").addEventListener("click", loadBookings);

// ---------- render ----------
function render() {
  renderAlerts();
  renderKpis();
  renderDayMeters();
  renderEmailTasks();
  renderChips();
  renderBookings();
}

function renderAlerts() {
  const refunds = bookings.filter((b) => !active(b) && isPaid(b));
  const problems = bookings.filter((b) => b.messageError || (active(b) && b.emailError));
  const lines = [
    refunds.length && `${plural(refunds.length, "cancelled booking was", "cancelled bookings were")} already paid. Check refunds in Stripe: ${refunds.map(nameOf).join(", ")}.`,
    problems.length && `${plural(problems.length, "family has", "families have")} an email problem: ${problems.map(nameOf).join(", ")}. See the details in the list below.`,
  ].filter(Boolean);
  $("alerts").innerHTML = lines.map((l) => `<div class="message error">⚠ ${escapeHtml(l)}</div>`).join("");
}

function renderKpis() {
  const booked = bookings.filter(active);
  const paid = booked.filter(isPaid);
  const due = booked.filter(isDue);
  const left = allSlots.length - booked.length;
  const tiles = [
    { k: "Booked", n: booked.length, of: allSlots.length, s: `${booked.reduce((s, b) => s + Number(b.members), 0)} people expected` },
    { k: "Slots left", n: left, of: allSlots.length, s: left ? "Open for booking" : "Fully booked", dot: "seg-open" },
    { k: "Paid", n: paid.length, s: `${sumMoney(paid)} collected`, dot: "seg-paid" },
    { k: "Payment due", n: due.length, s: `${sumMoney(due)} outstanding`, dot: "seg-due" },
  ];
  $("kpis").innerHTML = tiles.map((t) => `
    <div class="kpi">
      <span class="k">${t.dot ? `<i class="${t.dot}"></i>` : ""}${t.k}</span>
      <span class="n">${t.n}${t.of ? ` <small>of ${t.of}</small>` : ""}</span>
      <span class="s">${escapeHtml(t.s)}</span>
    </div>`).join("");
}

function renderDayMeters() {
  const selected = $("day-filter").value;
  $("day-meters").innerHTML = EVENT.days.map((d) => {
    const on = bookings.filter((b) => b.date === d.date && active(b));
    const paid = on.filter(isPaid).length;
    const due = on.length - paid;
    const open = Math.max(0, d.times.length - on.length);
    const seg = (n, cls) => (n ? `<i class="${cls}" style="flex:${n}"></i>` : "");
    const detail = `${paid} paid, ${due} payment due, ${open} open`;
    return `
      <button class="day-meter" type="button" data-day="${d.date}" aria-pressed="${selected === d.date}" title="${detail}. Click to show only this day.">
        <span class="top"><strong>${escapeHtml(d.label)}</strong><span>${on.length} of ${d.times.length} booked · <b>${open} left</b></span></span>
        <span class="bar" role="img" aria-label="${detail}">${seg(paid, "seg-paid")}${seg(due, "seg-due")}${seg(open, "seg-open")}</span>
      </button>`;
  }).join("");
}

function renderEmailTasks() {
  const toConfirm = bookings.filter(needsPaidEmail);
  const due = bookings.filter(isDue);
  const last = due.map((b) => b.remindedAt).filter(Boolean).sort().pop();
  const week = bookings.filter(needsWeekEmail);
  const tmr = bookings.filter((b) => active(b) && b.date === tomorrow());
  const eve = bookings.filter(needsEveEmail);
  const task = (title, detail, kind, n, label, primary) => `
    <div class="task">
      <div><strong>${title}</strong><span>${escapeHtml(detail)}</span></div>
      ${n ? `<button class="btn small ${primary ? "" : "secondary"}" type="button" data-bulk="${kind}" ${emailOn ? "" : "disabled"}>${label}</button>` : ""}
    </div>`;
  $("email-tasks").innerHTML =
    task("Payment confirmations",
      toConfirm.length ? `${families(toConfirm.length)} paid but not emailed yet` : "Every paid family has been emailed ✓",
      "paid", toConfirm.length, `Email ${toConfirm.length} paid`, true) +
    task("Payment reminders",
      due.length ? `${families(due.length)} still to pay${last ? ` · last reminder ${shortDate(last)}` : " · not reminded yet"}` : "Nobody owes a payment ✓",
      "reminder", due.length, `Remind ${due.length} unpaid`, !last) +
    task("Picture week email",
      week.length ? `${families(week.length)} not sent "It's picture week!" yet` : "Every booked family has been sent it ✓",
      "week", week.length, `Email ${families(week.length)}`, true) +
    task("Tomorrow's sessions",
      !tmr.length ? "No sessions tomorrow"
        : eve.length ? `${families(eve.length)} booked for tomorrow still to get "See you tomorrow!"` : "Everyone booked for tomorrow has been reminded ✓",
      "eve", eve.length, `Remind ${eve.length} for tomorrow`, true);
}

const FILTERS = [
  ["all", "All booked", active],
  ["paid", "Paid", (b) => active(b) && isPaid(b)],
  ["due", "Payment due", isDue],
  ["cancelled", "Cancelled", (b) => !active(b)],
];

function renderChips() {
  $("pay-filter").innerHTML = FILTERS.map(([id, label, test]) =>
    `<button class="chip" type="button" data-filter="${id}" aria-pressed="${payFilter === id}">${label} (${bookings.filter(test).length})</button>`).join("");
}

function matchesSearch(b, q) {
  if (!q) return true;
  return [b.parentName, b.familyName, b.code, b.email, b.phone].some((v) => String(v || "").toLowerCase().includes(q));
}

function renderBookings() {
  const q = $("search").value.trim().toLowerCase();
  const test = FILTERS.find(([id]) => id === payFilter)[2];
  const dayPick = $("day-filter").value;

  $("day-tables").innerHTML = EVENT.days.filter((d) => !dayPick || d.date === dayPick).map((day) => {
    const all = bookings.filter((b) => b.date === day.date);
    const taken = new Set(all.filter(active).map((b) => b.time));
    const open = day.times.filter((t) => !taken.has(t));
    const rows = all.filter((b) => test(b) && matchesSearch(b, q)).sort((a, b) => a.time.localeCompare(b.time));
    const showOpen = payFilter === "all" && !q;
    const list = rows.map(rowHtml).join("")
      + (rows.length || (showOpen && open.length) ? "" : `<p class="empty">${q ? "No matches." : "Nothing here."}</p>`)
      + (showOpen && open.length ? `<div class="open-times"><b>Open times:</b> ${open.map(formatTime).join(" · ")}</div>` : "");
    return `
      <section class="day-section" aria-label="${escapeHtml(formatDate(day.date))}">
        <div class="day-head"><h2>${escapeHtml(formatDate(day.date))}</h2><p>${taken.size} booked · ${open.length} left</p></div>
        <div class="day-list">${list}</div>
      </section>`;
  }).join("");
}

function emailLines(b) {
  const lines = [];
  if (active(b) && b.emailError) lines.push(`<small class="err">⚠ ${escapeHtml(b.emailError)}</small>`);
  else if (active(b) && !b.familyEmailedAt) lines.push(`<small class="err">⚠ Booking email not sent</small>`);
  if (b.messageError) lines.push(`<small class="err">⚠ ${escapeHtml(b.messageError)}</small>`);
  if (!active(b)) lines.push(b.cancelEmailedAt ? `<small>✓ Cancellation email sent ${shortDate(b.cancelEmailedAt)}</small>` : "<small>No cancellation email sent</small>");
  if (b.paidEmailedAt) lines.push(`<small>✓ Confirmation sent ${shortDate(b.paidEmailedAt)}</small>`);
  else if (needsPaidEmail(b)) lines.push("<small>Confirmation not sent yet</small>");
  if (!isPaid(b) && b.remindedAt) lines.push(`<small>✓ Reminder sent ${shortDate(b.remindedAt)}${b.reminderCount > 1 ? ` (${b.reminderCount} in total)` : ""}</small>`);
  if (active(b) && b.weekEmailedAt) lines.push(`<small>✓ Picture week email sent ${shortDate(b.weekEmailedAt)}</small>`);
  if (active(b) && b.eveEmailedAt) lines.push(`<small>✓ Day-before reminder sent ${shortDate(b.eveEmailedAt)}</small>`);
  return lines.join("");
}

function rowHtml(b) {
  const code = escapeHtml(b.code);
  const act = (action, label, cls = "") => `<button type="button" class="${cls}" data-action="${action}" data-code="${code}">${label}</button>`;
  const main = [];
  const menu = [];

  if (active(b)) {
    if (isPaid(b)) {
      main.push(act("mail-paid", b.paidEmailedAt ? "Resend email" : "Send email", `btn small ${b.paidEmailedAt ? "secondary" : ""}`));
      if (b.status !== "checked_in") main.push(act("checkin", "Check in", "btn small secondary"));
      menu.push(act("unpaid", "Undo paid"));
    } else {
      main.push(act("markpaid", "Mark paid", "btn small"));
      main.push(act("mail-reminder", "Send reminder", "btn small secondary"));
      if (b.status !== "checked_in") menu.push(act("checkin", "Check in"));
    }
    menu.push(act("resend", "Resend booking email"));
  }
  if (!active(b)) main.push(act("mail-cancelled", b.cancelEmailedAt ? "Resend email" : "Send email", "btn small secondary"));
  menu.push(act("notes", "Edit notes"));
  if (active(b)) menu.push(act("cancel", "Cancel booking", "danger"));

  return `
    <article class="row ${active(b) ? "" : "is-cancelled"}" data-row="${code}">
      <div class="time">${escapeHtml(formatTime(b.time))}</div>
      <div class="who"><strong>${escapeHtml(b.parentName)}</strong>
        <small>${b.familyName ? `${escapeHtml(b.familyName)} family · ` : ""}${plural(Number(b.members), "person", "people")} · ${code}</small>
        ${b.notes ? `<small>Note: ${escapeHtml(b.notes)}</small>` : ""}</div>
      <div class="contact"><a href="tel:${escapeHtml(b.phone)}">${escapeHtml(b.phone)}</a><a href="mailto:${escapeHtml(b.email)}">${escapeHtml(b.email)}</a></div>
      <div class="state"><span class="badge ${isPaid(b) ? "paid" : active(b) ? "due" : ""}">${isPaid(b) ? "✓ " : active(b) ? "● " : ""}${escapeHtml(paymentLabel(b))}</span>
        ${b.status === "booked" || b.status === "pending_payment" ? "" : `<span class="badge ${escapeHtml(b.status)}">${STATUS_LABELS[b.status] ?? escapeHtml(b.status)}</span>`}
        ${emailLines(b)}</div>
      <div class="acts">${main.join("")}
        <details class="more"><summary class="btn small secondary" aria-label="More actions for ${escapeHtml(b.parentName)}">More</summary><div class="more-menu">${menu.join("")}</div></details>
      </div>
    </article>`;
}

// ---------- filters ----------
$("day-filter").innerHTML = `<option value="">All days</option>` + EVENT.days.map((d) =>
  `<option value="${d.date}">${escapeHtml(d.label)}</option>`).join("");
$("day-filter").addEventListener("change", () => { renderDayMeters(); renderBookings(); });
$("search").addEventListener("input", renderBookings);

$("day-meters").addEventListener("click", (e) => {
  const day = e.target.closest("[data-day]")?.dataset.day;
  if (!day) return;
  $("day-filter").value = $("day-filter").value === day ? "" : day;
  renderDayMeters();
  renderBookings();
});

$("pay-filter").addEventListener("click", (e) => {
  const id = e.target.closest("[data-filter]")?.dataset.filter;
  if (!id) return;
  payFilter = id;
  renderChips();
  renderBookings();
});

// Close any open "More" menu when clicking elsewhere or pressing Escape.
function closeMenus(except) {
  document.querySelectorAll(".more[open]").forEach((m) => { if (m !== except) m.open = false; });
}
document.addEventListener("click", (e) => closeMenus(e.target.closest(".more")));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenus(); });

// ---------- actions ----------
$("email-tasks").addEventListener("click", (e) => {
  const kind = e.target.closest("[data-bulk]")?.dataset.bulk;
  if (!kind) return;
  openMail({ kind, list: bookings.filter(BULK[kind]) });
});

$("day-tables").addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const b = bookings.find((x) => x.code === btn.dataset.code);
  if (!b) return;
  const action = btn.dataset.action;
  closeMenus();

  if (action === "mail-paid") return openMail({ kind: "paid", list: [b] });
  if (action === "mail-reminder") return openMail({ kind: "reminder", list: [b] });
  if (action === "markpaid") return openMail({ kind: "paid", list: [b], first: "paid" });
  if (action === "mail-cancelled") return openMail({ kind: "cancelled", list: [b] });
  if (action === "cancel") return openMail({ kind: "cancelled", list: [b], first: "cancel" });

  const body = { action, code: b.code };
  if (action === "unpaid" && !confirm(`Mark ${nameOf(b)} as NOT paid? No email is sent.`)) return;
  if (action === "resend" && !confirm(`Send the original booking email + payment link to ${b.email} again, and copy the office?`)) return;
  if (action === "notes") {
    const next = prompt(`Notes for ${nameOf(b)} (max 200 characters):`, b.notes || "");
    if (next === null) return;
    body.notes = next;
  }

  btn.disabled = true;
  try {
    await post(body);
    flash({
      checkin: `${b.parentName} checked in.`,
      notes: `Notes updated for ${b.parentName}.`,
      unpaid: `${b.parentName} marked as not paid.`,
      resend: `Booking email sent again to ${b.email} and the office.`,
    }[action]);
  } catch (err) {
    btn.disabled = false;
    if (err.status === 401) return signedOut();
    flash(`That didn't work: ${err.message}`, true);
  }
  await loadBookings();
});

// ---------- preview + send dialog ----------
// `first` = something to do before the email: "paid" (mark paid) or "cancel".
const FIRST = {
  paid: { title: (b) => `Mark ${b.parentName} as paid`, send: "Mark paid & send email", alt: "Mark paid, no email",
          done: (b) => `${b.parentName} marked as paid`, partly: "Marked as paid, but the email was not sent." },
  cancel: { title: (b) => `Cancel ${b.parentName}'s booking`, send: "Cancel & send email", alt: "Cancel, no email",
            done: (b) => `${b.parentName}'s booking cancelled (${dayLabel(b.date)}, ${formatTime(b.time)} is open again)`,
            partly: "The booking is cancelled, but the email was not sent. You can send it from the Cancelled list." },
};
const MAIL_NAMES = { paid: "payment confirmation", reminder: "payment reminder", cancelled: "cancellation email",
  week: "picture week email", eve: "see-you-tomorrow email" };

function openMail({ kind, list, first = null }) {
  if (!list.length) return;
  // Keep a copy, so a background refresh can't change who is being emailed.
  mail = { kind, list: list.map((b) => ({ ...b })), first, sending: false, done: false };
  const many = mail.list.length > 1;
  const what = MAIL_NAMES[kind];
  const b = mail.list[0];
  const sent = sentCount(b, kind);

  $("mail-title").textContent = first ? FIRST[first].title(b) : many ? `Send ${what}s` : `Send ${what}`;
  $("mail-note").textContent = many
    ? "Untick anyone who shouldn't get this email. Each family gets their own separate email."
    : `To: ${nameOf(b)} · ${b.email}${sent && !first ? ` — this email was already sent ${plural(sent, "time", "times")}` : ""}`;
  $("mail-recipients").hidden = !many;
  $("mail-recipients").innerHTML = many ? mail.list.map((x) => {
    const n = sentCount(x, kind);
    return `<li><label><input type="checkbox" checked value="${escapeHtml(x.code)}">
      <span class="r-who">${escapeHtml(nameOf(x))}<small>${escapeHtml(x.email)} · ${escapeHtml(dayLabel(x.date))}, ${formatTime(x.time)}${n ? ` · already sent ${plural(n, "time", "times")}` : ""}</small></span>
      <span class="r-state"></span></label></li>`;
  }).join("") : "";

  $("mail-warn").textContent = first !== "cancel" ? ""
    : `Cancelling reopens ${dayLabel(b.date)}, ${formatTime(b.time)} for other families and can't be undone.${isPaid(b)
      ? ` It does NOT refund the ${formatMoney(price(b))}. To refund: Stripe → Payments → search ${b.code} → Refund.` : ""}`;

  const m = buildMessage(kind, b, location.origin);
  $("mail-preview-label").textContent = `${many ? `Preview (${b.parentName}'s copy) · ` : ""}Subject: ${m.subject}`;
  $("mail-preview").innerHTML = previewHtml(m);
  $("mail-status").textContent = emailOn ? "" : "Emails are off (RESEND_API_KEY isn't set in Vercel).";
  $("mail-status").className = `message ${emailOn ? "info" : "error"}`;
  $("mail-cancel").textContent = first === "cancel" ? "Keep booking" : "Close";
  $("mail-send").classList.toggle("danger", first === "cancel");
  $("mail-cancel").disabled = $("mail-close").disabled = false;
  $("mail-alt").hidden = !first;
  $("mail-alt").disabled = false;
  $("mail-alt").textContent = first ? FIRST[first].alt : "";
  $("mail-send").hidden = false;
  updateSendButton();
  $("mail-dialog").showModal();
  $("mail-dialog").querySelector(".mail-body").scrollTop = 0;
}

function previewHtml(m) {
  return m.blocks.map((x) => {
    if (x.heading) return `<p><strong>${escapeHtml(x.heading)}</strong></p>`;
    if (x.rows) return `<dl>${x.rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>`;
    if (x.link) return `<p>${escapeHtml(x.link.label)}: <a href="${escapeHtml(x.link.href)}" target="_blank" rel="noopener">${escapeHtml(x.link.text)} →</a></p>`;
    if (x.signoff) return `<p>${x.signoff.map(escapeHtml).join("<br>")}</p>`;
    return `<p>${escapeHtml(x.p)}</p>`;
  }).join("");
}

function chosenRecipients() {
  if (mail.list.length === 1) return mail.list;
  const on = new Set([...$("mail-recipients").querySelectorAll("input:checked")].map((i) => i.value));
  return mail.list.filter((b) => on.has(b.code));
}

function updateSendButton() {
  const n = chosenRecipients().length;
  $("mail-send").disabled = !n || mail.sending || !emailOn;
  $("mail-send").textContent = mail.first ? FIRST[mail.first].send : mail.list.length > 1 ? `Send ${plural(n, "email", "emails")}` : "Send email";
}
$("mail-recipients").addEventListener("change", updateSendButton);

async function sendMail({ withEmail }) {
  if (!mail || mail.sending || mail.done) return;
  const list = chosenRecipients();
  const many = mail.list.length > 1;
  const status = (text, bad = false) => {
    $("mail-status").textContent = text;
    $("mail-status").className = `message ${bad ? "error" : "info"}`;
  };
  mail.sending = true;
  for (const id of ["mail-send", "mail-alt", "mail-cancel", "mail-close"]) $(id).disabled = true;
  $("mail-recipients").querySelectorAll("input").forEach((i) => { i.disabled = true; });

  let ok = 0;
  let firstDone = false;
  const failed = [];
  for (const [i, b] of list.entries()) {
    if (withEmail) status(many ? `Sending ${i + 1} of ${list.length}… keep this page open.` : "Sending…");
    const cell = $("mail-recipients").querySelector(`input[value="${b.code}"]`)?.closest("li").querySelector(".r-state");
    try {
      if (mail.first) {
        await post({ action: mail.first, code: b.code });
        firstDone = true;
      }
      if (withEmail) await post({ action: "message", code: b.code, kind: mail.kind, expectedCount: sentCount(b, mail.kind) });
      ok += 1;
      if (cell) cell.textContent = "✓ Sent";
    } catch (err) {
      if (err.status === 401) { mail.sending = false; return signedOut(); }
      failed.push(err.message);
      if (cell) cell.textContent = `⚠ ${err.message}`;
    }
    if (i < list.length - 1) await new Promise((r) => setTimeout(r, SEND_GAP_MS));
  }

  mail.sending = false;
  mail.done = true;
  $("mail-cancel").disabled = $("mail-close").disabled = false;

  if (!failed.length) {
    const b = list[0];
    flash(many ? `${plural(ok, "email", "emails")} sent.`
      : mail.first ? `${FIRST[mail.first].done(b)}${withEmail ? `. Email sent to ${b.email}` : ""}.`
      : `Email sent to ${b.email}.`);
    $("mail-dialog").close();
  } else {
    status(many ? `${ok} sent, ${failed.length} not sent. See the reasons above.`
      : `${firstDone ? `${FIRST[mail.first].partly} ` : ""}${failed[0]}`, true);
    $("mail-cancel").textContent = "Close";
    $("mail-send").hidden = true;
    $("mail-alt").hidden = true;
  }
  await loadBookings();
}

$("mail-send").addEventListener("click", () => sendMail({ withEmail: true }));
$("mail-alt").addEventListener("click", () => sendMail({ withEmail: false }));
for (const id of ["mail-cancel", "mail-close"]) $(id).addEventListener("click", () => $("mail-dialog").close());
// Escape must not hide a send in progress.
$("mail-dialog").addEventListener("cancel", (e) => { if (mail?.sending) e.preventDefault(); });
window.addEventListener("beforeunload", (e) => { if (mail?.sending) e.preventDefault(); });

// ---------- test email ----------
$("test-email-btn").addEventListener("click", async () => {
  const btn = $("test-email-btn");
  btn.disabled = true;
  try {
    const { to } = await post({ action: "testemail" });
    flash(`Test email sent to ${to}. Check that inbox (and spam).`);
  } catch (err) {
    flash(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// ---------- CSV export ----------
$("export-btn").addEventListener("click", () => {
  const cols = ["code", "status", "payment", "amount", "date", "time", "familyName", "parentName", "phone", "email", "members", "notes", "bookingEmail", "confirmationEmail", "lastReminder", "cancellationEmail", "pictureWeekEmail", "dayBeforeEmail", "createdAt"];
  const cell = (v) => {
    let s = String(v ?? "");
    if (/^[=+\-@]/.test(s)) s = "'" + s; // stop spreadsheets running formulas
    return `"${s.replace(/"/g, '""')}"`;
  };
  const when = (v) => (v ? new Date(v).toLocaleString() : "");
  const value = (b, c) => {
    if (c === "status") return STATUS_LABELS[b.status] ?? b.status;
    if (c === "payment") return paymentLabel(b);
    if (c === "amount") return isPaid(b) ? (price(b) / 100).toFixed(2) : "";
    if (c === "bookingEmail") return b.emailError ? `Failed: ${b.emailError}` : b.familyEmailedAt ? "Sent" : "Not sent";
    if (c === "confirmationEmail") return when(b.paidEmailedAt);
    if (c === "cancellationEmail") return when(b.cancelEmailedAt);
    if (c === "lastReminder") return when(b.remindedAt);
    if (c === "pictureWeekEmail") return when(b.weekEmailedAt);
    if (c === "dayBeforeEmail") return when(b.eveEmailedAt);
    if (c === "createdAt") return when(b.createdAt);
    return b[c];
  };
  const sorted = [...bookings].sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const lines = [cols.join(",")].concat(sorted.map((b) => cols.map((c) => cell(value(b, c))).join(",")));
  const today = new Date().toISOString().slice(0, 10);
  downloadFile(`christmas-in-focus-bookings-${today}.csv`, "﻿" + lines.join("\r\n"), "text/csv;charset=utf-8");
});

// ---------- print day sheet ----------
$("print-day").innerHTML = EVENT.days.map((d) =>
  `<option value="${d.date}">${escapeHtml(d.label)}</option>`).join("");

$("print-btn").addEventListener("click", () => {
  const date = $("print-day").value;
  const day = EVENT.days.find((d) => d.date === date);
  const rows = day.times.map((time) => {
    const b = bookings.find((x) => x.date === date && x.time === time && active(x));
    return `<tr>
      <td>${escapeHtml(formatTime(time))}</td>
      <td>${b ? escapeHtml(b.familyName || b.parentName) : "<em>open</em>"}</td>
      <td>${b ? escapeHtml(b.parentName) : ""}</td>
      <td>${b ? Number(b.members) : ""}</td>
      <td>${b ? escapeHtml(b.phone) : ""}</td>
      <td>${b ? escapeHtml(b.code) : ""}</td>
      <td>${b ? escapeHtml(paymentLabel(b)) : ""}</td>
      <td>${b ? escapeHtml(b.notes || "") : ""}</td>
      <td>${b?.status === "checked_in" ? "✓" : "☐"}</td>
    </tr>`;
  }).join("");

  $("print-sheet").innerHTML = `
    <h2>Christmas in Focus — ${escapeHtml(formatDate(date))}</h2>
    <p>${escapeHtml(EVENT.location)} · ${EVENT.sessionMinutes}-min sessions · ${EVENT.photosPerFamily} photos per family</p>
    <table>
      <thead><tr><th>Time</th><th>Family</th><th>Parent</th><th>#</th><th>Phone</th><th>Code</th><th>Payment</th><th>Notes</th><th>In</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  document.body.classList.add("printing-sheet");
  window.print();
});
window.addEventListener("afterprint", () => document.body.classList.remove("printing-sheet"));

loadBookings();
