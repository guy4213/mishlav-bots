// לקוחות: four views - who the bot calls today and on the next business day (calls set, repeat calls, new ones),
// the bot's activity by day, and all contacts (searched and paged by the server); they re-read when the server says a contact changed (live.js). A contact
// opens with its Gold fields, the bot's state, its calls and its rep tasks, and a test-dial button.
import { authHeaders, isAdmin, get, post } from "../api.js";
import {
  chip, CONTACT_STATUS_HE, confirmDialog, emptyState, errorState, esc, every, fmtDateTime, fmtRel, GENDER_HE, GOLD_FIELDS, icon,
  loadingState, notesHtml, openDrawer, originChip, outcomeChip, outcomeLabel, pager, PHONE_COL, phoneLink, REP_REASON_HE, statusChip,
  toast, fmtDuration, groupByKey, STATUS_GROUPS, stageChip,
} from "../ui.js";
import { onContactsChanged } from "../live.js";
import { openCall } from "./calls.js";

let stopPoll = null;

const nextCall = (b) => b?.callback_at ?? b?.next_call_at ?? null;

// The three views (GET /api/admin/contacts?view=): what the bot does now and did last, who it calls next (the
// dialer's order and courses), and everyone - searched and paged by the server (5,000+ contacts).
const VIEWS = [
  ["today", "היום"],
  ["tomorrow", "מחר"],
  ["retries", "חוזרים אליהם"],
  ["activity", "פעילות"],
  ["all", "כל הלקוחות"],
];
const PLAN = (v) => v === "today" || v === "tomorrow";
const EMPTY = {
  activity: ["באותו יום הבוט לא התקשר לאף אחד", "אפשר לבחור יום אחר למעלה."],
  all: ["אין לקוחות שמתאימים לחיפוש", ""],
};
// the day's three groups (Guy, 27.12): calls set for the day, the ones we call back, new ones
const PLAN_GROUPS = [
  ["callback", "שיחות שנקבעו", "הלקוח ביקש שנתקשר בשעה הזאת"],
  ["retry", "חוזרים אליהם", "לא ענו או שהשיחה נקטעה – ניסיון נוסף"],
  ["new", "חדשים", "שיחה ראשונה"],
];
/** why we call back: what happened in the last call */
const retryReason = (p) =>
  p.last_spoke ? "דיבר והשיחה נקטעה" : p.last_outcome === "VOICEMAIL" ? "תא קולי" : p.last_answered ? "ענה ושתק" : "לא ענה";
/** the search box over a list the server sent whole (today, tomorrow, activity): name or phone digits */
function matches(c, q) {
  if (!q) return true;
  const digits = q.replace(/\D/g, "");
  const phones = [c.phone, c.phone2, c.phone3].filter(Boolean).map((p) => p.replace(/\D/g, ""));
  return (c.full_name ?? "").includes(q) || (digits.length >= 3 && phones.some((p) => p.includes(digits.replace(/^0/, ""))));
}

/** חוזרים אליהם: everyone we already called and will call again, by the day the bot will call them */
function retriesHtml(r, q) {
  const items = r.contacts.filter((c) => matches(c, q));
  const max = r.max_attempts;
  if (!r.contacts.length) return emptyState("אין למי לחזור", "כל מי שהבוט התקשר אליו קיבל תשובה או נסגר.", "users");
  const days = [...new Set(r.contacts.map((c) => c.plan.day).filter(Boolean))];
  const last = days.at(-1);
  const head = `<div class="banner small" style="margin:12px 16px"><b>${r.contacts.length} ממתינים לשיחה חוזרת</b>${r.cap ? ` · עד ${r.cap} ביום` : ""}${last ? ` · האחרונים ב${esc(dayName(new Date(`${last}T12:00:00Z`)))}` : ""}</div>`;
  const byDay = days.map((d) => [d, items.filter((c) => c.plan.day === d)]).filter(([, list]) => list.length);
  if (!byDay.length) return head + `<p class="small faint" style="margin:0 16px 12px">אין תוצאות לחיפוש</p>`;
  return head + byDay.map(([d, list]) => {
    const all = r.contacts.filter((c) => c.plan.day === d).length;
    return `<div class="section-title" style="margin:16px 16px 6px">${esc(dayName(new Date(`${d}T12:00:00Z`)))} (${list.length}${q ? ` מתוך ${all}` : ""})</div>
      <div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>שם</th><th>ניסיון</th><th>למה חוזרים</th></tr></thead><tbody>${list
        .map((c, i) => `<tr class="click" data-id="${esc(c.gold_record_id)}">
          <td class="num faint">${i + 1}</td>
          <td><div class="cell-main">${esc(c.full_name ?? "—")}</div><div class="cell-sub ltr">${esc(c.phone ?? "")}</div></td>
          <td class="nowrap">${chip(`ניסיון ${c.plan.attempt}${max ? `/${max}` : ""}`, "violet")}</td>
          <td class="small">${esc(retryReason(c.plan))}${c.plan.last_at ? `<div class="cell-sub">התקשרנו ${esc(fmtDateTime(c.plan.last_at))}</div>` : ""}</td>
        </tr>`)
        .join("")}</tbody></table></div>`;
  }).join("");
}

