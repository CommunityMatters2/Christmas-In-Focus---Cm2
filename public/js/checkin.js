// checkin.js — runs checkin.html, the front-desk iPad page.
// Same staff login as the dashboard (/api/admin). Shows every window for one day,
// with a big "Check in" button per family. Refreshes every 10 seconds so two
// devices (or the dashboard) stay in step. A wrong tap can be undone.
import { api } from "./api.js";
import { EVENT } from "../config.js";
import { configSlots, escapeHtml, formatMoney, formatTime } from "./utils.js";

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 10000;
const allSlots = configSlots();
const post = (body) => api("/api/admin", { method: "POST", body });

let bookings = [];
let day = null;       // selected YYYY-MM-DD
let timer = null;
let lastSnapshot = "";
let busy = new Set(); // codes with a request in flight

const pad = (n) => String(n).padStart(2, "0");
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const clockTime = (d) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const minutesOf = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const nowMinutes = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const nameOf = (b) => b.familyName ? `${b.parentName} (${b.familyName})` : b.parentName;
const digits = (s) => String(s || "").replace(/\D/g, "");

// Today if it's an event day, otherwise the next event day (or the last one).
function defaultDay() {
  const t = todayStr();
  return (EVENT.days.find((d) => d.date >= t) ?? EVENT.days.at(-1)).date;
}

// ---------- views ----------
function show(view) {
  for (const id of ["loading-view", "login-view", "desk-view"]) $(id).hidden = id !== view;
  $("topbar-actions").hidden = view !== "desk-view";
  if (view !== "desk-view") $("updated").textContent = "";
}

let toastTimer = null;
function flash(html, isError = false) {
  $("toast").innerHTML = html;
  $("toast").classList.toggle("error", isError);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").innerHTML = ""; }, isError ? 10000 : 7000);
}

function signedOut() {
  clearInterval(timer);
  timer = null;
  bookings = [];
  lastSnapshot = "";
  $("slot-list").innerHTML = "";
  $("stats").innerHTML = "";
  show("login-view");
}

// ---------- data ----------
async function load() {
  try {
    const data = await api("/api/admin");
    bookings = data.bookings.filter((b) => b.status !== "cancelled");
    show("desk-view");
    $("updated").textContent = `· updated ${clockTime(new Date())}`;
    const snap = JSON.stringify(bookings);
    if (snap !== lastSnapshot) { lastSnapshot = snap; render(); }
    if (!timer) timer = setInterval(() => { if (!document.hidden && !busy.size) load(); }, REFRESH_MS);
  } catch (err) {
    if (err.status === 401) signedOut();
    else { show("desk-view"); flash(`Couldn't load bookings: ${escapeHtml(err.message)}`, true); }
  }
}

