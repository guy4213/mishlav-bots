import type { TranscriptImprover } from "./better-transcript";
import type { CallSummarizer } from "./call-summary";
import type { CallJudge } from "./call-verdict";
import type { NotesSummarizer } from "./notes";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LOG_FILES } from "@mishlav/shared";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { mayCall, type Principal, VIEW_AS_HEADER, viewAs } from "./access";
import { presentedSecret, secretMatches } from "./auth";
import type { AppConfig } from "./config";
import { CALL_ONLY_UPDATES, Changes } from "./changes";
import { type AdminStore, ContactEvents, type ContactStore, type DialerStore, type ReportStore, type SentenceStore } from "./contacts";
import type { ScenarioRunner } from "./sentence-test";
import type { SentenceWriter } from "./sentence-writer";
import { refreshSentences, registerSentenceRoutes } from "./routes/sentences";
import { applyHours, fileHours, type HoursOverride } from "./business-hours";
import { REPORT_TEMPLATE, runDailyReport, sendReportTest } from "./daily-report";
import { type DayReviewer, runDayReview, type ShadowReviewStore } from "./day-review";
import { Dialer, parseOnlyNumbers } from "./dialer";
import { cachedDoNotCallCheck, type DoNotCallCheck } from "./notes-dnc";
import type { GenderClassifier } from "./gender";
import { JsonlFile } from "./jsonl";
import { type KnowledgeBase, loadGeneral, loadKnowledge } from "./knowledge";
import { contactsXlsx, registerAdminRoutes } from "./routes/admin";
import { registerAuthRoutes } from "./routes/auth";
import { isDashboardFile, registerDashboardRoutes } from "./routes/dashboard";
import { GOLD_CHANGES_PATH, registerGoldRoutes } from "./routes/gold";
import { type PhoneHolder, registerPhoneRoutes } from "./routes/phone";
import { registerStudyDayRoutes } from "./routes/study-days";
import { registerTestRoutes } from "./routes/test";
import { registerToolRoutes } from "./routes/tools";
import { registerVoicenterRoutes, VOICENTER_LAYER_PATH } from "./routes/voicenter";
import { type LogStore, pinoText, ServerLog, tapConsole } from "./serverlog";
import { Alerts, startChecks } from "./alerts";
import { SessionStore } from "./sessions";
import { TestDialer, type TestDialerStore } from "./test-dialer";
import { type WhatsAppSender, whatsappSenderFromEnv } from "./whatsapp";
import { LiveKnowledge, type StudyDayStore } from "./study-days";
import { publicUser, type UserStore, Users } from "./users";