/** היום / מחר: the day's line ("בוצעו 12 מתוך 80") and its three groups */
function planHtml(r, view, q) {
  const items = r.contacts.filter((c) => matches(c, q));
  const by = (g) => items.filter((c) => c.plan.group === g);
  const n = (g) => r.contacts.filter((c) => c.plan.group === g).length;
  const day = r.day ? dayName(new Date(`${r.day}T12:00:00Z`)) : "";
  const limit = r.limit ?? null;
  const left = `${n("callback")} שיחות שנקבעו · ${n("retry")} חוזרים אליהם · ${n("new")} חדשים`;
  const head = view === "today"
    ? `<div class="banner small" style="margin:12px 16px">${esc(day)} · <b>בוצעו ${r.done}${limit ? ` מתוך ${limit}` : ""}</b>${r.contacts.length ? ` · נשארו: ${esc(left)}` : " · החייגן סיים להיום"}</div>`
    : `<div class="banner small" style="margin:12px 16px">${esc(day)} · הבוט יתקשר ל-${r.contacts.length}: ${esc(left)}</div>`;
  if (!r.contacts.length) return head;
  const max = r.max_attempts;
  const table = (g) => {
    const list = by(g);
    if (!list.length) return `<p class="small faint" style="margin:0 16px 12px">${q ? "אין תוצאות בקבוצה הזאת" : "אין"}</p>`;
    return `<div class="table-wrap"><table class="data"><thead><tr><th>#</th><th>שם</th>${g === "new" ? "<th>מקור</th>" : g === "callback" ? "<th>מתי</th>" : "<th>ניסיון</th><th>למה חוזרים</th><th>מתי</th>"}</tr></thead><tbody>${list
      .map((c, i) => {
        const p = c.plan;
        const when = p.callback_at ?? p.at;
        const whenCell = when ? `<div>${esc(fmtDateTime(when))}</div><div class="cell-sub">${esc(fmtRel(when))}</div>` : `<span>בהקדם</span>`;
        return `<tr class="click" data-id="${esc(c.gold_record_id)}">
          <td class="num faint">${i + 1}</td>
          <td><div class="cell-main">${esc(c.full_name ?? "—")}</div><div class="cell-sub ltr">${esc(c.phone ?? "")}</div></td>
          ${g === "new" ? `<td class="small">${esc(c.source ?? "—")}</td>`
          : g === "callback" ? `<td class="nowrap">${whenCell}</td>`
          : `<td class="nowrap">${chip(`ניסיון ${p.attempt}${max ? `/${max}` : ""}`, "violet")}</td>
             <td class="small">${esc(retryReason(p))}${p.last_at ? `<div class="cell-sub">${esc(fmtDateTime(p.last_at))}</div>` : ""}</td>
             <td class="nowrap">${whenCell}</td>`}
        </tr>`;
      })
      .join("")}</tbody></table></div>`;
  };
  return head + PLAN_GROUPS.map(([g, label, sub]) =>
    `<div class="section-title" style="margin:16px 16px 6px">${esc(label)} (${by(g).length}${q ? ` מתוך ${n(g)}` : ""}) <span class="small muted" style="font-weight:400">· ${esc(sub)}</span></div>${table(g)}`,
  ).join("");
}
const VIEW_KEY = "mishlav_contacts_view";

