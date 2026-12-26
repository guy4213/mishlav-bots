// המשפטים של הבוט (admins only, for now): the fixed sentences the bot says word for word, as they are now. Change any
// of them (or none), press "בדיקה" once: the AI words each change by the bot's rules (by gender where it matters), the
// code checks it, and every scenario runs with them; only when all pass, "הפעלה" makes them a new version - the bot
// says them from its next call. Every version is kept, with who and when; going back to any of them is one click.
import { get, post } from "../api.js";
import { chip, confirmDialog, errorState, esc, fmtDateTime, loadingState, toast } from "../ui.js";

let data = null;
const edits = {}; // id -> the text in its box
let poll = null;
let rootEl = null;

const shown = (s) => ("all" in s.current ? s.current.all : s.current.unknown);
const changedIds = () => (data?.sentences ?? []).filter((s) => (edits[s.id] ?? shown(s)).trim() !== shown(s).trim() && (edits[s.id] ?? "").trim()).map((s) => s.id);
const busy = () => ["wording", "testing"].includes(data?.check?.state);

function versionsCard() {
  const rows = data.versions
    .map(
      (v) => `<div class="ver-row${v.id === data.active ? " on" : ""}">
        <div class="ver-top"><b>גרסה ${v.id}</b>${v.id === data.active ? chip("פעילה", "success", { dot: true }) : `<button class="btn sm" data-restore="${v.id}" ${busy() ? "disabled" : ""}>חזרה לגרסה הזו</button>`}</div>
        <div class="small">${esc(v.note)}</div>
        <div class="small muted">${esc(v.created_by)} · ${esc(fmtDateTime(v.created_at))}</div>
      </div>`,
    )
    .join("");
  return `<div class="card"><div class="card-head"><h2>גרסאות</h2><span class="sub">גרסה 1 = המשפטים של ההשקה</span></div>
    <div class="card-body flush ver-list">${rows}</div></div>`;
}

function wordedBox(id) {
  const w = data.check?.worded?.[id];
  const errs = data.check?.errors?.[id];
  if (!w && !errs) return "";
  const lines = w ? ("all" in w ? [["", w.all]] : [["לגבר", w.male], ["לאישה", w.female], ["כשלא ידוע", w.unknown]]) : [];
  return `<div class="ai-box${errs ? " bad" : ""}">
      ${w ? `<div class="ai-title">ככה הבוט יגיד:</div>${lines.map(([g, t]) => `<div class="ai-line">${g ? chip(g, g === "לגבר" ? "info" : g === "לאישה" ? "violet" : "muted") : ""}<span>${esc(t)}${"all" in w ? ' <span class="muted">יום נעים, להתראות.</span>' : ""}</span></div>`).join("")}` : ""}
      ${errs ? errs.map((e) => `<div class="ai-err">⚠️ ${esc(e)}</div>`).join("") : ""}
    </div>`;
}

// the parts the bot fills in itself (<היום שבחר>): kept in every wording, whatever is written
function tagNote(s) {
  const tags = [...new Set(shown(s).match(/<[^<>]+>/g) ?? [])];
  return tags.length ? `<div class="small muted"><b>${esc(tags.join(" "))}</b> – הבוט ממלא לבד את מה שהלקוח בחר. גם אם תמחקו, הוא יישאר במשפט.</div>` : "";
}

function sentenceRow(s) {
  const val = edits[s.id] ?? shown(s);
  const edited = changedIds().includes(s.id);
  const genders = "all" in s.current ? "" : `<details class="s-g"><summary>לגבר ולאישה</summary><div>לגבר: ${esc(s.current.male)}</div><div>לאישה: ${esc(s.current.female)}</div></details>`;
  return `<div class="s-row${edited ? " edited" : ""}" data-id="${s.id}">
    <div class="s-name"><b>${esc(s.name)}</b><span class="small muted">${esc(s.when)}</span>
      <span>${edited ? chip("נערך", "info", { dot: true }) : s.changed ? chip("שונה", "warning", { dot: true }) : chip("מקורי")}</span></div>
    <div class="s-text">
      <textarea rows="2" data-in="${s.id}" maxlength="1000" aria-label="${esc(s.name)}" ${busy() ? "disabled" : ""}>${esc(val)}</textarea>
      ${tagNote(s)}
      ${genders}
      ${wordedBox(s.id)}
    </div>
  </div>`;
}

