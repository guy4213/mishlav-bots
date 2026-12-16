# Mishlav Study-Day Bot — Roadmap & Tasks

> Owners: **G** = Guy (voice/providers), **Y** = Yair (system), **G+Y** = together.
> Hours are the PDF estimates. Status: `[x]` done · `[ ]` open · `[~]` partly done / placeholder.

## Milestones

| # | Milestone | Exit criterion | Depends on |
|---|-----------|---------------|-----------|
| M1 | Test infra ready | Tools server + log + scoring running locally, reachable through ngrok with secret | — |
| M2 | Provider C set up | C (Gemini Live) completes one test call end-to-end against the tools server (A, B only if C fails) | M1 |
| M3 | **Provider decision** | C's 6 calls scored (+ A, B if needed); summary shows a winner (or STOP → Mishlav) | M2 |
| M4 | Shared system ready | Importer → Supabase → Dialer → MockProvider → Export passes integration + load tests | M1 (parallel to M2–M3) |
| M5 | Winning branch integrated | Real provider replaces MockProvider; text tests green per commit | M3, M4 |
| M6 | Pilot | 6 real calls via Voice Center from the college number; Mishlav approves defaults | M5 |

```
M1 ──► M2 ──► M3 ──┐
  └──────► M4 ─────┴──► M5 ──► M6
```

---

## Phase 1 — Test infrastructure (~5h, G) → M1