// the bot's activity by day (Guy, 26.12): today, yesterday, the business days before, or everything since the launch
const TZ = "Asia/Jerusalem";
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(d);
const dayName = (d) => {
  const wd = new Intl.DateTimeFormat("he-IL", { timeZone: TZ, weekday: "long" }).format(d).replace(/^יום /, "");
  const [, m, day] = ymd(d).split("-");
  return `${wd} ${Number(day)}.${Number(m)}`;
};
// business days only (no Friday / Saturday): on Sunday morning the first one after today is Thursday
function dayOptions(launch) {
  const out = [];
  const now = Date.now();
  for (let i = 0; i < 40 && out.length < 25; i++) {
    const d = new Date(now - i * 86400000);
    const key = ymd(d);
    if (launch && key < launch) break;
    const wd = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
    if (wd === "Fri" || wd === "Sat") continue;
    out.push([key, i === 0 ? `היום · ${dayName(d)}` : i === 1 ? `אתמול · ${dayName(d)}` : dayName(d)]);
  }
  out.push(["all", "מההשקה (כל הימים)"]);
  return out;
}

function rows(list, view, max) {
  if (!list.length) return emptyState(...EMPTY[view], view === "all" ? "search" : "users");
  return `<div class="table-wrap"><table class="data"><thead><tr>
      <th>שם</th><th>סטטוס בגולד</th><th>מצב הבוט</th><th>ניסיונות</th><th>שיחה אחרונה</th><th>החיוג הבא</th>
    </tr></thead><tbody>${list
      .map((c) => {
        const b = c.bot_state ?? {};
        const next = nextCall(b);
        const open = (c.rep_tasks ?? []).filter((t) => !t.done).length;
        const nextCell = next
          ? `<div>${esc(fmtDateTime(next))}</div><div class="cell-sub">${esc(fmtRel(next))}${b.callback_at ? " · ביקש" : ""}</div>`
          : `<span class="faint">—</span>`;
        return `<tr class="click" data-id="${esc(c.gold_record_id)}">
          <td><div class="cell-main">${esc(c.full_name ?? "—")}</div><div class="cell-sub ltr">${esc(c.phone ?? "")}</div></td>
          <td>${c.status ? esc(c.status) : `<span class="faint">—</span>`}</td>
          <td>${stageChip(b, max)}${open ? ` ${chip(`${open} לנציג`, "warning")}` : ""}</td>
          <td class="num nowrap">${b.attempts ?? 0}${b.no_answer_streak ? ` <span class="cell-sub">· ${b.no_answer_streak} ברצף</span>` : ""}</td>
          <td class="nowrap">${b.last_call_at ? `<div>${esc(fmtDateTime(b.last_call_at))}</div><div class="cell-sub">${esc(b.last_outcome ? outcomeLabel(b.last_outcome) : "")}</div>` : `<span class="faint">—</span>`}</td>
          <td class="nowrap">${nextCell}</td>
        </tr>`;
      })
      .join("")}</tbody></table></div>`;
}