function resultsBody() {
  const c = data.check;
  if (!c) return "";
  if (c.state === "wording") return `<div class="small">⏳ ה-AI מנסח את המשפטים לפי החוקים של הבוט…</div>`;
  if (c.state === "invalid") return `<div class="test-box bad">חלק מהמשפטים לא עברו – מסומנים באדום. לתקן ולבדוק שוב.</div>`;
  if (c.state === "error") return `<div class="test-box bad">הבדיקה לא הצליחה: ${esc(c.error ?? "")}</div>`;
  if (c.state === "testing") {
    const pct = c.total ? Math.round((c.done / c.total) * 100) : 0;
    return `<div class="test-box"><b>מריץ את כל תרחישי השיחה…</b><div class="bar"><i style="width:${pct}%"></i></div>
      <div class="small muted">${c.done} מתוך ${c.total || "…"} · בערך 5 דקות. אפשר לעזוב את המסך.</div></div>`;
  }
  const failed = c.results.filter((r) => !r.pass && !r.failsAnyway);
  const shaky = c.results.filter((r) => !r.pass && r.failsAnyway);
  const passed = c.results.filter((r) => r.pass).length;
  return `${c.state === "passed" ? `<div class="test-box ok">✅ כל התרחישים עברו (${passed}/${c.results.length})</div>` : `<div class="test-box bad">❌ ${failed.length} תרחישים נכשלו בגלל השינוי – לתקן ולבדוק שוב</div>`}
    ${failed.map((r) => `<div class="small"><b>${esc(r.id)} · ${esc(r.name)}</b><br>${esc(r.reasons.join(" · "))}</div>`).join("")}
    ${shaky.length ? `<div class="small muted">נכשלו גם עם המשפטים הנוכחיים (לא חוסם): ${shaky.map((r) => esc(r.id)).join(", ")}</div>` : ""}`;
}

function actionCard() {
  const n = changedIds().length;
  const c = data.check;
  let buttons;
  if (busy()) buttons = `<button class="btn primary" disabled>בודק…</button>`;
  else if (c?.state === "passed") buttons = `<button class="btn success" id="sActivate">הפעלה (${Object.keys(c.worded).length})</button><button class="btn" id="sReset">ביטול</button>`;
  else buttons = `<button class="btn primary" id="sCheck" ${n ? "" : "disabled"}>בדיקה</button>${n ? '<button class="btn" id="sReset">ביטול השינויים</button>' : ""}`;
  return `<div class="card"><div class="card-head"><h2>בדיקה והפעלה</h2></div><div class="card-body stack" style="gap:12px">
    <div class="small muted">משנים בתיבות כמה משפטים שרוצים → "בדיקה": ה-AI מנסח לפי החוקים ורצים כל תרחישי השיחה → רק אם הכול עבר, "הפעלה". הבוט אומר אותם מהשיחה הבאה.</div>
    <div class="s-count">${busy() || c?.state === "passed" ? "" : n ? `${n} משפטים נערכו` : "לא נערך אף משפט"}</div>
    <div class="row">${buttons}</div>
    <div id="sResults" class="stack" style="gap:8px">${resultsBody()}</div>
  </div></div>`;
}

function render() {
  const groups = [...new Set(data.sentences.map((s) => s.group))];
  rootEl.innerHTML = `<div class="sent-layout">
    <div class="stack sent-main">
      ${groups.map((g) => `<div class="card"><div class="card-head"><h2>${esc(g)}</h2><span class="sub">${data.sentences.find((x) => x.group === g).closing ? 'אחרי כל משפט כאן הבוט אומר לבד "יום נעים, להתראות."' : "בתיבה: כשלא ידוע אם גבר או אישה. ה-AI מכין לבד גם לגבר ולאישה."}</span></div><div class="card-body flush">${data.sentences.filter((s) => s.group === g).map(sentenceRow).join("")}</div></div>`).join("")}
      <div class="small muted">סדר השיחה, מתי שולחים קישור ואיך הבוט פונה ללקוח – לא משתנים מכאן.</div>
    </div>
    <aside class="stack sent-side"><div id="sAction">${actionCard()}</div>${versionsCard()}</aside>
  </div>`;
  fit();
}

