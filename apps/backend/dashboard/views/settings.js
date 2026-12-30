// הגדרות (admins only, Guy 13.12): our own settings, from the dashboard - a rep's callback (from the next business
// day, minutes per callback, reps at once), the caller's words over the bot (by meaning or by length), the alerts'
// phone, the pilot's daily limit, the bot's voice and model. Kept in Supabase (dialer_control): a deploy keeps them,
// used from the next call / the next hand-off. The server enforces admins only (access.ts).
import { get, post } from "../api.js";
import { errorState, esc, fmtDateTime, loadingState, toast } from "../ui.js";

/** One save button for a card: posts what `read()` returns to /api/admin/settings. */
function saver(el, id, read, done) {
  el.querySelector(`#${id}`).onclick = async (e) => {
    let body;
    try {
      body = read();
    } catch (err) {
      return toast(err.message, "bad");
    }
    e.target.disabled = true;
    try {
      const r = await post("/api/admin/settings", body);
      toast("נשמר. חל מהשיחה הבאה", "ok");
      done?.(r.settings);
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
}

const int = (el, id, min, max, what) => {
  const n = Number(el.querySelector(`#${id}`).value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${what}: מספר שלם בין ${min} ל-${max}`);
  return n;
};

function repCard(el, s) {
  el.innerHTML = `<div class="card-head"><h2>חזרה של נציג</h2></div><div class="card-body stack">
      <label class="switch full"><input type="checkbox" id="stNextDay" ${s.rep_next_day_only ? "checked" : ""}> נציג חוזר ללקוח רק מיום העסקים הבא</label>
      <p class="small muted">עד שה-CRM של מישלב יתעדכן במהלך היום (היום הוא מתעדכן רק בסוף יום העסקים). לקוח שמבקש היום – הבוט מציע לו את אותה שעה ביום העסקים הבא.</p>
      <div class="grid cols-2">
        <label class="field">דקות לכל חזרה <input type="number" id="stSlot" min="1" max="120" value="${s.rep_slot_minutes}"></label>
        <label class="field">כמה נציגים חוזרים באותו זמן <input type="number" id="stParallel" min="1" max="20" value="${s.rep_parallel}"></label>
      </div>
      <p class="small muted">כך שני לקוחות לא נקבעים לאותן דקות. אם השעה שביקש תפוסה – נקבעת הפנויה הבאה (עד חצי שעה אחרי בלי לשאול, יותר מזה הבוט מציע ללקוח).</p>
      <div class="row"><button class="btn primary sm" id="stRepSave">שמירה</button></div>
    </div>`;
  saver(el, "stRepSave", () => ({
    rep_next_day_only: el.querySelector("#stNextDay").checked,
    rep_slot_minutes: int(el, "stSlot", 1, 120, "דקות לכל חזרה"),
    rep_parallel: int(el, "stParallel", 1, 20, "נציגים באותו זמן"),
  }));
}

function overlapCard(el, s) {
  el.innerHTML = `<div class="card-head"><h2>כשהלקוח מדבר על הבוט</h2></div><div class="card-body stack">
      <label class="switch full"><input type="checkbox" id="stJudge" ${s.overlap_judge ? "checked" : ""}> להבין מה הלקוח אמר (תמלול + שיפוט לפי משמעות)</label>
      <p class="small muted">דלוק: "כן", "אוקיי", שיעול – הבוט ממשיך; שאלה או בקשה – הבוט עוצר. כבוי: לפי אורך הדיבור בלבד, כמו בגרסה 2.6. אם שירות נופל, המערכת עוברת לבד לשיטה הישנה לחצי שעה ושולחת התראה – אין צורך לגעת כאן.</p>
      <label class="field">אחרי כמה זמן דיבור הבוט עוצר בכל מקרה (אלפיות שנייה) <input type="number" id="stLong" min="300" max="5000" step="100" value="${s.overlap_long_ms}"></label>
      <div class="row"><button class="btn primary sm" id="stOverlapSave">שמירה</button></div>
    </div>`;
  saver(el, "stOverlapSave", () => ({
    overlap_judge: el.querySelector("#stJudge").checked,
    overlap_long_ms: int(el, "stLong", 300, 5000, "זמן דיבור"),
  }));
}

/** יתרות: what is left at the providers, as last checked (hourly, alerts.ts). */
function balancesCard(el, balances) {
  const by = Object.fromEntries(balances.map((b) => [b.key, b]));
  const row = (name, b, none) =>
    `<dt>${name}</dt><dd>${b ? `${b.low ? "🔴 " : ""}${esc(b.text)} <span class="muted small">(נבדק ${esc(fmtDateTime(b.checked))})</span>` : `<span class="muted">${none}</span>`}</dd>`;
  el.innerHTML = `<div class="card-head"><h2>יתרות</h2></div><div class="card-body stack">
      <dl class="kv">
        ${row("ElevenLabs", by.elevenlabs, "עוד לא נבדק (בדיקה דקה אחרי שהשרת עולה, ואז כל שעה)")}
        <dt>Google (Gemini)</dt><dd><span class="muted">אין לגוגל בדיקת יתרה – מקבלים התראה כשיש חריגה</span></dd>
      </dl>
    </div>`;
}

/**
 * The morning report's receivers, chosen from the dashboard's users (Guy, 26.12): a box each, by name. A phone saved
 * before that is no user's stays as its own box, so nothing is dropped unseen.
 */
function reportWho(s, users) {
  const local = (p) => String(p ?? "").replace(/^\+972/, "0");
  const chosen = String(s.report_phones ?? "").split(",").filter(Boolean);
  const ROLE = { admin: "צוות הפרויקט", mishlav: "מישלב" };
  const people = users.filter((u) => u.active !== false && u.phone).map((u) => ({ phone: u.phone, label: `${esc(u.name)} <span class="muted small">· ${ROLE[u.role] ?? ""}</span>` }));
  for (const p of chosen) if (!people.some((u) => u.phone === p)) people.push({ phone: p, label: `<span class="ltr">${esc(local(p))}</span> <span class="muted small">· לא משתמש בדשבורד</span>` });
  if (!people.length) return `<span class="small muted">אין משתמשים – מוסיפים במסך "משתמשים".</span>`;
  return people.map((u) => `<label class="switch full"><input type="checkbox" data-report="${esc(u.phone)}" ${chosen.includes(u.phone) ? "checked" : ""}> ${u.label}</label>`).join("");
}

/**
 * How the bot works (Guy, 27.12): what is set now - the days and hours it calls in (admins change them here), and the
 * rest of its rules as they are (settings.yaml).
 */
const DAY_HE = { sun: "ראשון", mon: "שני", tue: "שלישי", wed: "רביעי", thu: "חמישי", fri: "שישי", sat: "שבת" };
function rulesCard(el, r) {
  if (!r) { el.innerHTML = ""; el.hidden = true; return; }
  const h = r.hours;
  const ymd = (d) => d.split("-").reverse().slice(0, 2).map(Number).join(".");
  const retry = r.no_answer_retry.map((x, i) => `${i + 1}. ${x.after_hours ? `אחרי ${x.after_hours} שעות (באותו יום אם עוד פתוח)` : x.business_days === 1 ? "ביום העבודה הבא" : `אחרי ${x.business_days} ימי עבודה`}`).join(" · ");
  const fromFile = h.from_file && h.open === h.from_file.open && h.close === h.from_file.close && h.days.join() === h.from_file.days.join();
  el.innerHTML = `<div class="card-head"><h2>איך הבוט עובד</h2><span class="sub">מה מוגדר עכשיו</span></div><div class="card-body stack">
      <div class="field">ימים שהבוט מחייג בהם
        <div class="day-picks">${Object.entries(DAY_HE).map(([d, he]) => `<label class="day-pick"><input type="checkbox" data-day="${d}" ${h.days.includes(d) ? "checked" : ""}> ${he}</label>`).join("")}</div></div>
      <div class="row" style="gap:12px">
        <label class="field" style="flex:1">משעה <input type="time" id="stOpen" value="${esc(h.open)}"></label>
        <label class="field" style="flex:1">עד שעה <input type="time" id="stClose" value="${esc(h.close)}"></label>
      </div>
      <p class="small muted" style="margin:0">חל על החייגן, על הניסיונות החוזרים, על מועדי החזרה של נציג ועל מה שהבוט אומר ללקוח על שעות הפעילות – מהדקה הקרובה.${fromFile ? "" : ` ברירת המחדל: ${h.from_file ? `${h.from_file.days.map((d) => DAY_HE[d]).join(", ")} · ${h.from_file.open}–${h.from_file.close}` : ""}.`}</p>
      <div class="row"><button class="btn primary sm" id="stHoursSave">שמירת שעות</button>${fromFile ? "" : '<button class="btn sm" id="stHoursReset">חזרה לברירת המחדל</button>'}</div>
      <dl class="kv">
        <dt>חגים (לא מחייגים)</dt><dd>${r.holidays.length ? esc(r.holidays.map(ymd).join(", ")) : "אין"}</dd>
        <dt>ערבי חג</dt><dd>${r.half_days.length ? esc(r.half_days.map((x) => `${ymd(x.date)} עד ${x.close}`).join(", ")) : "אין"}</dd>
        <dt>מגבלה יומית</dt><dd>${r.daily_limit ? `${r.daily_limit} חיוגים ביום (כולל ניסיונות חוזרים)` : "בלי מגבלה"}</dd>
        <dt>לקוח לא ענה</dt><dd>${esc(retry)}</dd>
        <dt>מתי מפסיקים</dt><dd>אחרי ${r.no_answer_streak_max} פעמים ברצף בלי מענה, או ${r.max_total_calls} שיחות בסך הכול</dd>
        <dt>צלצול</dt><dd>עד ${r.ring_timeout_s} שניות, ואז נחשב "לא ענה"</dd>
        <dt>בין שיחה לשיחה</dt><dd>${r.pause_between_calls_s} שניות</dd>
        <dt>דוח הבוקר</dt><dd>${esc(r.report_time)} בימי עבודה</dd>
      </dl>
    </div>`;
  const reload = async () => rulesCard(el, (await get("/api/admin/rules")).rules);
  saver(el, "stHoursSave", () => ({
    business_hours: { open: el.querySelector("#stOpen").value, close: el.querySelector("#stClose").value, days: [...el.querySelectorAll("input[data-day]:checked")].map((i) => i.dataset.day) },
  }), reload);
  const reset = el.querySelector("#stHoursReset");
  if (reset) saver(el, "stHoursReset", () => ({ business_hours: null }), reload);
}

async function alertsCard(el, s, list, users = []) {
  const local = (p) => String(p ?? "").replace(/^\+972/, "0");
  el.innerHTML = `<div class="card-head"><h2>התראות</h2></div><div class="card-body stack">
      <p class="small muted">כל שעה המערכת בודקת את היתרה ב-ElevenLabs ובזדרמה, ומתריעה גם כשוואטסאפ ללקוח לא נשלח או ששיפוט המילים על הבוט עבר לשיטה הישנה. ההתראה מופיעה כפס אדום למעלה, ונשלחת בוואטסאפ למספר הזה (אחרי שהתבנית אושרה ב-Texter).</p>
      <label class="field">מספר וואטסאפ להתראות <input type="tel" id="stPhone" class="ltr" maxlength="20" placeholder="050-1234567" value="${esc(local(s.alert_phone))}"></label>
      <div class="field">דוח הבוקר – מי מקבל אותו בוואטסאפ
        <div class="report-who">${reportWho(s, users)}</div></div>
      <p class="small muted" style="margin:0">כל בוקר ב-8:00 (בימי עבודה): הלקוחות של יום העבודה הקודם, עם קובץ האקסל. ביום בלי שיחות לא נשלח כלום.</p>
      <div class="row"><button class="btn primary sm" id="stAlertSave">שמירה</button>
        <span class="row" style="gap:6px;margin-inline-start:auto"><select id="stTestKind" style="width:auto" aria-label="מה לשלוח לבדיקה"><option value="alert">התראה</option><option value="report">דוח בוקר</option></select><button class="btn sm" id="stAlertTest">שליחת בדיקה</button></span></div>
      <p class="small muted" style="margin:0">"דוח בוקר" לבדיקה נשלח רק אליך, עם השיחות של היום עד עכשיו (ביום שאינו יום עבודה – של יום העבודה האחרון), גם אם לא היו שיחות. אם טקסטר עוד לא אישר את התבנית, תופיע כאן ההודעה שלו.</p>
      <div class="small">${list.length ? list.map((a) => `<div>🔴 ${esc(a.text)} <span class="muted">(מ-${esc(fmtDateTime(a.since))})</span></div>`).join("") : "אין התראות פתוחות."}</div>
    </div>`;
  saver(el, "stAlertSave", () => ({
    alert_phone: el.querySelector("#stPhone").value.trim() || null,
    report_phones: [...el.querySelectorAll("input[data-report]:checked")].map((i) => i.dataset.report).join(",") || null,
  }));
  el.querySelector("#stAlertTest").onclick = async (e) => {
    const report = el.querySelector("#stTestKind").value === "report";
    e.target.disabled = true;
    try {
      if (report) {
        const r = await post("/api/admin/report/test", {});
        toast(`נשלח אליך דוח בוקר לבדיקה – ${r.day}, ${r.contacts} אנשי קשר`, "ok");
      } else {
        await post("/api/admin/alerts/test", {});
        toast("נשלחה התראת בדיקה (אם התבנית מאושרת והמספר שמור)", "ok");
      }
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
}

// the voices' Hebrew words come with the list (GET /api/admin/voice: labels)

/**
 * The pilot's daily limit (admins only: not shown to Mishlav's users nor in "view as Mishlav"): at most N automatic
 * calls a day, so every call can be checked, raised step by step. Rendered once: typing isn't lost to the live refresh.
 */
async function limitCard(el) {
  const head = `<div class="card-head"><h2>מגבלת שיחות יומית (פיילוט)</h2></div>`;
  let d;
  try {
    d = (await get("/api/admin/dialer")).dialer;
  } catch (e) {
    el.innerHTML = head + errorState(e.message, true);
    return;
  }
  el.innerHTML = `${head}<div class="card-body stack">
      <label class="field full">כמה שיחות אוטומטיות ביום, לכל היותר
        <input type="number" id="ovLimit" min="1" max="1000" placeholder="בלי מגבלה" value="${d?.daily_limit ?? ""}">
      </label>
      <div class="row"><button class="btn primary sm" id="ovLimitSave">שמירה</button>
        <span class="small muted">כשמגיעים למספר, החיוג נעצר עד מחר. ריק = בלי מגבלה. שיחות בדיקה לא נספרות.</span></div>
      <label class="field full">מתוכן, כמה שיחות חוזרות (ללקוחות שלא ענו)
        <input type="number" id="ovRetry" min="0" max="1000" value="${d?.retry_limit ?? ""}">
      </label>
      <div class="row"><button class="btn primary sm" id="ovRetrySave">שמירה</button>
        <span class="small muted">קודם מתקשרים ללקוחות חדשים, ואחריהם לשיחות החוזרות, עד המספר הזה. שיחות שלקוח קבע יוצאות תמיד בזמן.</span></div>
    </div>`;
  el.querySelector("#ovRetrySave").onclick = async (e) => {
    const raw = el.querySelector("#ovRetry").value.trim();
    if (!raw) return toast("צריך להכניס מספר", "bad");
    const retry_limit = Number(raw);
    e.target.disabled = true;
    try {
      await post("/api/admin/dialer/retry-limit", { retry_limit });
      toast(`נשמר: עד ${retry_limit} שיחות חוזרות ביום`, "ok");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
  el.querySelector("#ovLimitSave").onclick = async (e) => {
    const raw = el.querySelector("#ovLimit").value.trim();
    const daily_limit = raw ? Number(raw) : null;
    e.target.disabled = true;
    try {
      await post("/api/admin/dialer/limit", { daily_limit });
      toast(daily_limit ? `נשמר: עד ${daily_limit} שיחות ביום` : "נשמר: בלי מגבלה", "ok");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
}

/** קול הבוט: the team picks the voice for every call; it is kept in Supabase and used from the next call. */
async function voiceCard(el) {
  const head = `<div class="card-head"><h2>קול הבוט</h2></div>`;
  let r;
  try {
    r = await get("/api/admin/voice");
  } catch (e) {
    el.innerHTML = head + errorState(e.message, true);
    return;
  }
  const opt = (v, cur) => `<option value="${esc(v)}"${v === cur ? " selected" : ""}>${esc(v)} – ${esc(r.labels?.[v] ?? "")}</option>`;
  el.innerHTML = `${head}<div class="card-body stack">
      <label class="field full">הקול בכל השיחות <select id="ovVoiceSel">
        <option value=""${r.voice ? "" : " selected"}>ברירת המחדל של השרת (${esc(r.server_voice)})</option>
        ${r.voices.map((v) => opt(v, r.voice)).join("")}
      </select></label>
      <div class="row"><button class="btn primary sm" id="ovVoiceSave">שמירה</button>
        <span class="small muted">חל מהשיחה הבאה. לשמוע קול לפני שבוחרים: שיחת בדיקה במסך "בדיקות".</span></div>
    </div>`;
  el.querySelector("#ovVoiceSave").onclick = async (e) => {
    const voice = el.querySelector("#ovVoiceSel").value || null;
    e.target.disabled = true;
    try {
      await post("/api/admin/voice", { voice });
      toast(`הקול נשמר: ${voice ?? "ברירת המחדל של השרת"}`, "ok");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
}

/** מודל הבוט (Guy, 1.12): the Gemini Live model for every call - compared on test calls first, then picked here. */
async function modelCard(el) {
  const head = `<div class="card-head"><h2>מודל הבוט</h2></div>`;
  let r;
  try {
    r = await get("/api/admin/model");
  } catch (e) {
    el.innerHTML = head + errorState(e.message, true);
    return;
  }
  const opt = (m, cur) => `<option value="${esc(m)}"${m === cur ? " selected" : ""}>${esc(r.labels?.[m] ?? m)}</option>`;
  el.innerHTML = `${head}<div class="card-body stack">
      <label class="field full">המודל בכל השיחות <select id="ovModelSel">
        <option value=""${r.model ? "" : " selected"}>ברירת המחדל של השרת (${esc(r.labels?.[r.server_model] ?? r.server_model)})</option>
        ${r.models.map((m) => opt(m, r.model)).join("")}
      </select></label>
      <div class="row"><button class="btn primary sm" id="ovModelSave">שמירה</button>
        <span class="small muted">חל מהשיחה הבאה. להשוות לפני שבוחרים: שיחת בדיקה עם מודל אחר במסך "בדיקות".</span></div>
    </div>`;
  el.querySelector("#ovModelSave").onclick = async (e) => {
    const model = el.querySelector("#ovModelSel").value || null;
    e.target.disabled = true;
    try {
      await post("/api/admin/model", { model });
      toast(`המודל נשמר: ${model ? (r.labels?.[model] ?? model) : "ברירת המחדל של השרת"}`, "ok");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      e.target.disabled = false;
    }
  };
}

export default {
  id: "settings",
  title: "הגדרות",
  icon: "settings",
  async mount(root) {
    root.innerHTML = `<div class="grid cols-2">
        <div class="stack"><div class="card" id="stRules"></div><div class="card" id="stRep">${loadingState(3)}</div><div class="card" id="stOverlap"></div><div class="card" id="stAlerts"></div></div>
        <div class="stack"><div class="card" id="stBalances"></div><div class="card" id="stLimit"></div><div class="card" id="stVoice"></div><div class="card" id="stModel"></div></div>
      </div>`;
    const $r = (id) => root.querySelector(`#${id}`);
    limitCard($r("stLimit"));
    voiceCard($r("stVoice"));
    modelCard($r("stModel"));
    let s;
    try {
      s = (await get("/api/admin/settings")).settings;
    } catch (e) {
      $r("stRep").innerHTML = errorState(e.message, true);
      return;
    }
    let a = { alerts: [], balances: [] };
    try {
      a = await get("/api/admin/alerts");
    } catch {}
    let users = [];
    try {
      users = (await get("/api/admin/users")).users ?? [];
    } catch {}
    get("/api/admin/rules").then((r) => rulesCard($r("stRules"), r.rules), (e) => ($r("stRules").innerHTML = errorState(e.message)));
    repCard($r("stRep"), s);
    overlapCard($r("stOverlap"), s);
    alertsCard($r("stAlerts"), s, a.alerts, users);
    balancesCard($r("stBalances"), a.balances);
  },
};