export default {
  id: "contacts",
  title: "לקוחות",
  icon: "users",
  mount(root) {
    let view = "today";
    try { view = VIEWS.some(([v]) => v === sessionStorage.getItem(VIEW_KEY)) ? sessionStorage.getItem(VIEW_KEY) : "today"; } catch {}
    let last = null; // the latest answer of a whole-list view (the search box filters it here)
    // opened from a tile or the funnel in the overview: all the contacts, filtered by that category
    let preset = null;
    try {
      preset = groupByKey(sessionStorage.getItem("contacts-preset"))?.key ?? null;
      sessionStorage.removeItem("contacts-preset");
    } catch {}
    if (preset) view = "all";
    let page = 1;
    let mode = "day"; // the bot's activity: one day, or a range of dates
    let seq = 0; // the latest request: an older answer that arrives after it is dropped
    root.innerHTML = `
      <div class="toolbar">
        <div class="seg" id="cView">${VIEWS.map(([v, l]) => `<button data-v="${v}">${esc(l)}</button>`).join("")}</div>
        <label class="search" id="cSearchWrap">${icon("search")}<input type="search" id="cSearch" placeholder="חיפוש לפי שם, טלפון, קורס, עיר…"></label>
        <select id="cStatus"><option value="">כל הלקוחות</option>${STATUS_GROUPS.map((g) => `<option value="${g.key}">${g.sub ? "↳ " : ""}${esc(g.label)}</option>`).join("")}</select>
        <span class="muted small" id="cCount"></span>
        <span class="spacer"></span>
        <button class="btn sm" id="cExport" title="הלקוחות שהבוט דיבר איתם מתוך הרשימה שמוצגת (בכל הלקוחות: כל הדפים לפי החיפוש והקטגוריה), בקובץ אקסל לטעינה לגולד: שם, טלפון, קורס, מקור, הערות">${icon("download")} ייצוא לאקסל</button>
        <button class="btn sm" id="cImport" title="ייצוא הלקוחות מגולד: נטענים רק לקוחות חדשים">${icon("plus")} טעינת אקסל מגולד</button>
        <button class="btn primary sm" id="cAdd">${icon("plus")} הוספת לקוח</button>
      </div>
      <div class="daybar" id="cDayBar">
        <div class="seg" id="cMode"><button data-m="day" class="on">יום אחד</button><button data-m="range">טווח תאריכים</button></div>
        <select id="cDay" aria-label="יום">${dayOptions(null).map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select>
        <span class="range" id="cRange" hidden><span class="muted">מתאריך</span><input type="date" id="cFrom" aria-label="מתאריך"><span class="muted">עד</span><input type="date" id="cTo" aria-label="עד תאריך"></span>
      </div>
      <div class="card"><div id="cBody">${loadingState(8)}</div><div id="cPager"></div></div>`;
    const $ = (id) => root.querySelector(`#${id}`);
    const body = $("cBody");
    const pages = pager($("cPager"), (p) => { page = p; load(); });
    const showControls = () => {
      root.querySelectorAll("#cView button").forEach((b) => b.classList.toggle("on", b.dataset.v === view));
      const all = view === "all";
      $("cStatus").hidden = !all;
      $("cExport").hidden = PLAN(view) || view === "retries";
      $("cDayBar").hidden = view !== "activity";
      $("cDay").hidden = mode !== "day";
      $("cRange").hidden = mode !== "range";
      root.querySelectorAll("#cMode button").forEach((b) => b.classList.toggle("on", b.dataset.m === mode));
      if (!all) pages.set(1, 1);
    };
    // the category picked -> its statuses, as the server takes them ("link_sent,hot_lead")
    const statusParam = () => groupByKey($("cStatus").value)?.statuses.join(",") ?? "";
    if (preset) $("cStatus").value = preset;
    // a range: from / to, both days included (one of them empty = that day alone)
    $("cTo").value = ymd(new Date());
    $("cFrom").value = ymd(new Date(Date.now() - 7 * 86400000));
    const setDay = (params) => {
      if (mode === "day") return params.set("day", $("cDay").value);
      const from = $("cFrom").value || $("cTo").value, to = $("cTo").value || from;
      params.set("from", from < to ? from : to);
      params.set("to", from < to ? to : from);
    };
    const short = (d) => { const [, m, day] = d.split("-"); return `${Number(day)}.${Number(m)}`; };
    const rangeLabel = () => {
      if (mode === "day") return null;
      const p = new URLSearchParams(); setDay(p);
      return p.get("from") === p.get("to") ? short(p.get("from")) : `מ-${short(p.get("from"))} עד ${short(p.get("to"))}`;
    };
    const load = async () => {
      const mine = ++seq;
      const params = new URLSearchParams({ view });
      if (view === "activity") setDay(params);
      if (view === "all") {
        const q = $("cSearch").value.trim();
        if (q) params.set("q", q);
        if (statusParam()) params.set("status", statusParam());
        params.set("page", String(page));
      }
      try {
        const r = await get(`/api/admin/contacts?${params}`);
        if (mine !== seq) return;
        if (!r.available) { body.innerHTML = emptyState("Supabase לא מחובר", "חסרים SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY בשרת הזה."); return; }
        if (view !== "all") last = r;
        else lastAll = r;
        show();
        if (PLAN(view) || view === "retries") {
          $("cCount").textContent = "";
          return;
        }
        if (view === "all") {
          page = r.page;
          // a category is where the contacts are now, whatever period the overview showed
          $("cCount").textContent = `${r.total.toLocaleString("he-IL")} לקוחות${statusParam() ? " · מכל הזמנים" : ""}`;
          pages.set(r.page, r.pages);
        } else {
          $("cCount").textContent = `${r.total} לקוחות`;
        }
        // the button says what the file holds
        const dayLabel = rangeLabel() ?? $("cDay").selectedOptions[0].textContent.replace(" (כל הימים)", "").replace(" · ", " ");
        const cat = groupByKey($("cStatus").value)?.label;
        $("cExport").innerHTML = `${icon("download")} ${esc(
          view === "activity" ? `ייצוא לאקסל – ${dayLabel} (${r.total})`
          : `ייצוא לאקסל – ${cat ?? "כל הלקוחות"}`)}`;
      } catch (e) { if (mine === seq) body.innerHTML = errorState(e.message); }
    };
    const reload = () => { body.innerHTML = loadingState(8); load(); };
    // what the screen shows from the latest answer: "all" as the server searched it, the others filtered here
    let lastAll = null;
    const show = () => {
      const q = $("cSearch").value.trim();
      if (view === "all") { if (lastAll) body.innerHTML = rows(lastAll.contacts, view, lastAll.max_attempts); return; }
      if (!last) return;
      body.innerHTML = PLAN(view) ? planHtml(last, view, q) : view === "retries" ? retriesHtml(last, q) : rows(last.contacts.filter((c) => matches(c, q)), view, last.max_attempts);
    };
    $("cView").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-v]");
      if (!b || b.dataset.v === view) return;
      view = b.dataset.v;
      page = 1;
      try { sessionStorage.setItem(VIEW_KEY, view); } catch {}
      showControls();
      reload();
    });
    let typing = null;
    $("cSearch").addEventListener("input", () => {
      if (view !== "all") { show(); return; }
      clearTimeout(typing);
      typing = setTimeout(() => { page = 1; load(); }, 300);
    });
    $("cStatus").addEventListener("change", () => { page = 1; load(); });
    $("cDay").addEventListener("change", reload);
    $("cMode").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-m]");
      if (!b || b.dataset.m === mode) return;
      mode = b.dataset.m;
      showControls();
      reload();
    });
    $("cFrom").addEventListener("change", reload);
    $("cTo").addEventListener("change", reload);
    $("cExport").addEventListener("click", async (e) => {
      // every view: the bot's activity exports the list it shows; "all" its search and category
      const params = new URLSearchParams();
      if (view !== "all") params.set("view", view);
      if (view === "activity") setDay(params);
      else {
        const q = $("cSearch").value.trim();
        if (q) params.set("q", q);
        if (statusParam()) params.set("status", statusParam());
      }
      e.currentTarget.disabled = true;
      try {
        await download(`/api/admin/contacts-export?${params}`);
      } catch (err) {
        toast(err.message, "bad");
      } finally {
        $("cExport").disabled = false;
      }
    });
    $("cAdd").addEventListener("click", () => openAddContact());
    $("cImport").addEventListener("click", () => openImport());
    body.addEventListener("click", (e) => {
      const tr = e.target.closest("tr[data-id]");
      if (tr) openContact(tr.dataset.id);
    });
    showControls();
    // read once, then only when the server says a contact changed (a call, the bot, the dialer) - no polling.
    // A lost push channel reconnects by itself and re-reads then (live.js).
    load();
    const offPush = onContactsChanged(load);
    stopPoll = () => { offPush(); clearTimeout(typing); };
  },
  unmount() { stopPoll?.(); },
};