// a box as tall as its text
function fit() {
  for (const t of rootEl.querySelectorAll("textarea[data-in]")) { t.style.height = "auto"; t.style.height = `${t.scrollHeight + 2}px`; }
}

async function load() {
  data = await get("/api/admin/sentences");
  render();
  if (busy() && !poll) poll = setInterval(async () => {
    try {
      const was = data?.check?.state;
      data = await get("/api/admin/sentences");
      if (!busy()) { clearInterval(poll); poll = null; render(); return; }
      if (data.check?.state !== was) render(); // the AI's wording is in: shown in each row
      else rootEl.querySelector("#sResults").innerHTML = resultsBody();
    } catch {}
  }, 2500);
}

export default {
  id: "sentences",
  title: "המשפטים של הבוט",
  icon: "logs",
  async mount(root) {
    rootEl = root;
    root.innerHTML = loadingState(5);
    try {
      await load();
    } catch (e) {
      root.innerHTML = errorState(e.message);
      return;
    }
    root.oninput = (e) => {
      const id = e.target.dataset?.in;
      if (!id) return;
      edits[id] = e.target.value;
      e.target.style.height = "auto";
      e.target.style.height = `${e.target.scrollHeight + 2}px`;
      const row = e.target.closest(".s-row");
      row.classList.toggle("edited", changedIds().includes(id));
      row.querySelector(".s-name > span:last-child").innerHTML = changedIds().includes(id) ? chip("נערך", "info", { dot: true }) : data.sentences.find((x) => x.id === id).changed ? chip("שונה", "warning", { dot: true }) : chip("מקורי");
      root.querySelector("#sAction").innerHTML = actionCard();
    };
    root.onclick = async (e) => {
      const t = e.target.closest("button");
      if (!t || t.disabled) return;
      try {
        if (t.id === "sCheck") {
          const changes = Object.fromEntries(changedIds().map((id) => [id, edits[id].trim()]));
          t.disabled = true;
          await post("/api/admin/sentences/check", { changes });
          await load();
        } else if (t.id === "sReset") {
          for (const k of Object.keys(edits)) delete edits[k];
          if (data.check && !busy()) data.check = null;
          render();
        } else if (t.id === "sActivate") {
          const { ok } = await confirmDialog({ title: "להפעיל את המשפטים החדשים?", text: "הבוט יגיד אותם מהשיחה הבאה. אפשר לחזור לכל גרסה קודמת בלחיצה.", okLabel: "הפעלה" });
          if (!ok) return;
          const r = await post("/api/admin/sentences/activate", {});
          for (const k of Object.keys(edits)) delete edits[k];
          toast(`הופעלה גרסה ${r.version} – מהשיחה הבאה`, "ok");
          await load();
        } else if (t.dataset.restore) {
          const v = Number(t.dataset.restore);
          const { ok } = await confirmDialog({ title: `לחזור לגרסה ${v}?`, text: "הבוט יגיד את המשפטים של הגרסה הזו מהשיחה הבאה. החזרה נשמרת כגרסה חדשה.", okLabel: "חזרה" });
          if (!ok) return;
          const r = await post("/api/admin/sentences/restore", { version: v });
          for (const k of Object.keys(edits)) delete edits[k];
          toast(`חזרה לגרסה ${v} (נשמרה כגרסה ${r.version})`, "ok");
          await load();
        }
      } catch (err) {
        toast(err.message, "bad");
        await load().catch(() => {});
      }
    };
  },
  unmount() {
    clearInterval(poll);
    poll = null;
  },
};