- [x] **1.1 Repo & structure** (~1h) — npm workspaces, `apps/backend`, `packages/shared`, `config/`, `tests/`, `scripts/`, tsconfig, vitest, `.env.example`, README.
- [~] **1.2 Prompt & knowledge** (~2h) — only the real materials are open (blocked on Mishlav)
  - [x] `config/prompt.md` — flow 4.5, rules 4.6, boundaries 4.2, Hebrew lock, voicemail/card rules
  - [x] Study days: the yellow page 2027 (`docs/yellow-page-2027.md`), in Supabase `study_days`, edited in the dashboard ("ימי עיון"); `general.md` prices, benefit, cancellation from the yellow page
  - [ ] Course numbers and purchase links per study day (not on the yellow page; Mishlav fills them in the dashboard)
  - [ ] Which Gold field takes the course number (today: in the bot's note)
- [x] **1.3 Tools server with log** (~1h)
  - [x] 5 endpoints with fixed answers, strict schemas, `ok:false` errors
  - [x] Business-hours logic for `schedule_callback` (Sun–Thu 09–17, holidays, DST)
  - [x] Shared-secret auth, `auth_failure` logging
  - [x] JSONL tool log, card-number redaction
  - [x] Test sessions (`/test/session`) + metrics ingestion (`/test/metrics`)
- [x] **1.4 ngrok** (~1h) — `npm run dev:tunnel` (in-process; token from `NGROK_AUTHTOKEN` or ngrok's `ngrok.yml`) or `ngrok http 127.0.0.1:8787`
  - [x] Verified through the tunnel: `/healthz` 200, missing/wrong secret 401 (+ `auth_failure` logged), `simulate --all` 14/14 with 0 failed calls
  - Note: free ngrok gives a new URL on every start → update the provider webhooks each session (or reserve a static domain)
- [x] **1.5 Scenarios & scoring**
  - [x] 6 core scenarios + 8 adversarial, with expectations and ideal tool calls
  - [x] `score-calls` → `results/results.csv` + `results/summary.md` + decision
  - [x] `simulate` smoke test, `session` CLI, `tools:export`
- [x] **1.6 Verify holiday list** in `settings.yaml` against the Hebrew calendar — dates correct; added missing Erev Shvi'i shel Pesach half day (2027-04-27); `apps/backend/test/settings.test.ts` now guards the list
  - [ ] By Aug 2027: add the 5788 holidays (Pesach 2028 on); the test fails from 2027-08-24, when the list stops covering the 60-day callback window
  - [ ] With Mishlav: half-day close time (13:00 test default) and Chol HaMoed calling

## Phase 3 — Provider testing (~10h, G) → M2, M3

> **Order changed by team decision: C → A → B** (PDF: A, B+C). Gemini Live goes first and has top
> priority in the decision (`provider_priority: [C, A, B]`). If C passes all 5 criteria it wins and
> 3.2 / 3.3 are skipped (optional: run them anyway to compare cost).

### 3.1 Provider C — LiveKit + Gemini Live, FIRST (~3h)
- [x] Accounts: LiveKit Cloud (URL, API key + secret), Gemini API key (AI Studio) → `apps/voice-worker/.env` (Python via `uv` — done)
- [x] Dashboard: `npm run lab` → step-by-step tests, browser-mic calls via LiveKit, live tool calls + transcript, manual form, progress + decision (verified: worker registers with LiveKit, dashboard token dispatches it)
- [x] Fill `GOOGLE_API_KEY` in `.env`, then a first browser call from the dashboard (Live API needs `api_version=v1alpha`)
- [x] `apps/voice-worker`: Python agent (LiveKit Agents 1.8.11) with Gemini `RealtimeModel` — model `gemini-3.8-live` (confirm exact id against the Gemini API model list at setup); switch `VOICE_PROVIDER=gemini | soniox_eleven` so B reuses it
- [x] Load `config/prompt.md` + knowledge, substitute variables (first_name / day from the active scenario); Hebrew lock via prompt; transcript to `logs/transcripts/`
- [x] 5 function tools (from `config/tools.json`) → POST to tools server with secret, `X-Provider: C`, `X-Call-Id: <room>`; `end_call` hangs up — verified live against the tools server
- [x] Post per-turn metrics (end-of-user-speech → first audio, Gemini TTFA as provider time) to `/test/metrics`
- [ ] Rent LiveKit US number + dispatch rule → agent `mishlav-c` (inbound only; Build plan = 50 free inbound min). No ngrok needed for C
- [x] Israeli number without LiveKit: `apps/phone` (`npm run phone`) — Zadarma SIP line (+972555172508) ↔ Gemini Live `gemini-3.1-flash-live-preview`, same prompt/knowledge/tools, inbound + outbound; SIP code from `gemini-live-agent`. Verified: registration, and a text-driven call against real Gemini + tools server (opening, `get_day_info`, `end_call`)
- [ ] First real call on the Zadarma number → read `logs/transcripts/`, `logs/tool-calls.jsonl`
- [ ] One inbound test call → check `GET /test/calls`
- [~] Run S1–S6 (see 3.4) → score → decide on C before moving on — first browser round done: all tool calls right; S2/S3/S6 to redo by the script; fixes after round 1: latency measurement (side-channel VAD), double opening, English line after hang-up, "other date" prompt rule + X9

### 3.2 Provider A — ElevenLabs Agents (~2h) — set up in parallel to C (team request)
- [x] Agent as code: `npm run eleven:sync` creates/updates the agent from the repo (prompt + knowledge rendered by the worker's own code, Hebrew `he`, LLM `gemini-3.8-flash`, TTS `eleven_v4_turbo` — the Agents model with Hebrew), ids in `.elevenlabs.json` (git-ignored)
- [x] 5 webhook tools from `config/tools.json` → `<tunnel>/tools/<name>` with `X-Tools-Secret`, `X-Provider: A`, `X-Call-Id: {{system__conversation_id}}`; `npm run lab` opens the ngrok tunnel and re-points the tools on every start
- [x] Dynamic variables from `GET /test/context` (`first_name`, `bot_name`, `interested_day_id`, `current_datetime`, `customer_context`)
- [x] Dashboard: browser call via `@elevenlabs/client` (WebRTC token from the server), transcript, latency measured in the browser (end of mic speech → agent speaking), duration + cost from the ElevenLabs API, hang-up after `end_call`
- [x] Verified: text conversation (`npm run eleven:text`) through the tunnel — Hebrew, tools logged with `X-Provider: A` + conversation id
- [ ] First browser voice call from the dashboard; then S1–S6
- [ ] Phone (optional for the decision): Twilio number or SIP → ElevenLabs; trial ≈ 75 min + verified numbers only

### 3.3 Provider B — LiveKit + Soniox + ElevenLabs (~1h on top of 3.1) — built, waiting for a Soniox key
- [x] Same worker, `VOICE_PROVIDER=soniox_eleven` (`mishlav_worker/pipeline_b.py`): Soniox `stt-rt-v5` (Hebrew hint + domain context, endpoint detection as turn detection) → `gemini-3.8-flash` → ElevenLabs `eleven_v4_turbo`; Silero VAD for barge-in; agent `mishlav-b`, `X-Provider: B`; `npm run lab` starts it next to C (port 8082)
- [ ] `SONIOX_API_KEY` in `.env` (https://console.soniox.com), then a first browser call
- [ ] One inbound test call on the same LiveKit number

### 3.4 Run the calls (~2h; 6 per provider, in order C → A → B)
- [ ] Before each call: `npm run session -- start --provider <A|B|C> --scenario <S1..S6> --actor <male|female>`
- [ ] Run S1–S6 per provider in order C → A → B; mix male/female actors; some from a mobile outside the office
- [ ] After each call: `npm run session -- end`; save a 10-second clip per provider (label X/Y/Z, blind)
- [ ] Optional: adversarial X1–X8 on the leading provider(s)

### 3.5 Score and decide (~2h)
- [ ] Fill `tests/results/manual-inputs.yaml`: language switches, `behavior_ok`, latencies (A: from dashboard), cost/min, blind voice scores (3 listeners)
- [ ] `npm run score -- --manual tests/results/manual-inputs.yaml`
- [ ] Failed only on latency → tune (turn detection, region, model) and re-run that provider
- [ ] Decision recorded in `results/summary.md`; **no passer → stop and update Mishlav**

## Phase 4 — Shared production build (~43h, Y, parallel from M1) → M4

- [ ] **Supabase** (3h) — schema, migrations, RLS, dev/test/prod projects. Started: project `mishlav-bots` (org "g", eu-central-1, ref otimdvfajyywwkkwccyz), `supabase/migrations`: `contacts` = exact copy of the Gold export (16 columns, nothing of ours), internal `bot_state` (bot status, attempts, `no_answer_streak`, `ever_answered`, next dial, `phone_index`, `gold_changed_at`), `calls`, `rep_tasks`, all keyed by `gold_record_id`; RLS on, service role only. `supabase/seed.sql` = 10 fake students (all phones = Guy's test number)
- [ ] **Importer** (7h) — Gold Excel ingest, column mapping in config (done: `gold_import` in settings.yaml; `scripts/gold-sample-to-sql.py` is a stop-gap), validation, phone normalisation, dedup, LLM note extraction (`do_not_call, needs_human, interested_day_id, preferred_call_time`), skip `[הערת הבוט]` notes (older ones: `[BOT]`), can be disabled when notes are empty
- [ ] **Dialer** (9h) — queue, atomic claim, ≤ 20 concurrent + backoff, block-list check, `call_id → contact_id`, retry rules 4.7, hours + holidays, max attempts, kill switch, dev/test dial team numbers only. Done: what each call leaves in `bot_state` (migration `20261117030000_no_answer_streak`): after a no-result call the next dial follows `dialing.no_answer_retry` (5 h same day → next business day → 2 business days, other half of the day; **proposal, to confirm with Mishlav**), stop at 4 in a row without a result or 8 calls in all → closed (never answered) or a rep task `unreachable` (answered once). The dialer picks `bot_status in (new, queued, callback)` with `next_call_at` null or passed. (the old 4-argument `bot_call_ended` was dropped after the deploy: 20261117050000_drop_old_call_ended.sql). Done (one call at a time, the line's limit): `apps/backend/src/dialer.ts` + migration `20261118000000_dialer` - on/off in Supabase (`dialer_control`, starts off, survives deploys; replaces `kill_switch`), `bot_next_due` (callback → queued → new), no valid phone → `bot_mark_no_phone` (wrong_number), `DIALER_ONLY_NUMBERS` for tests, ring timeout `dialing.ring_timeout_s`, 3 system failures in a row → off with the reason, `calls.origin` dialer/manual, routes `GET /api/admin/dialer`, `POST /api/admin/dialer/start|stop`. Done (the real leads, 5,298 from Gold, loaded 25.11): before a dial the phone is checked (migration `20261129000000_dialer_phones`) - mobile/VoIP 9 digits, landline 8 (`toE164`); a placeholder (050-0000000, 7 same digits, 1234567) or empty phone moves on to phone 2/3 (`pickPhone` → `bot_use_phone`, a note in Gold); a number already called on another contact (the same person twice in Gold) → `duplicate` (`bot_mark_duplicate`, a note in Gold). Left: concurrency (needs more than one line)
- [ ] **Tools API real** (6h) — evolve `apps/backend`: identity from `call_id` (done for Supabase contacts: `apps/backend/src/contacts.ts` + SQL `bot_call_started` / `bot_tool_event` / `bot_call_ended` write the result into Gold's own fields - a `[הערת הבוט]` line (Hebrew only) appended to "הערות" and the "סטטוס" text from `gold_status_text()` (temporary texts until Mishlav sends their list) - plus bot_state, rep_tasks; wrong number moves to phone 2 / phone 3), real link sending (done: `apps/backend/src/sms.ts`, Zadarma for tests / log only without keys, recipient from the call; left: Mishlav's provider + registered sender, real `purchase_url`s), task/hot-lead creation, `request_human` adds a note on the existing lead ("a rep should call back", with the reason; the phone is on file, never asked), `CallResult` validation, card deletion, active-call check (`capture_dictated_details` already off)
- [ ] **Export Feed** (4h) — changed-since endpoint, API key. Done: `GET /api/gold/changes?since=` with `X-Api-Key: GOLD_API_KEY` (only the Excel's 16 columns under its Hebrew headers + `until`; dashboard: "מה גולד יקבל"). Left: Gold's side of the daily pull, Mishlav's real status list
- [ ] **Notifier** (3h) — WhatsApp/email on hot lead
- [ ] **MockProvider** (2h) — implements `VoiceProvider` with scripted outcomes, delays, drops, voicemail
- [ ] **Tests** (7h) — unit (rules, hours, normalisation, dedup, idempotency, locks, block list, validation), integration (Importer → … → Export), load (20 concurrent, no double dial, no stuck record)
- [ ] **Deploy** (2h) — Render Frankfurt (web + background worker), structured logs per `callId`, `/healthz`, alerts, kill switch

- [x] **Management dashboard** — replaces the provider-testing lab: `apps/backend/dashboard/` (ES modules, no build), screens overview / contacts / calls / rep tasks / testing / results / logs / Gold, dialer stop/start in the top bar, light + dark, phone layout; routes `/api/admin/{env,summary,contacts,calls,rep-tasks,logs}`; לקוחות with 5,000+ contacts (migration `20261130000000_dashboard_queue`): three views - פעילות הבוט (the call in progress first, then the latest call or change), הבאים בתור (`bot_queue`: the dialer's order and courses), כל הלקוחות (searched, filtered and paged in the database, 50 a page) - re-read when the server pushes "contacts" (`GET /api/admin/stream`, Server-Sent Events, `changes.ts`); the overview's queue counts only the dialer's courses; every long list is paged by the server, 50 a page, with one pager (`ui.js pager`): contacts, calls (origin + "only with a recording" filtered in the database), rep tasks (the menu badge reads the total); בדיקות picks a contact by a server search, Gold's preview table pages in the browser; a tab in the background reads nothing (`every`, the top bar) and catches up once in front; transcripts stored in `calls.transcript` at the end of a contact's call (migration `20261118010000_dashboard`). Mishlav access: done (phone + password per person, roles admin / mishlav, screen "משתמשים", a test call to one's own phone; migration `20261125000000_dashboard_users`). Left: tool actions also in the database (today from `tool-calls.jsonl`, lost on deploy), delete `apps/backend/test/hangup-rule.test.ts` (skips itself; the browser call is gone)
  - [ ] Apply migration `20261125000000_dashboard_users` to Supabase; add the users in "משתמשים": admins Guy, Yair; Mishlav: Eden, Ofer, Yehuda, Amit, Anat (phone numbers from Guy)
  - [ ] Render: a paid instance that never sleeps (the dialer and the phone line run inside the server), then give Mishlav the production URL

## Phase 5 — Winning branch (G) → M5

### Branch A — ElevenLabs Agents (15h)
- [ ] `ElevenLabsAgentsProvider` + post-call webhook with signature verification (4h)
- [ ] Prompt, tools, extraction fields tuning; agent-as-code via ElevenLabs CLI push/pull (6h)
- [ ] Voicemail (AMD / prompt) + text tests per commit via ElevenLabs agent tests (2h)
- [ ] Voice Center SIP trunk → ElevenLabs, test from the college number (3h)

### Branch B — LiveKit + Soniox + ElevenLabs (21h)
- [ ] `LiveKitProvider` + production `voice-worker` (6h)
- [ ] Post-call LLM extraction → `CallResult` (2h)
- [ ] Prompt, tools, latency tuning across 3 stages (6h)
- [ ] Own voicemail detection (2h) · text tests (2h)
- [ ] Voice Center outbound trunk + deploy to LiveKit Cloud (3h)

### Branch C — LiveKit + Gemini Live (19h)
- [ ] `LiveKitProvider` + `voice-worker` with Gemini `RealtimeModel` (5h)
- [ ] Post-call extraction (2h) · prompt, tools, Hebrew lock (5h)
- [ ] Voicemail (2h) · text tests incl. language-switch test (2h)
- [ ] Voice Center outbound trunk + deploy (3h)

## Phase 6 — Pilot (G+Y) → M6
- [ ] 6 scenarios as real calls before every deploy
- [ ] Final run via Voice Center from the college number
- [ ] Adversarial scripts on the production stack
- [ ] Mishlav sign-off on 4.7 defaults

## Feedback round with Eden (30.11)
- [x] Opening: "בימי העיון לחשבי שכר בפיקוח לשכת רואי החשבון" (was "בחשבונאות")
- [x] Private or company after a day is chosen: company → `send_company_form` (the form on WhatsApp + a rep task, status "דרך החברה"); no phone number is ever given
- [x] A customer with no day in mind: the list of all study days on WhatsApp (`send_catalog`); a minute to look on the line (the line allows `wait_s` of silence), or a callback in 2 business days when undecided
- [x] Dashboard: "לידים חמים (נשלחו קישורים)", "הביעו עניין" (rep + company); a call summary in the call drawer (Gemini, after the call); add a lead by hand; export the contacts screen to Excel (with "לא להתקשר": the removal list)
- [x] Texter templates + links for the list (Canva) and the company form → `config/settings.yaml` whatsapp.catalog / company_form (until then: not offered / a rep brings the form). Links done (1.12): Supabase Storage bucket `public-files` (public) - `study-days-2027.jpg` (Canva, cropped from a screenshot: the original export would be sharper), `company-registration-form-2027.pdf`. Templates approved 2.12: `mishlav_form` (the list) and `mishlav_company` (the form), body {{1}} = name, URL button = the bucket's public folder + {{1}} (file name). Not yet tried on a real phone
- [x] The benefit for 2+ study days is 300 ₪ (Guy, 1.12): the company form and the bot had it; the Canva image said 500 ₪ - corrected in the uploaded image (its own "3" from "370", same font)
- [ ] Pilot: daily limit 80 in the dashboard
- [ ] Caller id 03 / 052 instead of 055 (Zadarma)
- [ ] Lecturer names said wrong ("אפי"): nikud in the "ימי עיון" tab, once we know how it is said; gender mistakes: examples from real calls
- [ ] Ofer: what "categories by field / a separate customer list" means · Tzachi: what of ours shows in Gold, and where
- [ ] Gold: leads added by hand have ids `MANUAL-…` - does Gold take them in its pull?
- [x] New leads from Gold's Excel in the dashboard (לקוחות → טעינת אקסל מגולד, v1.52): a summary first (new / already here /
      duplicates), then only the new ones load. Already here = same Gold record id; duplicate = one of its phones on another
      lead or earlier in the file. Left: leads already here that changed in Gold (a rep marked "registered" / "don't call")
      are not updated - needs Mishlav's status list
- [ ] Later: "did you already do a study day this year?"; Mishlav editing details themselves

## The bot's voice and gendered words (1.12)
Gemini Live's voice decides how "לך / שלך / אותך / אליך" sound (lecha or lach); the prompt only partly steers it
(Hebrew vowels since v1.39, Latin letters since v1.48). It depends on the voice.
- [x] Kore: "lach" to a man whatever the prompt said - out as the default
- [x] Callirrhoe: right for a man and a woman (Guy's test calls) - the default since v1.49
- [x] Pulcherrima: right for a man and a woman (Guy's test calls)
- [x] Leda, Laomedeia: excellent for a man and a woman (Yair, 1.12)
- [x] Zephyr: not good for a man (Yair, 1.12) - out
- [x] Aoede, Autonoe: stuck a lot, a man's forms said a bit oddly (Yair, 1.12) - out
- [x] Kore, Zephyr, Aoede, Autonoe removed from the dashboard's list (v1.56, `apps/phone/src/voices.js`)
- [x] Despina, Erinome, Vindemiatrix, Sulafat failed too (say "רוצה" / "לך" to a man as to a woman) - removed (v1.58). Left: Callirrhoe (default), Pulcherrima, Leda, Laomedeia, Achernar - check again over a few long calls, man and woman
- [x] The way gendered words are handled changed (v1.58, `config/prompt.md` לשון פנייה): neither Hebrew vowels nor the sound in Latin letters made the voice say "לך" / "רוצה" right. Now a sentence with "רוצה", לך / שלך / אותך / אליך or a 2nd-person past tense avoids them: "תרצה" / "תרצי" instead of "רוצה", the customer's name or nothing instead of "לך", another wording for the past. Only those sentences change. To check: R8 (a man) with the bot on text runs, then calls with a man and a woman
- [ ] If that works: try the removed voices again (Kore sounded the best in a Hebrew listening test) - add them back to `voices.js` for the test
- [~] The Gemini Live model (v1.59, `apps/phone/src/models.js`): 3.1 (the default), 3.8 (told to wait for the tools, as the line expects) and 3.8 Extended (thinking low; it refuses to wait for tools, so it may talk while a link is sent - experimental). Picked per test call (בדיקות, שיחה אליי) and for every call (סקירה → מודל הבוט, `dialer_control.model`). To do: compare on test calls - pronunciation (תרצה, לך), short answers, delay, the link and the goodbye. The AI cost on the dashboard uses 3.1's prices (`settings.yaml` pricing) whatever the model. 5.12, first 3.8 call: one answer in English ("I'm still here whenever you're ready") after the customer said "חכי רגע" - the line now cuts an answer that isn't Hebrew and asks for it again in Hebrew (`botNotHebrew`, any model, at most 3 per call). 5.12, 3.1: about 1 s of voice came through as "אני לא יודע. מה זה? אני אסתכל בגוגל עליו" and the bot asked when to call back - the line now compares the caller's words to their voice time (`heardTooMuch`: over 25 letters per second, 15+ letters; over 18 test calls Hebrew turns were at most ~21) and cuts the answer, asking to repeat; tools on such words are refused (at most 2 per call). 13.12 (v2.3): both removed - they acted on the caller's transcript, a separate and much weaker listener than the bot (a listening test on the Live model: "באופן פרטי" transcribed "No, I'm fine, thank you" while the bot heard it right). In 3 days they held 5 private links the bot got right («reparti», «Belfont, Bretagne») and cut 5 answers into "סליחה, לא שמעתי" (a quiet caller's voice is counted short). Wrong actions are guarded by what the bot itself said: the who-pays question, the day's month, the benefit. `botNotHebrew` (the bot's own words) stays. Instead (as developers do with this known Live API issue: logic on the model's own output, not the input transcript): every action carries `customer_said` - the caller's words as the bot understood them, logged as "הבוט הבין: «…»"; and end_call with not_interested / wrong_number / do_not_call is checked with the caller once first ("רק לוודא – …?", `confirm_first`), unless the bot already said its goodbye
- [ ] Short words over the bot (13.12, v2.5 - undone in v2.6: `call-agent.js` BARGE_MS): after the opening, 200 ms of the caller's voice (at their own level) cuts the bot and what they said goes to it; it was 600 ms, and a short question in pieces ("ואיזה מלון?", "זה גם בזום, נכון?") was dropped - the bot went on as if nothing was said. A bare "כן" / "אהה" (under 200 ms) doesn't cut. The opening keeps 600 ms (a "הלו" must not cut the introduction). Checked first on the Live model on the server (10 real moments, the call so far + the caller's audio): 4 of 5 questions answered right, 5 of 5 "כן כן" / "הבנתי" / "מושלם" went on; a small fast model asked "acknowledgement or not?" got 2 of 5 questions (it heard "ואיזה מלון?" as "כן"), so no such classifier. To watch: noisy callers stopping the bot more ("bot stopped" in the log) - then 300 ms. v2.6: back to 600 ms - on the first call coughs and "כן" stopped the bot 5 times in a minute (200-260 ms each); by length alone a cough can't be told from a short question. Next: the bot goes on while the short clip, with the call so far, is judged "acknowledgement or not" by a stronger model; it stops only on "not" - tested on the same 10 moments first.
  v2.7: judged by meaning (`overlap-judge.js`): the caller's voice over the bot (after the opening) streams to ElevenLabs Scribe v2 Realtime (Hebrew, only those seconds: ~1$ a month for 1000 calls); at their pause the words, with the bot's own sentence, go to a small Gemini text model: listening / agreeing -> the bot goes on without a pause; a question / objection / request -> it stops and what they said goes to Gemini. No words (a cough) -> goes on, no judge. 2.5 s of talk stops it anyway. Any failure (no key, an error, no answer in 2 s) -> by length, as before. On the 10 real moments Scribe (batch) wrote all 10 right and nothing for a cough. The line checks it when it starts: "✓ words over the bot judged by meaning" / "⚠ ... by length only" in the log. Needs `ELEVENLABS_API_KEY` on Render. To watch: "caller said «…» over the bot" lines - wrong decisions, and how long the judging takes.
  v2.8: the judge asks one model at a time (gemini-flash-lite-latest, then gemini-3.1-flash-lite only if it fails) - the Gemini key is on the free tier (~15 a minute), and asking both counted every moment twice; v2.7's start check got 429 + 503. On the 12 real moments with the real prompt, one every 4 s: 10 right (all 7 questions stopped), ~0.6 s each; the 2 misses: "הכל מצוין" in the opening (judged by length there anyway) and "מושלם, יאללה בואי נתקדם" -> stop.
  v2.9: judged while the caller still talks (`_overlapEarly`): on the first calls with v2.8 the bot stopped ~2 s after "איזה מלון?" began (their whole sentence, 400 ms of quiet, the final transcript, then ~0.5 s of judge) - once its sentence was already over. Now ElevenLabs' words-so-far go to the judge at once: "stop" stops the bot mid-question; "continue" waits for more (at most 2 such questions a stretch, one at a time); a final transcript the same as a "continue" isn't asked again. To watch: "judged while they spoke ... Xms after they began" in the log.
  v3.0: still felt as delay (13.12, 14:50: stopped ~0.75 s after the caller's pause; no stop came while they spoke). Their pause over the bot is now 200 ms (was 400); a final transcript later than 250 ms isn't waited for - the words so far are judged. The note shows each part: words after the pause (final / so far), first words after they began, what the judge said while they spoke (or its error, e.g. 429), and the judge time.
  v3.1: the call at 15:01 showed where the ~1 s goes after the caller's pause: 200 ms of it, ~0.27 s for ElevenLabs' words, ~0.5 s for the judge; ElevenLabs sent no words while they spoke (short sentences), so no mid-question stop. Guy chose: talk over the bot longer than 1 s (was 2.5 s) stops it at once, without the judge; only shorter words are judged. Cost: a long "כן כן כן, אני אומר כן" stops it.
  v3.2: on the call at 15:15 a "כן" answering the bot's question stopped it, and short words came back garbled from the phone line («היי, פה אימ», «ניה כהן», «זמין ופוקח») and stopped it too. The judge now names what it heard (ack / unclear / echo / question / objection / request) and the code decides: ack and echo go on; unclear goes on too, and the caller's own voice is kept and sent to Gemini when the bot finishes (or stops) - Gemini hears it better than the transcript, answers it, or asks if it didn't understand (Guy: "if she doesn't understand, she should ask"); question / objection / request stop it. On that call's 14 moments: all 7 acks / garbled went on (one garbled name once judged "request" - not fully steady at temperature 0), 6 of 7 questions stopped, «מה רעבה?» (= "מה ההטבה?") is unclear -> Gemini gets it at the end; on the earlier 12: 12 right (was 10).
- [ ] The other 5 voices, each with a man (גיא) AND a woman (דנה), in a sentence with "לך" / "שלך": Despina,
      Erinome, Achernar, Vindemiatrix, Sulafat. Faster: generate one clip per
      voice and gender with the Gemini key and listen (needs `GOOGLE_API_KEY` in the session). Then drop the failed
      voices from the dashboard's list (`apps/phone/src/voices.js`), and Kore with them

## Rep callbacks, the admins' settings screen, alerts (13.12, v3.3)
- [x] "Register me, and a rep should call me tomorrow at 2" (16:06 call): the bot handed off (course_interest) and hung up - no link. `course_interest` no longer closes the call: the rep task is noted (with the time if the customer gave one, never asked), and the registration goes on (link / company form). wants_human, pay_via_rep, discount_request, company_purchase still close it (`handlers.ts` request_human, `prompt.md`).
- [x] A rep calls back from the next business day only (Mishlav's CRM updates at the end of each business day, for about two months) - an admin switch; a request for today gets the same hour on the next business day, offered to the customer (`hours.ts` repCallbackTime).
- [x] No two customers on the same minutes: each callback takes 5 minutes (setting), 1 rep at a time (setting), against the open rep tasks' times; up to 30 minutes later is just booked (the closing sentence says the real time), more is offered first. asap gets the first free time too (the sentence stays "בהקדם").
- [x] הגדרות (admins only, `views/settings.js`, `/api/admin/settings`, migration `20261213000000_admin_settings.sql`): the rep rules, words over the bot (by meaning / by length as in 2.6, and the talk length that stops the bot anyway), the alerts' WhatsApp number; the daily limit, voice and model moved here from סקירה.
- [x] Words over the bot fall back by themselves: the judge failing twice in a call -> the rest of it by length; ElevenLabs or the judge failing -> the next calls by length for 30 minutes, then tried again (`overlap-judge.js` createOverlap). Nobody touches anything.
- [x] יתרות card in הגדרות: ElevenLabs' credits left and Zadarma's balance as last checked (Google has no balance API).
- [x] Alerts (`alerts.ts`): ElevenLabs credits under 10% (hourly), a WhatsApp link not sent, words over the bot fell back. A red bar for admins; a WhatsApp to the admins' number once the template is approved (settings `whatsapp.alert_template`, empty until then).
- [ ] Guy: the Texter template `mishlav_alert` (utility, he): "שלום, יש התראה ממערכת הבוט של משלב: {{1}} כדאי להיכנס לדשבורד ולבדוק." (no button: the server's address will still change) -> its name in settings.yaml `alert_template`.
- [x] v3.4: the contacts export is Mishlav's file for Gold (Guy, 14.12): only contacts the bot talked with, columns StudentName, MobilePhone (05..., as text), course (the name), source "בוט", note (the bot's lines, else the last call's summary); an .xlsx, right to left (a CSV lost the phone's leading 0).
- [x] v3.4: ElevenLabs' balance check refused for a key without the account permission is no alert any more ("the key doesn't work" was wrong: it transcribed fine); the יתרות card says so.
- [x] v3.5: every bot line in Gold's notes starts with the status's numbered category, for Mishlav's Excel filter (Guy, 14.12): 1 הסרות (do_not_call, not_interested), 2 קישור רכישה, 3 חברה, 4 הביעו עניין (callback), 5 נציג יחזור (hot_lead, human_followup), 6 כבר נרשם; other statuses none (`bot_note_category`, migration 20261214000000). The export's note: newest line first.
- [x] v3.5: no Zadarma balance check/alert (Guy, 14.12). ElevenLabs' balance card always says why there is no balance (no key on this server, an HTTP error, no answer); each check in the server's log ("balances: ElevenLabs – ...").
- [x] v3.6: בדיקות חיוג אוטומטי has a "ייצוא לאקסל" button: the test contacts the bot talked with, the same .xlsx for Gold as the contacts screen (`GET /api/admin/test-dialer/export`, admins only) - to see the file before the launch.
- [x] v3.7: the bot's own callbacks (schedule_callback) never promise two customers the same minutes (Guy, 14.12): one line, one call at a time - a booked time moves to the next free slot (settings callback.slot_minutes, 5): 10 customers asking for 12:00 get 12:00, 12:05 ... 12:30 (each told the real time); more than half an hour later is offered first (`firstFreeSlot`, `botCallbacks` from bot_state). Supabase unreadable or no answer in 2 s (the customer is waiting): the time as asked.
- [x] v3.8: no "voicemail" hang-up mid-conversation (Guy, 14.12 23:22: Gemini heard silence while its own long sentence still played and hung up as voicemail, cutting it). Once the caller answered the bot twice, end_call voicemail is refused (`not_voicemail`) and the bot waits; silence is the line's to judge (6 s from the end of playback, "are you there?", goodbye).
- [x] v3.9: words spelled alike for a man and a woman (Guy, 14.12: "ראיתי שכבר נרשמת" to a man): besides the endings in ך, a past verb to the customer ending in ת (ביקשת, נרשמת, שאלת) is ruled out in every gender's address rules - shown pointed in that gender only; the prompt's own "ראיתי שנרשמת ל…" (already registered) became "ראיתי שכבר יש הרשמה ל…".
- [x] v3.10: the caller decides on this day before hearing of another (Guy, 15.12 00:09): "זום" / "מלון" without a date is no chosen day - the date is offered with "זה מתאים?" first (prompt step 5). A caller who heard the offer of another day (`MORE_DAY_OFFERED`) and was cut before the 500 isn't asked it again when a link is held for the benefit: only the benefit in one sentence, then the link.
- [x] v3.11: after the benefit alone (the offer of another day already heard), the bot ends its turn and waits: the 500 may make the caller add a day (Guy, 15.12).
- [x] v3.12: past verbs to the customer kept out where the bot words them (Guy, 15.12: "ביקשת" / "התעניינת" still said): the notes (written about the customer: "ביקש", "התעניינה") are told as what exists - "ראיתי שיש עניין / בקשה / שאלה…" (prompt step 0, send_catalog's from_notes answer), and the gender reminder on every tool answer says it too.
- [x] v3.13: no same-day retry after a no-answer (Guy, 15.12): the next business day, again the next, then two business days - each in the other half of the day. A customer who called the office back may have signed up there; Gold's Excel brings only new leads, so we would not know.
- [x] v3.14: a gender known from the name isn't changed on one word (Anat, 15.12 09:36: a garbled "אני לא מצטרף" gave her the male rules mid-call). `set_customer_gender` against the name is refused once (`gender_not_sure`); the caller speaking of themselves that way again, in a later turn, changes it. Unknown gender: at once, as before.
- [x] v3.15: a calmer pace (Guy, 15.12): the prompt's style asks for unhurried speech with a short pause between sentences, above all before dates, times and prices. To be checked by ear; if not enough, slowing the audio in the line is the other way.
- [x] v3.16: after "פרטי" the customer chooses (Eden, 15.12): "אפשר לשלוח קישור לרכישה בוואטסאפ, או שנציג יחזור להשלמת ההרשמה והתשלום. מה נוח יותר?" - a link goes as before; a rep: "מתי נוח?" and request_human pay_via_rep. A customer who already asked for the link isn't asked. request_human takes more_day_ids: the rep's note names every chosen day.
- [x] v3.17 (15.12 calls 12:19-12:24): (1) a link in the same breath as the bot's question is held even when the question was cut ("מה?" over it, or the line's "sending" sentence) - Gemini's own turn text is checked, not only what played. (2) A private link only after the caller heard "קישור או נציג?" (held once, the bot asks it; one who asked for the link gets it on the second call). (3) The bot read a tool's instruction aloud ("הלקוח המשיך לדבר… לא בוצע כלום"): instructions now start with "הוראה פנימית:"; the answer right after a tool's waits for its first word (at most 0.5 s) and is dropped if it is the label; reading an instruction without the label is cut after ~5 words.
- [x] v3.18 (15.12): (1) A callback time the customer gave is said back before it is booked ("רק לוודא – נציג יחזור מחר באחת עשרה בבוקר, נכון?"): request_human with a time (every reason, course_interest too) and schedule_callback answer confirm_time once per time; the same time again books it, a corrected time is said back too. A time the server proposed (alternative) needs no second check; asap needs none. (2) The 500 benefit is out of the flow (Mishlav's manager): not in the "יום נוסף" sentence, not in persuasion, no link waits for it (the line's benefit gate is gone); said only when the customer asks.
- [x] v3.19 (15.12 17:06-17:10): (1) "תרצה להירשם ליום עיון נוסף? ההרשמה תתבצע באופן פרטי או דרך החברה?" - two questions at once once the benefit left the sentence. (2) "רק לוודא – …, נכון? יום נעים, להתראות." - the line hung up on the goodbye before the caller confirmed: no rep was booked. Fix in the line: after a question that waits (another study day; a callback time said back) its voice stops at the "?" - the rest is taken off the queue by its share of the text and not written; after confirm_time the line doesn't hang up on a goodbye until the caller speaks. confirm_time carries the sentence in say_he (word for word, nothing after it); the prompt says the extra-day question ends the turn.
- [x] v3.20 (15.12 20:05-20:14, delays): (1) after a tool's answer Gemini sometimes ended its turn without a word and waited for the caller (20:08 "רק לוודא…" 5 s late, after "הלו"; 20:11 9 s, the caller hung up). The line now sends one "answer the caller" cue when Gemini ends its turn silent after a tool's answer the bot must speak after (not a "wait for the caller" answer, not end_call, not while the caller talks) - its turn is over, so no answer is on its way to meet. (2) send_catalog no longer waits for Texter (4.9 s at 20:06): "sent" at once, a failure later undoes it and tells the bot on the line (CATALOG_FAILED_CUE) + an alert. (3) a sentence while the customer looks at the list: reply cue after 1 s, not 2.5. (4) prompt: the benefit is never raised from the notes, and its amount is only 500 (a test contact's notes said 300). (5) log notes: a slow answer (2.5 s+) with where the time went, the caller's voice opening a turn before the bot answered a tool, Gemini stopped before answering it, the tool call's held turn end, and no word 4 s after a tool's answer.
- [x] v3.21 (16.12 08:04): "אנחנו עדיין בשיחה, הכל בסדר?" 3 s after "תן לי רגע… בודק" - Gemini answered a wordless noise from the caller (driving, Bluetooth) as if they had spoken; 08:03 a noise that cut the bot got "שאלה טובה, נציג יחזור עם תשובה". Prompt: a sound without words is no answer and no question - go on where it stopped; a customer who asked for a moment is waited for in silence, the line checks the line itself. The line's own check: "are you there?" after 12 s of quiet (was 6), the goodbye 10 s after it (was 6). A cough over the bot still stops it after 1 s (Guy: leave it).
- [x] v3.22 (16.12 08:01, 08:20): "רגע, שנייה… תשלחי לי את התוכנית" - Gemini took the "רגע" for "wait" and said nothing for ~8 s until "הלו?", then sent the list. Prompt: "רגע/שנייה" at the start of a sentence with a request -> do the request now; wait in silence only when nothing else was asked. Line: when Gemini ends its turn without a word and without a tool after the caller's sentence (700 ms+ from first to last voice), it gets one "answer what the caller said" cue (lookReply) - its turn is over, so nothing is on its way to meet; not while the caller talks, nor around the goodbye; each such turn is logged.
- [x] v3.23 (16.12 08:27-08:32): (1) "מחר, לא יודע מתי, שפשוט יתקשר" came as asap + a made-up hour, was refused twice (invalid_params) and no rep was noted - asap now wins (no specific hour = a rep calls back soon, no read-back), an hour wins over "in N minutes"; the tool descriptions say asap only after an answer without an hour. (2) a 0.6 s "הלו" cut the opening and the caller never heard who calls - the opening is cut only by 1.5 s of speech (later answers: 0.6 s as before). (3) logs for long silences: no word and no tool from Gemini 3 s after the caller's sentence, and a caller turn still open after 8 s.
- [x] v3.24 (16.12): (1) no word, no tool and no turn end from Gemini 3 s after the caller's sentence (08:31: 25 s until "הלו, הלו"; 08:01, 08:20) - the line tells it to answer, once. (2) a sound around the bot's last words reached Gemini as a turn and it made words of it (07:59 "Ja." -> "לא שמעתי"; 08:30 "עדיין איתי?" while the caller thought; an answer to a sentence nobody said) - sent only once the transcription (Scribe, ~0.2 s) finds words in it; no transcript in 0.7 s - sent. (3) the judge timed out 9 times in 2 days (a slow first model left no time for the second) - the second model is asked too after 1 s, the first answer counts. (4) prompt: no specific hour -> asap at once, no "בוקר או צהריים?".
- [x] v3.25 (16.12 09:29, 09:33): "11 וחצי" heard as 1:30, then 11:00, then said back as 11:35 (the slot moved) - saying the time back went round and round. No more saying back: on request_human / schedule_callback with an hour, the line transcribes what the caller said since the bot's last answer with ElevenLabs (Scribe, only then: ~1-3 credits a call) and sends it with the call (exact_words). The same words as the bot's customer_said - booked; others - not booked, the bot gets them once ("הלקוח אמר בדיוק: «…»") and calls again silently with that time. No transcription - booked as the bot heard it.
- [x] v3.26 (16.12 09:59): "אחת עשרה וחצי" - Gemini heard "תשע וחצי", ElevenLabs "12:30", the after-call transcript "שעה וחצי": the noise filter took the soft start of a quiet voice, and ElevenLabs got the same filtered audio. The exact words are now transcribed from the raw voice (Gemini still gets the filtered one).
- [x] v3.27 (16.12 10:11): the bot asked "מחר ב-11:30, מתאים?" in its own words - written "11:30", its voice said "אחת ורבע בבוקר". An hour for today while the rep calls from the next business day: booked at that hour the next day, the fixed closing says it. Any other proposed time (taken, outside hours): a fixed sentence with the time in words (say_he: "נציג יכול לחזור … זה מתאים?"), said as is.
- [x] v3.28 (Guy, 16.12): a callback time that is taken, even by five minutes, is no longer booked silently: the bot says "השעה הזאת תפוסה, אז אפשר להזיז: נציג יחזור / נדבר … זה מתאים?" (say_he, the time in words) and books it once the caller agrees.
- [x] v3.29 (16.12 15:18, עדן): a name of either gender got the male rules from one misheard turn ("מה קרה?"), and the bot said "פרטי או דרך החברה?" again in the male form. A gender unknown from the name now stays neutral to the end (no set_customer_gender on such calls). A rep callback asked for today ("עוד כמה דקות") is booked for the next business day and the closing says why: "נציג חוזר רק מיום העסקים הבא, אז העברתי את הבקשה…".
- [x] v3.30 (Guy, 16.12): a rep callback asked for today ("עוד 10 דקות", "היום בשלוש") is no longer booked at that hour tomorrow - the hour may not suit. Not booked: the bot says "נציג חוזר רק מיום העסקים הבא. מתי נוח שיחזור – מחר, או ביום אחר?" (ask_another_day) and books what the caller answers. Today again after that: that hour on the next business day, the closing says why.
- [x] v3.31 (16.12 15:53): Gemini sat 18 s on "מתי נוח – מחר, או ביום אחר?" - the line now plays that fixed sentence itself (fixed-lines.js, like "אני שולחת עכשיו את הקישור"). Any tool answer with no word from Gemini for 3 s (even in an open turn): one "answer the caller" cue. The closing no longer repeats "נציג חוזר רק מיום העסקים הבא": "מעולה, נציג יחזור … כמו שסיכמנו". The caller's exact words with the same hour in digits: booked at once (no second call, ~1 s saved). Each turn's context size is logged ("context: N tokens") - calls of 1.5 minutes reached 57,000 tokens, to find what grows it.
- [x] v3.32 (16.12 16:19): "ביום ראשון" alone was booked for 09:00, an hour Gemini made up. request_human takes day_only (a date, no hour): not booked, the bot asks "באיזו שעה נוח שנציג יחזור ביום ראשון, 20 בדצמבר?" (ask_hour). And Gemini said "מתי נוח – מחר, או ביום אחר?" again right after the line played it: its words after the line's own question are not played until the caller answers (or 8 s after it).
- [x] v3.33 (16.12 16:35): the context did not grow - a tool turn's usage is the sum of its generations (the call, then the answer): 18,361 -> 37,642, text and audio both doubled. Calls of 1.5 minutes looked like 57,000 tokens and got an unneeded "summary so far" near their goodbye. The context is now the turn's usage divided by its generations (N times the last one); a real call is ~20,000 tokens at 3 minutes.
- [x] v3.34 (Guy, 16.12): Gemini 4 Live (`gemini-4-live`) can be picked in the dashboard, for a test call or for every call. It runs on its own files, apart from the rest (`gemini-live-4.js`, `call-agent-4.js`, copied from v3.33): the other models' files are unchanged, and a test holds 3.1's setup message byte for byte. Its setup: every tool BLOCKING (4 Live talks on while a tool runs by default), no thinking level (MINIMAL), the voice's `languageCode: "he"` (opened again without it if Google refuses: "Gemini 4 Live: the voice's language … was refused" in the log), the caller's transcript without a language. Not run against Google yet: the first test call checks it. Later fixes to `call-agent.js` don't reach the copy by themselves.
- [x] v3.35 (16.12 17:40, the first 4 Live calls): the call itself ran well, but the caller's transcript made up sentences in the bot's own words («מעולה, אני שולחת לך עכשיו קישור להרשמה בוואטסאפ» for 1.2 s of voice) - 4 Live got no transcript language. Now `languageCodes: ["he-IL"]` as 3.1; if Google refuses the setup, it opens again without both Hebrew settings ("Gemini 4 Live: the Hebrew settings were refused" in the log).
- [x] v3.36 (16.12 18:00): the bot knows the reps' days and hours - customer_context ends with them from settings (it said "אפשר ביום שישי" not knowing them). Today ("עוד 5 דקות", also after 17:00) asks for another day before any hours check (it became tomorrow at 9:00). A day or hour the reps don't work (Friday, 20:00, day_only Friday) gets ask_within_hours: "הנציגים עובדים בימים ראשון עד חמישי, מתשע בבוקר עד חמש אחר הצהריים. מתי נוח שיחזרו?" - once, then the old alternative.
- [x] v3.37 (16.12 18:40): while Gemini works on the caller's answer (thinks, a tool runs, the tool's answer is back), a short sound of the caller (under 1 s: "אוי", a breath) opens a turn only if ElevenLabs finds words in it - such sounds cancelled the tool call and Gemini began again, 4-7 s more, twice in one call (17:43). A second of talk opens the turn at once. 3.1 only (call-agent.js); 4 Live's copy unchanged.
- [ ] Phase 2 of the settings screen: business hours / holidays, retries, follow-up days, requested courses.

## Open with Mishlav (non-blocking)
- [ ] Sample Gold Excel (columns, activity id, notes content)
- [ ] How Gold pulls results
- [ ] Link channel: SMS or WhatsApp
- [ ] Approve 4.7 defaults; confirm list is permitted for marketing outreach
- [ ] Call recording yes/no (if yes → opening announcement)
- [x] Real study-day materials for the knowledge base (the yellow page 2027)