/** A file from the server (the Excel export), saved by the browser under the name the server gives. */
export async function download(path) {
  const res = await fetch(path, { credentials: "same-origin", headers: authHeaders() });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new Error(json.message_he || `HTTP ${res.status}`);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "contacts.xlsx";
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  toast("הקובץ ירד – אפשר לפתוח אותו באקסל", "ok");
}

/**
 * A lead added by hand (Eden, 30.11): one who called the college or wrote by email, not through Gold. The bot
 * calls it like any lead; a phone already on a contact is refused, with a link to that contact.
 */
function openAddContact() {
  const d = openDrawer({ title: "הוספת לקוח", sub: "לקוח שלא הגיע דרך גולד – התקשר למכללה או כתב במייל" });
  d.body.innerHTML = `<form class="stack" id="acForm" novalidate>
      <label class="field full">שם מלא <input id="acName" required maxlength="100" autocomplete="off"></label>
      <label class="field full">טלפון <input id="acPhone" required inputmode="tel" class="ltr" maxlength="30" placeholder="050-1234567" autocomplete="off"></label>
      <label class="field full">אימייל (לא חובה) <input id="acEmail" type="email" class="ltr" maxlength="120" autocomplete="off"></label>
      <label class="field full">חברה (לא חובה) <input id="acCompany" maxlength="120" autocomplete="off"></label>
      <label class="field full">הערות – במה התעניין, מה ביקש (לא חובה)
        <textarea id="acNotes" rows="3" maxlength="500" placeholder="למשל: מתעניין ביום העיון בזום בפברואר, מעדיף שיחזרו אחרי 12"></textarea></label>
      <div class="row"><button class="btn primary" id="acSave" type="submit">הוספה</button><span class="small" id="acNote"></span></div>
      <p class="small muted" style="margin:0">הבוט יתקשר אליו כמו לכל ליד, ויקרא את ההערות לפני השיחה.</p>
    </form>`;
  const $ = (id) => d.body.querySelector(`#${id}`);
  $("acName").focus();
  $("acForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const lead = {
      full_name: $("acName").value.trim(),
      phone: $("acPhone").value.trim(),
      ...($("acEmail").value.trim() && { email: $("acEmail").value.trim() }),
      ...($("acCompany").value.trim() && { company: $("acCompany").value.trim() }),
      ...($("acNotes").value.trim() && { notes: $("acNotes").value.trim() }),
    };
    if (lead.full_name.length < 2 || lead.phone.replace(/\D/g, "").length < 9) {
      $("acNote").textContent = "צריך שם וטלפון";
      return;
    }
    $("acSave").disabled = true;
    $("acNote").textContent = "";
    try {
      const r = await post("/api/admin/contacts", lead);
      toast("הלקוח נוסף", "ok");
      openContact(r.gold_record_id);
    } catch (err) {
      $("acNote").innerHTML = esc(err.message);
      $("acSave").disabled = false;
    }
  });
}