export interface BuildOptions {
  now?: () => Date;
  logger?: FastifyServerOptions["logger"];
  /** Env used by the dashboard (LiveKit / Gemini keys) and the Gold API (GOLD_API_KEY). Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Where the dashboard keeps manual inputs. Default: tests/results/manual-inputs.yaml. */
  manualInputsPath?: string;
  /** The Zadarma line, filled in by main.ts once the server listens (null = no line). */
  phone?: PhoneHolder;
  /** Supabase contacts (main.ts: from SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY). None: scenario tests only. */
  contacts?: ContactStore;
  /** What the management dashboard reads: calls, rep tasks, the summary (main.ts: the same Supabase store). */
  admin?: AdminStore;
  /** Customer gender from the first name before a call (main.ts: Gemini). None: "unknown" (neutral wording). */
  classifyGender?: GenderClassifier;
  /** Sums up the bot's own Gold notes when they pile up (notes.ts; main.ts: Gemini). None: no summaries. */
  summarizeNotes?: NotesSummarizer;
  /** Each answered call's short summary for the dashboard (call-summary.ts; main.ts: Gemini). None: no summary. */
  summarizeCall?: CallSummarizer;
  /** After a talked call without a result: interest -> a rep task, none -> closed (call-verdict.ts; main.ts: Gemini). */
  judgeCall?: CallJudge;
  /** Each answered call's transcript made again from its recording (better-transcript.ts; main.ts: Gemini). */
  improveTranscript?: TranscriptImprover;
  /** Before dialing: do the reps' notes say the customer asked not to be called? (notes-dnc.ts; main.ts: Gemini). */
  checkDoNotCall?: DoNotCallCheck;
  /**
   * The automatic dialer (dialer.ts), with `contacts`: its switch and queue in Supabase (main.ts: the same store).
   * run: start its loop when the server is ready (main.ts only; tests drive it through the routes).
   */
  dialer?: { store: DialerStore; run?: boolean };
  /** the automatic-dialing test on the TEST- contacts (test-dialer.ts); off until an admin starts it */
  testDialer?: { store: TestDialerStore; run?: boolean };
  /** the purchase link - only by WhatsApp (tests pass a fake). Default: Texter from the environment, else log only */
  whatsapp?: WhatsAppSender;
  /** Where the dashboard's log is kept, so a deploy doesn't wipe it (main.ts: Supabase server_logs). */
  logStore?: LogStore;
  /**
   * The study days in Supabase (main.ts: the same store): the bot reads them at start and every minute, the dashboard
   * edits them. None: the fixed days of config.offlineDaysDir (tests, text runs).
   */
  studyDays?: StudyDayStore;
  /** Who may log in to the dashboard (main.ts: the same Supabase store). None: TOOLS_SECRET only. */
  users?: UserStore;
  /** main.ts only: the process's console output goes into the dashboard's log too */
  tapConsole?: boolean;
  /** the hourly checks of the providers' credits (alerts.ts): the real server only */
  alertChecks?: boolean;
  /** Gemini's end-of-day review in shadow (day-review.ts): the real server only (main.ts) - it records, never changes */
  dayReview?: { store: ShadowReviewStore; review: DayReviewer };
  /** the morning report (daily-report.ts): the real server only (main.ts) - a test or the lab never sends it */
  reports?: ReportStore;
  /** the bot's fixed sentences edited in the dashboard (sentences.ts): their versions, the AI that words them, the
   * scenario run that checks them. None: the original sentences (tests, the lab, a text run) */
  sentences?: { store: SentenceStore; writer?: SentenceWriter; runner?: ScenarioRunner };
}

/** Paths without a login: health check, the dashboard's static files (no data), logging in / out, and the Gold API
 * (its own key, routes/gold.ts), Voicenter's External Layer (its own key, routes/voicenter.ts). */
function isPublic(url: string): boolean {
  const path = url.split("?")[0]!;
  return path === "/healthz" || path === GOLD_CHANGES_PATH || path === VOICENTER_LAYER_PATH || path === "/auth/login" || path === "/auth/logout" || isDashboardFile(path);
}