// ---------- render ----------
function render() {
  renderTabs();
  const slots = allSlots.filter((s) => s.date === day);
  const byslot = new Map(bookings.filter((b) => b.date === day).map((b) => [b.slotId, b]));
  const booked = slots.filter((s) => byslot.has(s.id)).map((s) => byslot.get(s.id));
  const arrived = booked.filter((b) => b.status === "checked_in");
  const people = arrived.reduce((n, b) => n + b.members, 0);
  const due = booked.filter((b) => b.paymentStatus !== "paid");

  $("stats").innerHTML = `
    <div class="ci-stat"><span class="n">${arrived.length}<small> / ${booked.length}</small></span><span class="k">Families checked in</span></div>
    <div class="ci-stat"><span class="n">${booked.length - arrived.length}</span><span class="k">Still to arrive</span></div>
    <div class="ci-stat"><span class="n">${people}</span><span class="k">People checked in</span></div>
    <div class="ci-stat"><span class="n">${due.length}</span><span class="k">Not marked paid</span></div>`;

  const q = $("search").value.trim().toLowerCase();
  const qDigits = digits(q);
  const matches = (b) => !q || [b.parentName, b.familyName, b.code, b.email].some((v) => String(v || "").toLowerCase().includes(q))
    || (qDigits.length >= 3 && digits(b.phone).includes(qDigits));

  // "Now" = the window that's running (only on the event day itself).
  const isToday = day === todayStr();
  const now = nowMinutes();
  const current = isToday ? slots.find((s) => now >= minutesOf(s.time) && now < minutesOf(s.time) + EVENT.sessionMinutes) : null;
  const next = isToday ? slots.find((s) => minutesOf(s.time) > now) : null;

  const rows = slots.map((s) => {
    const b = byslot.get(s.id);
    if (q && (!b || !matches(b))) return "";
    const tag = s === current ? `<span class="ci-now">Now</span>` : s === next && !current ? `<span class="ci-now next">Next</span>` : "";
    const time = `<div class="ci-time">${formatTime(s.time)}${tag}</div>`;
    if (!b) return `<div class="ci-row open${s === current ? " current" : ""}">${time}<div class="ci-who"><span class="muted">Open — no booking</span></div></div>`;

    const inn = b.status === "checked_in";
    const paid = b.paymentStatus === "paid";
    const pay = paid
      ? `<span class="ci-badge paid">Paid</span>`
      : `<span class="ci-badge due">${formatMoney(b.amountCents ?? EVENT.priceCents)} due</span>`;
    const notes = b.notes ? `<small class="ci-notes">📝 ${escapeHtml(b.notes)}</small>` : "";
    const action = inn
      ? `<div class="ci-done"><strong>✓ Checked in</strong><small>${b.checkedInAt ? clockTime(new Date(b.checkedInAt)) : ""}</small>
           <button class="btn small secondary" data-act="uncheckin" data-code="${b.code}" ${busy.has(b.code) ? "disabled" : ""}>Undo</button></div>`
      : `<button class="btn ci-go" data-act="checkin" data-code="${b.code}" ${busy.has(b.code) ? "disabled" : ""}>${busy.has(b.code) ? "Checking in…" : "Check in"}</button>`;

    return `<div class="ci-row${inn ? " done" : ""}${s === current ? " current" : ""}">
      ${time}
      <div class="ci-who">
        <strong>${escapeHtml(nameOf(b))}</strong>
        <small>👥 ${b.members} ${b.members === 1 ? "person" : "people"} · ${escapeHtml(b.phone)} · ${escapeHtml(b.code)}</small>
        ${notes}
      </div>
      <div class="ci-pay">${pay}</div>
      <div class="ci-act">${action}</div>
    </div>`;
  }).join("");

  $("slot-list").innerHTML = rows || `<p class="center muted ci-empty">No family matches “${escapeHtml(q)}” on this day.</p>`;
}

function renderTabs() {
  $("day-tabs").innerHTML = EVENT.days.map((d) => {
    const n = bookings.filter((b) => b.date === d.date);
    const inn = n.filter((b) => b.status === "checked_in").length;
    return `<button class="chip ci-day" type="button" data-day="${d.date}" aria-pressed="${d.date === day}">
      ${escapeHtml(d.label)}${d.date === todayStr() ? " · Today" : ""} <small>${inn}/${n.length}</small></button>`;
  }).join("");
}

// ---------- actions ----------
async function act(action, code) {
  const b = bookings.find((x) => x.code === code);
  if (!b || busy.has(code)) return;
  busy.add(code);
  render();
  try {
    const { booking } = await post({ action, code });
    bookings = bookings.map((x) => (x.code === code ? booking : x));
    lastSnapshot = "";
    if (action === "checkin") {
      const payNote = booking.paymentStatus !== "paid"
        ? ` <strong>Payment not marked paid — please check.</strong>` : "";
      flash(`✓ ${escapeHtml(nameOf(booking))} checked in.${payNote} <button class="toast-undo" data-act="uncheckin" data-code="${code}">Undo</button>`);
    } else {
      flash(`Check-in undone for ${escapeHtml(nameOf(booking))}.`);
    }
  } catch (err) {
    if (err.status === 401) { busy.delete(code); return signedOut(); }
    flash(escapeHtml(err.message), true);
    busy.delete(code);
    return load();
  }
  busy.delete(code);
  render();
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (btn) {
    if (btn.classList.contains("toast-undo")) $("toast").innerHTML = "";
    return act(btn.dataset.act, btn.dataset.code);
  }
  const tab = e.target.closest("[data-day]");
  if (tab) { day = tab.dataset.day; $("search").value = ""; render(); scrollToNow(); }
});

$("search").addEventListener("input", render);

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  $("login-btn").disabled = true;
  try {
    await post({ action: "login", password: $("admin-password").value });
    $("admin-password").value = "";
    await load();
    scrollToNow();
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

$("refresh-btn").addEventListener("click", load);
document.addEventListener("visibilitychange", () => { if (!document.hidden && timer) load(); });

function scrollToNow() {
  requestAnimationFrame(() => document.querySelector(".ci-row.current")?.scrollIntoView({ block: "center", behavior: "smooth" }));
}

// Clock in the top bar; re-render each minute so "Now" moves along.
function tick() {
  $("clock").textContent = clockTime(new Date());
}
tick();
setInterval(() => { tick(); if (!$("desk-view").hidden && !busy.size) render(); }, 30000);

day = defaultDay();
load().then(scrollToNow);