/** Gold's Excel (the file itself is the request body): POST /api/admin/contacts-import[?commit=1]. */
async function sendExcel(file, commit) {
  const res = await fetch(`/api/admin/contacts-import${commit ? "?commit=1" : ""}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { ...authHeaders(), "content-type": "application/octet-stream" },
    body: file,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) throw new Error(json.message_he || `HTTP ${res.status}`);
  return json;
}

/**
 * Gold's Excel from a Mishlav rep (Guy, 1.12: once a month or so, often the whole list again). First what the file
 * holds - new, already here, duplicates - and only on "טעינה" the new leads go in.
 */
function openImport() {
  const d = openDrawer({ title: "טעינת אקסל מגולד", sub: "נטענים רק לקוחות חדשים – מי שכבר קיים לא משתנה" });
  d.body.innerHTML = `<div class="stack">
      <p class="small" style="margin:0">מייצאים מגולד את רשימת הלקוחות לאקסל (כמו תמיד) ובוחרים כאן את הקובץ. אפשר להעלות את כל הרשימה – לקוח שכבר אצלנו לא ייטען שוב.</p>
      <label class="field full">קובץ אקסל מגולד <input id="imFile" type="file" accept=".xlsx"></label>
      <div id="imOut"></div>
    </div>`;
  const $ = (id) => d.body.querySelector(`#${id}`);
  const out = $("imOut");
  const n = (v) => Number(v).toLocaleString("he-IL");
  $("imFile").addEventListener("change", async () => {
    const file = $("imFile").files?.[0];
    if (!file) return;
    out.innerHTML = loadingState(3);
    let r;
    try {
      r = await sendExcel(file, false);
    } catch (err) {
      out.innerHTML = errorState(err.message, true);
      return;
    }
    const line = (label, value, note = "") => `<dt>${esc(label)}</dt><dd><b class="num">${n(value)}</b>${note ? ` <span class="muted small">${esc(note)}</span>` : ""}</dd>`;
    const dups = r.duplicate_list ?? [];
    out.innerHTML = `
      <dl class="kv">
        ${line("שורות בקובץ", r.rows)}
        ${line("חדשים – ייטענו", r.new, r.new ? `(${n(r.new_dialed)} מהם בקורסים שהבוט מתקשר אליהם)` : "")}
        ${line("כבר קיימים – לא ייטענו", r.existing, "אותו מזהה בגולד")}
        ${line("כפולים – לא ייטענו", r.duplicates, "אותו טלפון כמו לקוח אחר")}
        ${r.no_phone ? line("בלי טלפון תקין – לא ייטענו", r.no_phone) : ""}
        ${r.repeated ? line("מופיעים פעמיים בקובץ", r.repeated, "נספרו פעם אחת") : ""}
        ${r.no_id ? line("בלי מזהה – לא ייטענו", r.no_id) : ""}
      </dl>
      ${dups.length ? `<details style="margin:10px 0"><summary class="small">הכפולים (${n(r.duplicates)})</summary>
        <div class="table-wrap short"><table class="data"><thead><tr><th>שם</th><th>טלפון</th><th>כמו הלקוח</th></tr></thead><tbody>
        ${dups.map((x) => `<tr><td>${esc(x.full_name ?? x.gold_record_id)}</td><td class="ltr num">${esc(x.phone)}</td><td class="ltr small">${esc(x.same_as)}</td></tr>`).join("")}
        </tbody></table></div></details>` : ""}
      <div class="row">${r.new ? `<button class="btn primary" id="imGo">${icon("check")} טעינת ${n(r.new)} לקוחות חדשים</button>` : `<span class="muted">אין לקוחות חדשים לטעון.</span>`}<span class="small" id="imNote"></span></div>`;
    $("imGo")?.addEventListener("click", async () => {
      $("imGo").disabled = true;
      $("imNote").textContent = "טוען…";
      try {
        const done = await sendExcel(file, true);
        toast(`נטענו ${n(done.new)} לקוחות חדשים`, "ok");
        out.innerHTML = `<p class="small" style="margin:0">✓ נטענו ${n(done.new)} לקוחות חדשים. הבוט יתחיל להתקשר אליהם לפי התור.</p>`;
        $("imFile").value = "";
      } catch (err) {
        $("imNote").textContent = err.message;
        $("imGo").disabled = false;
      }
    });
  });
}

/** The contact drawer (also opened from the overview, calls and rep tasks). */
export async function openContact(id) {
  const d = openDrawer({ title: "לקוח", sub: `<span class="ltr">${esc(id)}</span>` });
  const load = async () => {
    let r;
    try { r = await get(`/api/admin/contacts/${encodeURIComponent(id)}`); } catch (e) { d.body.innerHTML = errorState(e.message); return; }
    const c = r.contact;
    const b = c.bot_state ?? {};
    const pi = b.phone_index ?? 1;
    const dialing = c[PHONE_COL[pi - 1]];
    const dnc = b.bot_status === "do_not_call";
    d.setTitle(`${esc(c.full_name ?? id)} ${statusChip(b.bot_status ?? "new")}`);
    d.setSub(`<span class="ltr">${esc(id)}</span>${c.status ? ` · בגולד: ${esc(c.status)}` : ""}`);
    const kv = (pairs) => `<dl class="kv">${pairs.filter(([, v]) => v !== null && v !== undefined && v !== "").map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
    const tasks = c.rep_tasks ?? [];
    // calling a customer from here is ours: Mishlav's users test with a call to themselves (שיחת בדיקה אליי)
    d.body.innerHTML = `
      <div class="row" style="margin-bottom:18px" ${isAdmin() ? "" : "hidden"}>
        <button class="btn primary" id="cDial" ${dnc || !dialing ? "disabled" : ""}>${icon("phone")} חייג עכשיו (בדיקה)</button>
        <span class="small muted">${dnc ? "ביקש לא להתקשר – אי אפשר לחייג" : dialing ? `מחייג ל-${pi === 1 ? "טלפון" : `טלפון ${pi}`} <span class="ltr">${esc(dialing)}</span>` : "אין מספר תקין"}</span>
      </div>
      <div class="section-title">אצל הבוט (גולד לא רואה)</div>
      ${kv([
        ["מצב", statusChip(b.bot_status ?? "new")],
        ["ניסיונות", `${b.attempts ?? 0}${b.no_answer_streak ? ` · ${b.no_answer_streak} ברצף בלי מענה` : ""}`],
        ["ענה בעבר", b.ever_answered ? "כן" : "לא"],
        ["שיחה אחרונה", b.last_call_at ? esc(fmtDateTime(b.last_call_at)) : null],
        ["תוצאה אחרונה", b.last_outcome ? esc(outcomeLabel(b.last_outcome)) : null],
        ["שיחה חוזרת", b.callback_at ? esc(fmtDateTime(b.callback_at)) : null],
        ["החיוג הבא", b.next_call_at ? `${esc(fmtDateTime(b.next_call_at))} <span class="faint">(${esc(fmtRel(b.next_call_at))})</span>` : null],
        ["יום עיון", b.interested_day_id ? `<span class="ltr">${esc(b.interested_day_id)}</span>` : null],
        ["מגדר (לבוט)", b.customer_gender ? esc(GENDER_HE[b.customer_gender]) : "ייקבע לפי השם"],
        ["עודכן לגולד", b.gold_changed_at ? esc(fmtDateTime(b.gold_changed_at)) : null],
      ])}
      <div class="section-title">משימות לנציג</div>
      ${tasks.length ? `<ul class="list card">${tasks.map((t) => `<li><div class="grow"><b>${esc(REP_REASON_HE[t.reason] ?? t.reason)}</b> <span class="small muted">· לחזור ${t.callback_at ? esc(fmtDateTime(t.callback_at)) : "בהקדם"}</span>${t.note ? `<div class="small muted">${esc(t.note)}</div>` : ""}</div>${t.done ? chip("טופל", "success") : chip("פתוחה", "warning")}</li>`).join("")}</ul>` : `<p class="small faint">אין משימות</p>`}
      <div class="section-title">שיחות (${r.calls.length})</div>
      ${r.calls.length ? `<ul class="list card">${r.calls.map((k) => `<li class="click" data-call="${esc(k.call_id)}"><div class="grow"><div>${esc(fmtDateTime(k.started_at))} <span class="small faint num">· ${fmtDuration(k.duration_sec)}</span></div></div>${outcomeChip(k.outcome)} ${originChip(k.origin)}</li>`).join("")}</ul>` : `<p class="small faint">עוד לא התקשרו</p>`}
      <div class="section-title">בגולד</div>
      ${kv(GOLD_FIELDS.map(([k, label]) => [label, k === "notes" ? notesHtml(c.notes) : k.startsWith("phone") ? (c[k] ? phoneLink(c[k]) : null) : c[k] ? esc(c[k]) : null]))}`;
    d.body.querySelectorAll("[data-call]").forEach((li) => (li.onclick = () => openCall(li.dataset.call)));
    d.body.querySelector("#cDial").onclick = async () => {
      const ok = await confirmDialog({
        title: `להתקשר עכשיו ל${c.full_name ?? "לקוח"}?`,
        text: `הבוט יחייג ל-<span class="ltr">${esc(dialing)}</span>. זו שיחת בדיקה (מסומנת 🧪), אבל היא מעדכנת את הרשומה ואת גולד כמו שיחה אמיתית.`,
        okLabel: "חייג",
      });
      if (!ok.ok) return;
      try {
        const res = await post("/test/phone/call", { contact_id: id });
        toast("מחייג…", "ok");
        openCall(res.call_id);
      } catch (e) { toast(e.message, "bad"); }
    };
  };
  await load();
}