export async function buildServer(config: AppConfig, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const now = opts.now ?? (() => new Date());
  const toolLog = new JsonlFile(join(config.logDir, LOG_FILES.toolCalls));
  const metricsLog = new JsonlFile(join(config.logDir, LOG_FILES.metrics));
  const sessions = new SessionStore(new JsonlFile(join(config.logDir, LOG_FILES.sessions)), now);

  // the server's own warnings and errors (Fastify / pino, every request's logger included) go into the dashboard's
  // log as well; serverLog is created below, after the app
  const tap: { log: ServerLog | null } = { log: null };
  const baseLogger = opts.logger ?? { level: "info" };
  const logger =
    baseLogger && typeof baseLogger === "object"
      ? {
          ...baseLogger,
          hooks: {
            logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void, level: number) {
              const first = args[0] as { inLog?: boolean } | undefined;
              if (level >= 40 && tap.log && !(first && typeof first === "object" && first.inLog)) {
                tap.log.push(level >= 50 ? "error" : "server", pinoText(args));
              }
              return method.apply(this, args);
            },
          },
        }
      : baseLogger;
  const app = Fastify({
    logger,
    bodyLimit: 64 * 1024,
    trustProxy: true, // behind ngrok
  });

  // Providers sometimes POST an empty body with content-type JSON (e.g. end_call with no params).
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.trim() === "") return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      const err = new Error("Malformed JSON body") as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  let knowledge: KnowledgeBase = { days: new Map(), general: "" }; // set below, before the server listens
  let liveDays: LiveKnowledge | undefined;
  app.get("/healthz", async () => ({
    ok: true,
    service: "mishlav-tools-server",
    mode: "test",
    days: knowledge.days.size,
    days_source: liveDays ? "supabase" : "files",
    session: sessions.current()?.session_id ?? null,
    // a call on the phone line right now: the server's auto-deploy (scripts/server/deploy.sh) waits while true
    busy: !!phone.line?.status().busy,
  }));

  // Everything but the public paths needs TOOLS_SECRET (the bot, the worker, scripts, `npm run lab`: all of it) or a
  // logged-in dashboard user, who may call what their role allows (access.ts).
  const users = opts.users ? new Users(opts.users, config.toolsSecret) : undefined;
  app.decorateRequest("principal", null);
  app.addHook("onRequest", async (req, reply) => {
    if (isPublic(req.url)) return;
    const path = req.url.split("?")[0]!;
    let principal: Principal;
    if (secretMatches(presentedSecret(req), config.toolsSecret)) {
      // The key is ours (admin). A browser that also logged in with phone + password says who it is: "call me" dials
      // that person's phone (Guy's browser kept the key from `npm run lab`, and "call me" said "only for a user").
      let user = null;
      try {
        user = users ? await users.fromRequest(req) : null;
      } catch {
        // users unreachable: the key alone still works
      }
      principal = { role: "admin", via: "secret", user: user ? publicUser(user) : null };
    } else {
      let user = null;
      try {
        user = users ? await users.fromRequest(req) : null;
      } catch {
        return reply.code(503).send({ ok: false, error: "users_unavailable", message_he: "לא ניתן לבדוק את הכניסה כרגע (Supabase). נסה שוב בעוד דקה." });
      }
      if (!user) {
        toolLog.append({ type: "auth_failure", ts: now().toISOString(), path, ip: req.ip });
        return reply.code(401).send({ ok: false, error: "unauthorized" });
      }
      principal = { role: user.role, via: "session", user: publicUser(user) };
    }
    principal = viewAs(principal, req.headers[VIEW_AS_HEADER]); // an admin seeing exactly what Mishlav sees
    if (!mayCall(principal.role, req.method, path)) {
      return reply.code(403).send({ ok: false, error: "forbidden", message_he: "אין לך הרשאה לפעולה הזו" });
    }
    req.principal = principal;
  });

  const phone = opts.phone ?? { line: null, reason: "not started" };
  const env = opts.env ?? process.env;
  // the dashboard's live log of this server: the phone line + the events below (GET /api/admin/logs)
  const serverLog = new ServerLog(phone, now, undefined, opts.logStore);
  tap.log = serverLog;
  if (opts.tapConsole) {
    const untap = tapConsole(serverLog);
    app.addHook("onClose", async () => untap());
  }
  serverLog.start();

  // the study days: Supabase (refreshed every minute and after each dashboard change), else the fixed files.
  // A server that can't read them at start doesn't start (Render then keeps the previous deploy running).
  if (opts.studyDays) {
    const live = new LiveKnowledge(opts.studyDays, loadGeneral(config.knowledgeDir), (kind, text) => serverLog.push(kind, text));
    try {
      await live.refresh();
    } catch (err) {
      throw new Error(
        `could not read the study days from Supabase (is migration 20261124000000_study_days applied?): ${(err as Error).message}`,
      );
    }
    live.start();
    app.addHook("onClose", async () => live.stop());
    liveDays = live;
    knowledge = live;
  } else {
    knowledge = loadKnowledge(config.knowledgeDir, config.offlineDaysDir);
  }
  // recordings older than settings.recordings.retention_days are deleted: at start, then every 12 h (0: kept for good)
  const admin = opts.admin;
  if (admin?.pruneRecordings && config.settings.recordings.retention_days > 0) {
    const prune = () => {
      const before = new Date(now().getTime() - config.settings.recordings.retention_days * 86400000);
      admin.pruneRecordings!(before)
        .then((n) => n && serverLog.push("server", `deleted ${n} recordings older than ${config.settings.recordings.retention_days} days`))
        .catch((err) => serverLog.push("error", `could not delete old recordings: ${(err as Error).message}`));
    };
    const timer = setInterval(prune, 12 * 3600 * 1000);
    timer.unref();
    app.addHook("onReady", async () => prune());
    app.addHook("onClose", async () => clearInterval(timer));
  }
  app.addHook("onClose", async () => serverLog.stop()); // what is left goes to the store
  const transcriptsDir = join(config.logDir, "transcripts");

  // the dashboard's push channel: every contact update on this server (GET /api/admin/stream)
  const changes = new Changes();
  // a failed Supabase update is logged next to the tool calls (the dashboard's call view and logs show it)
  const contacts = opts.contacts
    ? new ContactEvents(
        opts.contacts,
        (callId, what, err) => {
          toolLog.append({ type: "supabase_error", ts: now().toISOString(), call_id: callId, what, error: err.message });
          serverLog.push("error", `Supabase (${what}): ${err.message}`, callId);
          app.log.error({ err, call_id: callId, what, inLog: true }, "supabase update failed"); // already in the log above
        },
        // what a call keeps after its end (transcript, AI cost, recording) changes no contact: no re-read for it
        (what) => {
          if (!CALL_ONLY_UPDATES.has(what)) changes.notify();
        },
      )
    : undefined;
  if (contacts) {
    contacts.summarizeNotes = opts.summarizeNotes;
    contacts.summarizeCall = opts.summarizeCall;
    contacts.judgeCall = opts.judgeCall;
    contacts.improveTranscript = opts.improveTranscript;
    if (opts.checkDoNotCall) contacts.askedNotToCall = cachedDoNotCallCheck(opts.checkDoNotCall);
  }
  const dialer =
    contacts && opts.dialer
      ? new Dialer({
          store: opts.dialer.store,
          events: contacts,
          phone,
          settings: config.settings,
          now,
          onlyNumbers: parseOnlyNumbers(env.DIALER_ONLY_NUMBERS, (t) => app.log.warn(t)),
          log: (text, kind) => {
            serverLog.push(kind ?? "dialer", `[dialer] ${text}`);
            app.log.info(`[dialer] ${text}`);
          },
          transcriptsDir,
          onChange: () => changes.notify(),
        })
      : undefined;
  // the automatic-dialing test: the same Dialer, on the TEST- contacts only, dialing only the admin who started it
  const testDialer =
    contacts && opts.testDialer
      ? new TestDialer({
          store: opts.testDialer.store,
          events: contacts,
          phone,
          settings: config.settings,
          now,
          log: (text, kind) => {
            serverLog.push(kind ?? "dialer", `[test-dialer] ${text}`);
            app.log.info(`[test-dialer] ${text}`);
          },
          transcriptsDir,
          onChange: () => changes.notify(),
        })
      : undefined;
  if (testDialer && opts.testDialer?.run) {
    app.addHook("onReady", async () => testDialer.run());
    app.addHook("onClose", async () => testDialer.shutdown());
  }
  if (dialer && opts.dialer?.run) {
    app.addHook("onReady", async () => dialer.run());
    app.addHook("onClose", async () => dialer.shutdown()); // the loop only: the switch in the database stays
  }
  // the purchase link: only by WhatsApp (Texter, with TEXTER_PROJECT + TEXTER_API_TOKEN); never by SMS (Mishlav)
  const whatsapp =
    opts.whatsapp ??
    whatsappSenderFromEnv(env, config.settings.whatsapp, (text) => {
      serverLog.push("whatsapp", `[whatsapp] ${text}`); // numbers are masked by the sender
      app.log.info(`[whatsapp] ${text}`);
    });
  // the system's alerts (credits, a service down, a WhatsApp not sent): the admins' red bar, and their WhatsApp once
  // the template is approved (settings whatsapp.alert_template + the phone in the admins' settings)
  const alerts = new Alerts({
    now,
    log: (text) => serverLog.push("server", text),
    send: async (text) => {
      const template = config.settings.whatsapp.alert_template;
      const phone = template ? (await opts.contacts?.adminSettings?.().catch(() => null))?.alert_phone : null;
      if (!template || !phone) return false;
      const r = await whatsapp.sendLink(phone, { template, body: [text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim()] });
      if (!r.ok) throw new Error(r.error);
      return r.sent;
    },
  });
  if (opts.alertChecks) {
    const stop = startChecks(env, alerts, (text) => serverLog.push("server", text));
    app.addHook("onClose", async () => stop());
  }
  // Gemini's end-of-day review, in shadow: checked every 10 minutes, runs once the dialer is done for the day
  if (opts.dayReview) {
    const dr = opts.dayReview;
    let running = false;
    const check = () => {
      if (running) return;
      running = true;
      void runDayReview({
        ...dr,
        bh: config.settings.business_hours,
        now,
        dialer: () => (dialer ? dialer.status() : null),
        log: (text) => serverLog.push("server", text),
      })
        .catch((err) => serverLog.push("server", `[day-review] ${(err as Error).message}`))
        .finally(() => (running = false));
    };
    const timer = setInterval(check, 10 * 60 * 1000);
    timer.unref();
    app.addHook("onClose", async () => clearInterval(timer));
  }
  // the morning report: checked every 5 minutes; due at report_time on a business day, sent once (daily_reports)
  const reportDeps = opts.reports && admin && opts.contacts && {
    admin: { activityIds: admin.activityIds?.bind(admin), contactsExport: admin.contactsExport?.bind(admin), adminSettings: opts.contacts.adminSettings?.bind(opts.contacts) },
    reports: opts.reports,
    whatsapp,
    bh: config.settings.business_hours,
    // the test tries the template's name even before it is set (Guy, 27.12: to see whether Texter approved it);
    // the 08:00 report stays off until report_template is set
    template: config.settings.whatsapp.report_template || REPORT_TEMPLATE,
    xlsx: contactsXlsx,
    now,
    log: (text: string) => serverLog.push("server", text),
  };
  // a test of the morning report, to the admin who asked (the settings' "שליחת בדיקה")
  app.post("/api/admin/report/test", async (req, reply) => {
    if (!reportDeps) return reply.code(409).send({ ok: false, error: "unavailable" });
    const phone = (req.principal as Principal | null)?.user?.phone;
    if (!phone) return reply.code(400).send({ ok: false, error: "no_phone", details: "אין טלפון למשתמש המחובר" });
    try {
      return { ok: true, ...(await sendReportTest(reportDeps, phone)) };
    } catch (err) {
      return reply.code(502).send({ ok: false, error: "send_failed", details: (err as Error).message });
    }
  });
  if (opts.reports && admin && opts.contacts && config.settings.whatsapp.report_template) {
    const deps = {
      admin: { activityIds: admin.activityIds?.bind(admin), contactsExport: admin.contactsExport?.bind(admin), adminSettings: opts.contacts.adminSettings?.bind(opts.contacts) },
      reports: opts.reports,
      whatsapp,
      bh: config.settings.business_hours,
      template: config.settings.whatsapp.report_template,
      sendAt: config.settings.whatsapp.report_time,
      xlsx: contactsXlsx,
      now,
      log: (text: string) => serverLog.push("server", text),
    };
    const check = () => void runDailyReport(deps).catch(() => {}); // a failure is logged; the next check does not retry the day
    const timer = setInterval(check, 5 * 60 * 1000);
    timer.unref();
    app.addHook("onReady", async () => check());
    app.addHook("onClose", async () => clearInterval(timer));
  }
  await registerToolRoutes(app, {
    alerts,
    knowledge,
    settings: config.settings,
    now,
    toolLog,
    sessions,
    contacts,
    phone,
    whatsapp,
    onToolCall: (callId, tool, ok, error) => serverLog.push(ok ? "tool" : "error", `🔧 ${tool} ${ok ? "✓" : `✗ ${error ?? ""}`}`, callId),
    // the automatic-dialing test can be run at any hour: its callbacks too
    anyHourCall: (callId) => testDialer?.isCurrentCall(callId) ?? false,
    // a rep's callback: from the next business day, never two customers on the same minutes (admins' settings, 13.12).
    // A rep task from up to an hour ago may still be on the phone.
    ...(opts.contacts?.repRules && { repRules: () => opts.contacts!.repRules!(new Date(now().getTime() - 3600_000)) }),
    // the bot's own callbacks: one line, one call at a time - a booked time moves to the next free slot (14.12).
    // From one slot back: a callback that started then is still on the line.
    ...(opts.contacts?.botCallbacks && {
      botCallbacks: () => opts.contacts!.botCallbacks!(new Date(now().getTime() - config.settings.callback.slot_minutes * 60_000)),
    }),
  });
  await registerTestRoutes(app, {
    sessions,
    toolLog,
    metricsLog,
    now,
    knowledge,
    scenariosDir: join(config.repoRoot, "tests", "scenarios"),
    addressDir: join(config.repoRoot, "config", "address"),
    botName: (opts.env ?? process.env).BOT_NAME,
    classifyGender: opts.classifyGender,
    settings: config.settings,
  });
  await registerDashboardRoutes(app, { config, sessions, now, env: opts.env, manualInputsPath: opts.manualInputsPath });
  await registerPhoneRoutes(app, phone, { alerts, contacts, settings: config.settings, transcriptsDir, knowledge: () => knowledge, now });
  await registerAuthRoutes(app, { users, now, log: (text) => serverLog.push("server", text), server: serverVersion(config.repoRoot, now(), opts.env ?? process.env) });
  // the bot's fixed sentences: the latest version at start and every minute (another server may have changed them)
  if (opts.sentences) {
    const store = opts.sentences.store;
    const load = () => void refreshSentences(store).catch((err) => serverLog.push("error", `could not read the fixed sentences: ${(err as Error).message}`));
    const timer = setInterval(load, 60 * 1000);
    timer.unref();
    app.addHook("onReady", async () => load());
    app.addHook("onClose", async () => clearInterval(timer));
  }
  await registerSentenceRoutes(app, {
    store: opts.sentences?.store,
    writer: opts.sentences?.writer,
    runner: opts.sentences?.runner,
    addressDir: join(config.repoRoot, "config", "address"),
    now,
    log: (text) => serverLog.push("server", text),
  });
  // the business hours from the dashboard (business-hours.ts): on the shared settings, refreshed every minute
  const fileBH = fileHours(config.settings.business_hours);
  const syncHours = (o: Partial<HoursOverride> | null | undefined) => applyHours(config.settings.business_hours, fileBH, o);
  if (opts.contacts?.adminSettings) {
    const contacts = opts.contacts;
    const refresh = () => void contacts.adminSettings!().then(syncHours, () => {}); // Supabase down: the last hours hold
    const timer = setInterval(refresh, 60 * 1000);
    timer.unref();
    app.addHook("onReady", async () => refresh());
    app.addHook("onClose", async () => clearInterval(timer));
  }
  await registerAdminRoutes(app, {
    fileHours: fileBH,
    onSettings: syncHours,
    alerts,
    dialer,
    contacts: opts.contacts,
    admin: opts.admin,
    phone,
    serverLog,
    toolLog,
    transcriptsDir,
    settings: config.settings,
    env,
    testDialer,
    whatsapp,
    knowledge: () => knowledge,
    now,
    changes,
    users: opts.users,
  });
  await registerStudyDayRoutes(app, { studyDays: opts.studyDays && liveDays && { store: opts.studyDays, live: liveDays }, now });
  await registerGoldRoutes(app, {
    contacts: opts.contacts,
    settings: config.settings,
    apiKey: (opts.env ?? process.env).GOLD_API_KEY?.trim() || undefined,
  });
  await registerVoicenterRoutes(app, {
    lookup: opts.contacts?.botCalled ? { botCalled: opts.contacts.botCalled.bind(opts.contacts) } : undefined,
    settings: config.settings,
    apiKey: (opts.env ?? process.env).VOICENTER_LAYER_KEY?.trim() || undefined,
    loadKey: opts.contacts?.serverSecret ? () => opts.contacts!.serverSecret!("voicenter_layer_key") : undefined,
    log: (text) => serverLog.push("server", text),
  });

  return app;
}

/**
 * Which version runs, for the admins' dashboard: the version in package.json (raised with every push to main:
 * v1.0, v1.1...), when this server started (a deploy = a start) and Render's commit.
 */
export interface ServerVersion {
  version: string;
  started_at: string;
  commit: string | null;
}

function serverVersion(repoRoot: string, startedAt: Date, env: NodeJS.ProcessEnv): ServerVersion {
  let version = "?";
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version?: string };
    const [major, minor] = String(pkg.version).split(".");
    version = `v${major}.${minor}`;
  } catch {
    // no package.json: "?"
  }
  return { version, started_at: startedAt.toISOString(), commit: env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null };
}
