// One phone call <-> Gemini Live: the caller's audio goes to the bot, the bot's answer plays on the line,
// tool calls go to the tools server. Line handling ported from gemini-live-agent/phone/call-agent.js (tuned on
// real Zadarma calls: quiet-line fix, barge-in hold, silence check); opening and end_call as provider C's worker.
import { EventEmitter } from 'node:events';
import { Downsampler, FRAME_SAMPLES, PHONE_RATE, pcmBuffer, pcmView, rms } from './audio.js';
import { SAY_ANOTHER_DAY, SAY_LINK_SENDING } from './fixed-lines.js';
import { CONTEXT_TRIGGER_TOKENS } from './gemini-live.js';
import { UsageMeter } from './usage.js';

const VOICE_RMS = 0.02; // above this level on the line, the caller is talking (for the silence count)
// The noise filter (denoise.js) only takes away: loud enough as before AND RNNoise hears a person (vad). Cars, a plane,
// wind: vad ~0.01, so they no longer cut the bot. The level stays: the bot's own voice comes back faint on the line
// (echo), and it IS a voice - with a lower level (0.005, v1.10) the bot cut itself off mid-sentence (24.11).
const SPEECH_VAD = 0.5;
// Cutting the bot off: the caller talks straight into the phone, people around them are quieter (Guy, 26.11,
// outdoors: voices in the street stopped the bot again and again). The caller's own level is measured while they
// talk and the bot is silent; to cut in, speech must reach half of it (-6 dB). Before it is known (the opening),
// a fixed level, twice the plain "talking" one.
const BARGE_REL = 0.5;
const BARGE_DEFAULT_RMS = 0.04;
const CALLER_LEVEL_MIN_FRAMES = 25; // 0.5 s of the caller's speech before their level counts
const CALLER_LEVEL_FRAMES = 150; // the last 3 s of it
// The echo's level: the line's typical level while the bot is audible (the median of the last 10 s of it). Without
// echo the callee is mostly silent while the bot talks, and it is ~0. In a room with echo (speakerphone, 30.11) the
// bot's voice came back at 0.07 against the caller's 0.08 and cut the bot off again and again: to cut in, a voice must
// be ECHO_MARGIN times louder than the echo.
const ECHO_LEVEL_FRAMES = 500;
const ECHO_LEVEL_MIN_FRAMES = 100; // 2 s of the bot talking before it counts
const ECHO_MARGIN = 2;
// Echo on the line: its level at least this (no echo: ~0; a room with echo, 30.11: 0.03-0.07). Only then is a voice
// that started with the bot's sentence taken for its echo - without echo it is the caller talking over the bot's end
// (1.12, Yair: 0.4 s at his own level, "echo 0.000", was dropped as echo and the bot didn't hear him).
const ECHO_PRESENT_RMS = 0.01;
// Silence on a real phone line is very faint noise (samples of ±8, about -72 dB) and Gemini's end-of-speech
// detection thinks the caller is still talking: on a real call it detected the end only after 14 s and the bot
// never answered. Such a frame is sent as clean silence, and the end of speech is detected at once.
const SILENCE_RMS = 0.002;
const MAX_CALL_MS = 20 * 60 * 1000;
// A very long call (Guy, 11.12): this long in, the bot offers that a rep calls back to finish; a customer who wants
// to go on goes on. FINAL_MS: the bot says it has to end, a rep calls back - before MAX_CALL_MS drops the line.
export const WRAP_UP_MS = 12 * 60 * 1000;
export const FINAL_MS = 19 * 60 * 1000;
// The context is about to be trimmed (gemini-live.js: the oldest turns go once it passes CONTEXT_TRIGGER_TOKENS):
// this close to it, the line gives the bot a summary of the call so far (talk-summary.js) with its own facts, so they
// are among the turns that stay and the bot goes on without a break (11.12: the whole call was dropped and it said
// its opening again). ~3 minutes before the trim: time enough for the summary.
export const MEMORY_NOTE_TOKENS = CONTEXT_TRIGGER_TOKENS - 9000;
// Eden's fixed sentences say what was agreed: "אז סיכמנו על <day>, תרצה…" / "אז סיכמנו על <days>. ככה…"
const AGREED = /סיכמנו על (.+?)(?:\.|, (?:תרצ|יש עניין))/;
// the bot asked who pays: Eden's question, or the server's explanation ("…מי משלם, אתה או החברה?")
const ASKED_WHO_PAYS = /פרטי או דרך החברה|מי משלם/;
// After "פרטי" the bot asks "אפשר לשלוח קישור לרכישה בוואטסאפ, או שנציג יחזור להשלמת ההרשמה והתשלום. מה נוח יותר?"
// (prompt step 5). Asked = the caller heard the rep option; asking = Gemini started it in the breath of a link
// (15.12 12:19, 12:23: the question cut by the line's "אני שולחת עכשיו את הקישור", the link sent unanswered).
const ASKED_LINK_OR_REP = /או שנציג יחזור להשלמת/;
const ASKING_LINK_OR_REP = /אפשר לשלוח קישור/;
const GENDER_HE = { male: 'גבר', female: 'אישה' };
// Barge-in: while the bot is audible, the caller's audio is held aside (Gemini gets silence). On real calls
// every short word ("כן", "מעולה") stopped the bot mid-sentence; now only real speech cuts in, and what was
// held is sent with it so the start of the sentence isn't lost. What the caller said right at the end of the
// bot's sentence is sent when the bot finishes: it is probably the answer. Length = continuous speech
// (short gaps between words don't break it).
const HOLD_MS = 2000; // the last 2 s the caller said are kept, and sent when they cut in
const BARGE_MS = 600; // 600 ms of continuous speech cuts the bot off (a lone "מעולה" is ~0.5 s)
// The opening (its first sentence, before it ever ended) takes more: a "הלו" over it cut it at 0.6 s and the caller
// never heard who was calling - the bot went on with "אני מתקשרת להציע…" and got "עם מי אני מדבר?" (16.12 08:27)
const OPENING_BARGE_MS = 1500;
// (v2.5 tried 200 ms after the opening: coughs and "כן" stopped the bot 5 times in a minute, 13.12 15:06. By length
// alone a cough or "בסדר גמור" can't be told from "איזה מלון?".)
const WORD_GAP_MS = 400; // a shorter pause is still the same sentence ("רגע... רגע" cuts in too)
const ANSWER_MS = 1000; // speech in the last second before the bot finished is sent when it finishes
// With the caller's own transcription (overlap-judge.js) the bot isn't cut by length: what the caller said over it is
// transcribed once they pause (OVERLAP_GAP_MS) and judged by its meaning - a "כן", "מושלם" or a cough lets it go on, a
// question stops it. Until the answer comes the caller's audio is kept (up to HELD_MAX_MS), so a stop sends all of it.
const HELD_MAX_MS = 8000;
// ...but someone talking on this long over the bot is taking the turn: it stops without waiting for the meaning.
// 13.12: 1 s (was 2.5 s) - judging takes ~1 s after the caller's pause (200 ms of it, ~0.3 s for the words, ~0.5 s for
// the judge), felt as delay on "באיזה מלון אתם?"; a longer sentence now stops the bot while it's said. The cost: a long
// "כן כן כן, אני אומר כן" stops it too.
const LONG_OVERLAP_MS = 1000;
const RAW_PREROLL_FRAMES = 10; // 200 ms before the voice, for the transcription
const OVERLAP_GAP_MS = 200; // the caller's pause that ends their words over the bot (13.12: 400 ms was felt as delay)
const FINAL_WAIT_MS = 250; // at that pause, how long the final transcript may take before the words-so-far are used
const EARLY_JUDGE = 2; // questions to the judge while the caller still talks over the bot (_overlapEarly)
/** The same words, as far as the judge goes (the final transcript adds punctuation the partial one lacks). */
const same = (a, b) => !!a && !!b && a.replace(/[^\p{L}\p{N}]+/gu, '') === b.replace(/[^\p{L}\p{N}]+/gu, '');
// ...but only speech that STARTED near the bot's end. In a room with echo (speakerphone, 30.11) the bot's own voice
// comes back on the line through its whole sentence: sent to Gemini when the bot finished, it was taken for the
// caller's words and transcribed as another language ("No, para mí no", "C'est dégueulasse"). An answer starts
// around the bot's last words; the echo started with its first.
const ANSWER_START_MS = 500;
// The held audio sent on a cut-in or as the answer starts this much before the caller's speech, not 2 s back: the
// rest of those 2 s is the bot's echo.
const PREROLL_MS = 200;
// keep holding a moment after the bot stops being audible: the line's delay plus a room's reverb (250 ms let the
// end of the echo through on 30.11)
const ECHO_TAIL_MS = 450;
const START_BUFFER = 3 * FRAME_SAMPLES; // 60 ms of audio before playback starts, against network jitter

const CALLER_SPOKE_FRAMES = 5; // 100 ms of voice = the callee said something ("הלו")
// The caller answered and Gemini said nothing: a short "כן" / "סבבה" to "מה נשמע?" or "זה זמן טוב לדבר?" got no
// reply until it was said again, 6-10 s later (30.11, 23:52 and 23:55). Gemini usually answers 1.1-1.7 s after the
// caller stops; after NO_REPLY_CUE_MS of quiet with no answer started, it is told the caller is waiting.
const NO_REPLY_CUE_MS = 1800;
// When the line marks the turns (manualVad) Gemini answers every one, ~1.3-2.3 s after the caller stops: the cue at
// 1.8 s came just before its answer and replaced it with "סליחה, לא שמעתי" - every turn of two calls (1.12, 08:15,
// 08:16; Gemini had transcribed "הכל בסדר", "כן" right). There it is only a safety net, much later.
const NO_REPLY_CUE_MANUAL_MS = 4000;
const REPLY_MIN_MS = 60; // this much of the caller's voice after the bot finished is an answer (a "כן": 100-200 ms)
// Only a short answer: after a longer one Gemini may take a moment more (a tool call), and a cue then made it twice
const REPLY_MAX_MS = 1000;
// While the customer looks at the list (send_catalog's wait_s) the line is quiet on purpose - but a real sentence from
// them ("יש לכם בנובמבר?", "לא צריכה את הקישור") went ~10 s without an answer (11.12, all three calls; elsewhere
// 1-3 s): Gemini had been told to wait even in silence. A sentence this long, then this much quiet: it is reminded.
const LOOK_REPLY_MIN_MS = 1000;
const LOOK_REPLY_CUE_MS = 1000; // 15.12 20:13: 2.5 s of silence after "לא הבנתי, מה אתה אומר?" was too long
// An answer slower than this is logged with where the time went (the caller's turn end, the tool, Gemini)
const SLOW_ANSWER_MS = 2500;
// No word from Gemini this long after a tool's answer: logged (once) - whether its turn is still open or not
const TOOL_SILENT_NOTE_MS = 4000;
// ...and this long, its turn still open and silent: told to answer the caller (16.12 15:53: it sat 10 s in an open turn
// after "ask another day", and the cue on a closed turn never came - the caller said "הלו" first)
const TOOL_SILENT_CUE_MS = 3000;
// After the line asked "מתי נוח – מחר, או ביום אחר?" itself: Gemini's words aren't played until the caller answers, or
// this long after the question ended (a caller who says nothing still hears the bot then)
const QUIET_AFTER_FIXED_MS = 8000;
// A caller's turn this long (from its first voice to its last) is a sentence the bot must answer (_answerLead);
// shorter ones are left to the reply check (a "כן") or are a sound the bot rightly lets go (a cough, the car)
const LEAD_SENTENCE_MS = 700;
// Logged once each, to tell where a long silence comes from (16.12 08:31: 25 s, no line in the log): the caller's
// turn still open this long (their voice keeps coming), or no word and no tool from Gemini this long after it ended
const LONG_TURN_NOTE_MS = 8000;
// No word, no tool and no turn end from Gemini this long after the caller's sentence: it is told to answer (once). The
// caller's own "הלו" got it going (16.12 08:01, 08:20, 08:31: 8-25 s of silence); its answers take ~1.3 s.
const LEAD_SILENT_CUE_MS = 3000;
// A sound around the bot's last words is sent to Gemini only once the transcription found words in it (16.12: "Ja." ->
// "סליחה, לא שמעתי", "עדיין איתי?", an answer to "אני רוצה לדעת מה זה אומר" nobody said). Its words come 130-330 ms
// after the sound; none this long - sent, as before.
const TAIL_WORDS_MS = 700;
// A callback time (request_human, schedule_callback): what the caller said since the bot's last answer is transcribed
// by ElevenLabs (Scribe) and sent with the call, so the server checks the time the bot heard against it (16.12: "11
// וחצי" heard as 1:30, 11:00 - saying it back went round and round). At most this much of their voice; their words
// this long after it is sent - or the time goes as the bot heard it.
const EXACT_WORDS_MAX_S = 15;
const EXACT_WORDS_MS = 1500;
const TIME_TOOLS = new Set(['request_human', 'schedule_callback']);
// manualVad: the line, not Gemini, says when the caller talks. Gemini's own detection let a short "כן" / "לא" through
// as nothing (no transcript, no reply) or as half a word it made a sentence of (1.12, 07:41-07:54); the line's own
// check (a voice, louder than the echo) caught every one of them. A turn starts at the first such frame, with the
// TURN_PREROLL_MS before it (the "כ" of "כן"), and ends after TURN_END_MS without one (Gemini's own was 500 ms).
const TURN_PREROLL_FRAMES = 15; // 300 ms
const TURN_END_MS = 500;
// While Gemini works on the caller's answer (thinks, a tool runs, the tool's answer is back), a short sound of the
// caller ("אוי", a breath) opens a turn only if ElevenLabs finds words in it: it cancelled the tool call and Gemini
// began again - 4-7 s more, twice in one call (16.12 17:43). A real stretch of speech opens it as before.
const BUSY_SOUND_MS = 1000;
const BUSY_WAIT_MAX_MS = 10_000; // after the caller's turn ended: how long Gemini counts as still working on it
// A quiet line this long -> the bot checks the line ("are you there?"); this much more after it -> it says goodbye.
// A customer often thinks a few seconds before answering: 6 s was too soon to ask (Guy, 16.12)
const SILENCE_CHECK_MS = 12000;
const SILENCE_GOODBYE_MS = 10000;
// The callee said "הלו" and the bot hasn't said a word this long after: Gemini missed it (a "הלו" right at pick-up
// is often clipped), so it gets the opening cue. Only before the bot's first word: mid-call it never comes again.
const OPEN_AFTER_CALLER_MS = 800; // + the bot starting to speak: about 1.5 s after the "הלו" (was 2.4 s)
// The opening is made while the phone rings (the warm-up turn) and played the moment the callee answers, instead of
// Gemini making it after the "הלו" (2-3 s of silence, and a "הלו" said just as it started cut it). See _playOpening.
const OPENING_PLAY_LATEST_MS = 4000; // the callee answered: the opening plays by then at the latest
const PLAY_AFTER_HELLO_MS = 300; // the callee's "הלו" ended this long ago: the opening plays
const LONG_HELLO_MS = 1500; // the callee talked this long before the opening: not a "הלו" (a voicemail greeting...)
const OPENING_WAIT_MS = 3000; // no opening audio yet this long after the answer: the opening cue, as before
const SILENCE_GOODBYE_MAX_MS = 9000; // the no-answer goodbye can't run longer than this
// end_call (as the worker's tools.py): the words before it play out; then the reply to its result (the goodbye,
// only if none was said yet) plays, and the line drops.
const END_REPLY_START_MS = 2500; // no reply to the end_call result by then: the goodbye was already said
const HANGUP_GRACE_MS = 600;
// a server update after a tool (notify) waits for the bot's answer to that tool, at most this long
const NOTE_AFTER_TOOL_MS = 4000; // after the last words, so the goodbye isn't clipped
const END_MAX_MS = 15000;
const TURN_MIN_VOICED_FRAMES = 10;
// After an action that ends the call (link sent, callback booked, handed to a rep: `closing: true` in the tool
// answer) the line drops this long after the closing sentence played - also when the model never calls end_call
// (on real calls it said goodbye and left the line open). Talk on the line doesn't hold it: in a room with several
// people it went on and on after the goodbye, the bot cut again and again (30.11, 13:49).
const CLOSE_WAIT_MS = 2000;
// An action the bot takes while the caller is still talking waits until they stop (9.12: it sent a link on the first
// words of "אני רוצה קישור…" twice, and booked a callback on "אני לא יודעת…" before "…אלך על נובמבר"). Talking =
// their voice in the last TALKING_MS while the bot is silent; done = QUIET_MS without it, or TALK_WAIT_MAX_MS at most.
// SAID_MORE_MS of voice meanwhile: nothing runs, the bot decides again on all they said.
const TALKING_MS = 300;
const QUIET_MS = 700;
const TALK_WAIT_MAX_MS = 4000;
const SAID_MORE_MS = 400;
// After the goodbye: a question (this much of the caller's voice) gets one answer before the line drops (Guy, 9.12);
// a "תודה" / "ביי" doesn't. Talk on the line holds the hang-up this long at most (a room with several people, 30.11).
const ASKED_AFTER_GOODBYE_MS = 1000;
// After a booked time's closing sentence (confirm_he in the tool answer): the caller cutting it, or this much of their
// voice after it ("מה? לא שמעתי") - the line doesn't drop: the bot says the time back as a question and waits (Guy,
// 17.12: a garbled time at the end can't be left as is).
const RECONFIRM_TALK_MS = 300;
// the bot's turn is the closing sentence (its first words), whatever its transcript lost at the end
const lettersOf = (t) => t.replace(/[^\p{L}\p{N}]+/gu, '');
const saysClosing = (said, say) => {
  const a = lettersOf(said);
  const head = lettersOf(say).slice(0, Math.min(10, a.length));
  return head.length >= 6 && a.includes(head);
};
const reconfirmCue = (confirm) =>
  `(הודעת מערכת: הלקוח לא שמע את משפט הסיום. לומר לו עכשיו את המשפט הזה, מילה במילה: "${confirm}" ולחכות לתשובה. ` +
  'אם אישר – לומר "מעולה, יום נעים, להתראות." אם אמר מועד אחר – לקרוא שוב לאותו כלי עם המועד שאמר.)';
const CLOSE_WAIT_MAX_MS = 6000;
// Every fixed closing sentence ends with "יום נעים, להתראות." (apps/backend/src/tools/closings.ts): once the bot
// said it since the caller last spoke, the reply to end_call is not played (it repeated the goodbye).
const GOODBYE_WORD = 'להתראות'; // a caller turn for the latency metric: at least 200 ms of voice

// The warm-up turn sent while the phone rings: Gemini reads the instructions now, not on the first "הלו".
// Its reply is never played; a turn that hasn't ended by then stops being a warm-up.
const WARM_UP_MAX_MS = 15000;

// Sent to the bot as text, never shown in the transcript.
export const CUES = {
  // Gemini Live picks the reply language itself, and the warm-up's reply stays in the session as the bot's own
  // turn: a first try ("say nothing") was answered in English and the call went on in English. So it is told the
  // exact Hebrew word to say, and that the call starts from the opening when the callee answers.
  // The warm-up makes the opening itself: it is played to the callee the moment they answer (_playOpening).
  warmUp: '(הודעת מערכת: הטלפון מצלצל והלקוח עוד לא ענה. השיחה כולה בעברית. לומר עכשיו רק את הפתיחה מהשלב הראשון בזרימת השיחה – ההצגה העצמית והמשפט הקבוע "פתיחה", עד השאלה שבסופו – ולעצור שם. לא להפעיל כלים. המשפט יושמע ללקוח ברגע שיענה.)',
  // the opening made while ringing was dropped (the callee talked first): Gemini thinks it said it - it didn't
  openingNotHeard:
    '(הודעת מערכת: משפט הפתיחה שהכנת לא הושמע ללקוח – הוא עוד לא שמע ממך כלום. אם זה משיבון – end_call עם voicemail, בלי לומר כלום. אחרת – לפתוח עכשיו במשפט הפתיחה מהשלב הראשון בזרימת השיחה, כולל ההצגה העצמית, ולהגיב למה שאמר.)',
  open: '(הודעת מערכת: השיחה התחברה והלקוח על הקו, ועוד לא שמע ממך כלום. לפתוח את השיחה עכשיו במשפט הפתיחה מהשלב הראשון בזרימת השיחה.)',
  silence: '(הודעת מערכת: שקט על הקו כבר כמה שניות. הלקוח לא עונה.)',
  // no guessing what it was: a short answer may be "כן" or "לא" (07:54 a guess took a "כן" for "not now")
  noReply: '(הודעת מערכת: הלקוח אמר משהו קצר שלא נקלט אצלך. לבקש בנימוס שיחזור על זה – בלי לנחש מה אמר.)',
  hangup: '(הודעת מערכת: אין מענה על הקו. לומר רק את המשפט: "נראה שלא שומעים, נדבר בהזדמנות אחרת. יום נעים, להתראות.")',
  // The caller cut in and we stopped the bot's voice ourselves: Gemini had already made the whole answer and thinks
  // it was all said. On a call (24.11) the cut answer ended with "לשלוח לך קישור?", the caller never heard it, and
  // his "סבבה" to the details was taken as a yes - the link went out unasked. So Gemini is told what was heard.
  // it said it is sending the link but called no tool (saysLinkSent): nothing went
  linkNotSent:
    '(הודעת מערכת: אמרת ללקוח שאת שולחת לו קישור, אבל לא קראת ל-send_purchase_link – שום דבר לא נשלח. לקרוא לו עכשיו, בלי לומר כלום לפני.)',
  // its answer came out in another language and was cut (botNotHebrew): 5.12, on 3.8, "I'm still here whenever
  // you're ready…" after the customer said "חכי רגע"
  notHebrew: '(הודעת מערכת: התחלת לענות באנגלית, והלקוח לא שמע את זה. השיחה כולה בעברית. לומר עכשיו את אותו הדבר בעברית.)',
  // it began reading a tool's instructions out to the caller (readsInstructions): 15.12 12:20, "הלקוח המשיך לדבר
  // אחרי שהתחלת את הפעולה – לא בוצע כלום…" was heard on the call
  readInstructions:
    '(הודעת מערכת: התחלת להקריא ללקוח את ההוראות שקיבלת, והלקוח לא שמע את זה. ההוראות הן בשבילך בלבד ולא נאמרות ללקוח. לעשות עכשיו מה שהן אומרות ולענות ללקוח במילים שלך.)',
  // Gemini ended its turn without a word after a tool's answer (15.12: 5-9 s of silence until the caller's "הלו")
  answerTool: '(הודעת מערכת: הלקוח מחכה לתשובה שלך. לענות לו עכשיו לפי מה שקיבלת מהפעולה האחרונה.)',
  // the caller spoke while looking at the list and got no answer
  lookReply: '(הודעת מערכת: הלקוח אמר משהו ועוד לא ענית לו. לענות עכשיו על מה שאמר.)',
  wrapUp:
    '(הודעת מערכת: השיחה ארוכה מאוד. לענות בקצרה על מה שהלקוח אמר עכשיו, ואז להציע שנציג יחזור אליו כדי להשלים את מה שנשאר, ולשאול מתי נוח. ' +
    'הסכים – `request_human` עם `wants_human` והמועד שאמר. רוצה להמשיך – להמשיך איתו כרגיל. כבר נשלח קישור או טופס – רק להיפרד בנימוס.)',
  finalWrap:
    '(הודעת מערכת: צריך לסיים את השיחה עכשיו. לומר ללקוח בקצרה שנציג יחזור אליו בהקדם להשלים את מה שנשאר – `request_human` עם `wants_human` ו-`asap`, ' +
    'ולומר את ה-`say_he` שלו. כבר נשלח קישור או טופס – רק להיפרד בנימוס.)',
};
// at most this many answers cut for their language in one call: then it is let through (no endless loop)
const MAX_LANGUAGE_CUTS = 3;
// The bot reading its instructions aloud: the start of its answer, this many letters, is word for word in the
// instructions it was given since the caller last spoke (a tool's message_he, a system message). Lines it is told to
// say are quoted ("…", «…») and not compared. Long enough that a sentence it may repeat (a callback time's reason,
// "המועד מחוץ לשעות הפעילות") isn't taken for it.
const ECHO_CHARS = 32;
const MAX_ECHO_CUTS = 2;
// Every instruction a tool answer carries starts with this label (Guy, 15.12: a code word). Read out, it is the first
// word the bot says - cut at once; so is the label of the line's own messages ("(הודעת מערכת: …").
const INTERNAL = 'הוראה פנימית:';
const LABELS = ['הוראה', 'הודעת מערכת'];
const LABEL_SAID = /^(הוראה|הודעת מערכת)/;
// The answer right after a tool's: its voice waits until its first word is known not to be a label, so the caller
// never hears one (Guy, 15.12). Usually 0.1-0.2 s, hidden behind the "sending" sentence for a link; at most this long.
const GATE_MAX_MS = 500;
/** The answer's start may still turn out to be a label ("הו…", "הודעת…"). */
const mayBeLabel = (said) => {
  const p = plainHe(said);
  return !p || LABELS.some((l) => l.startsWith(p));
};
const plainHe = (s) =>
  s
    .replace(/[\u0591-\u05C7]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
/** What an instruction tells the bot (its quoted lines removed: those it says), for readsInstructions. */
export function instructionProse(text) {
  const unquoted = String(text)
    .replace(/(\p{L})"(\p{L})/gu, '$1״$2') // ש"ח is a word, not a quote
    .replace(/"[^"]*"|«[^»]*»|“[^”]*”/g, ' | ');
  return plainHe(unquoted);
}
/** The bot's answer so far starts with words from one of its instructions (instructionProse). */
export function readsInstructions(said, prose) {
  const start = plainHe(said).slice(0, ECHO_CHARS);
  return start.length >= ECHO_CHARS && prose.some((p) => p.includes(start));
}
/** The bot's answer starts with the label of an instruction (INTERNAL, "הודעת מערכת"): it is reading one out. */
export function saysLabel(said) {
  return LABEL_SAID.test(plainHe(said));
}
/** A tool answer as the bot gets it: its instructions labelled INTERNAL. */
export function labelled(body) {
  if (!body || typeof body !== 'object') return body;
  const out = { ...body };
  for (const k of ['message_he', 'customer_gender_he']) if (typeof out[k] === 'string' && !out[k].startsWith(INTERNAL)) out[k] = `${INTERNAL} ${out[k]}`;
  return out;
}

/**
 * The bot told the customer the link is being sent / was sent ("שולחת לך קישור", "הקישור נשלח") - a statement, not
 * the question "לשלוח לך קישור?". Used only when no send_purchase_link was called on the call: then nothing went.
 */
export function saysLinkSent(text) {
  const t = text.replace(/\s+/g, ' ');
  // Only the bot telling the customer it sends / sent it to them: "(אני) שולחת לך (עכשיו) (את ה)קישור", "שלחתי לך
  // קישור", "הקישור נשלח". An explanation ("התשלום נעשה בקישור מאובטח שאני שולחת") is no claim: matching it made the
  // bot send a link nobody agreed to, twice (26.11, 18:01 and 18:49) - a link is sent only on the customer's yes.
  return /(שולחת|שלחתי) (לך )?(עכשיו )?(את )?ה?קישור|הקישור נשלח/.test(t);
}

/**
 * The line's own tool (not on the tools server): the caller spoke of themselves as a man or a woman, unlike how the bot
 * addresses them (or it was unknown). The line gives the bot that gender's whole address rules (config/address) and
 * that gender's reminder in every tool answer from then on - as if it had been known from the start (Guy, 9.12).
 */
export const GENDER_TOOL = {
  name: 'set_customer_gender',
  description:
    'The customer spoke of themselves in the masculine ("אני מעדיף", "אני מסתכל") or the feminine ("אני מעדיפה") and ' +
    "you don't address them that way: call it once, saying nothing before it, then go on " +
    'talking. Its answer has the rules to address them by from then on. Not on the name, not on how others speak.',
  parameters: { type: 'object', properties: { gender: { type: 'string', enum: ['male', 'female'] } }, required: ['gender'], additionalProperties: false },
};

/** Tools that act on what the caller said: they wait until the caller is done talking (rule 1). */
const ACTS_ON_CALLER = new Set(['send_purchase_link', 'send_catalog', 'send_company_form', 'schedule_callback', 'request_human', 'end_call']);
// The tools that send a link on WhatsApp (~3 s for Texter): the line says the fixed "אני שולחת עכשיו את הקישור
// בוואטסאפ" meanwhile. The study-day list is a link too (Canva), and so is the company form (9.12: silent until it went).
const SENDS_LINK = new Set(['send_purchase_link', 'send_catalog', 'send_company_form']);
// what waits for the caller's answer to the bot's question ("פרטי או דרך החברה?", "מתי נוח?"): every action on the
// customer. Not request_human with "other": the bot says a rep will answer that, asks "anything else?" and calls it.
const waitsForAnswer = (fc) =>
  SENDS_LINK.has(fc.name) || fc.name === 'schedule_callback' || (fc.name === 'request_human' && fc.args?.reason !== 'other');
// Tool answers after which the bot rightly waits in silence for the caller: no "answer the caller" cue (_answerTool)
const QUIET_OK = new Set(['not_answered_yet', 'not_voicemail', 'caller_kept_talking', 'waiting_for_time', 'asked_another_day']);
// a link the bot sent before the caller answered its question: nothing is sent, the bot waits for the answer
const NOT_ANSWERED_YET = {
  ok: false,
  error: 'not_answered_yet',
  message_he: 'שאלת את הלקוח שאלה והוא עוד לא ענה – לא בוצע כלום. לחכות לתשובה שלו ולהחליט לפיה.',
};
// the caller went on talking while the bot took an action (_untilCallerDone): nothing ran
// The caller already answered the bot twice: a person, not a recorded greeting. The silence after the bot's own words
// is the line's to judge (SILENCE_CHECK_MS from the end of playback: "are you there?", then goodbye) - Gemini hears
// silence while its sentence still plays (14.12 23:22: "voicemail" mid-conversation, its last sentence cut)
const NOT_VOICEMAIL = {
  ok: false,
  error: 'not_voicemail',
  message_he: 'הלקוח ענה לך כבר בשיחה הזו – זה לא משיבון, לא בוצע כלום. לחכות לתשובה שלו.',
};
const SAID_MORE = {
  ok: false,
  error: 'caller_kept_talking',
  message_he: 'הלקוח המשיך לדבר אחרי שהתחלת את הפעולה – לא בוצע כלום. להקשיב לכל מה שאמר ולהחליט מחדש לפיו.',
};
// The link tools that name study days (daysFirst). The 500 benefit is no longer said by the bot (Mishlav's manager,
// 15.12): only when the customer asks - so no link waits for it. BENEFIT_SAID only notes it in the call's memory.
const NEEDS_BENEFIT = new Set(['send_purchase_link', 'send_company_form']);
const BENEFIT_SAID = /500|חמש מאות/;
const MORE_DAY_OFFERED = /יום עיון נוסף/;
// Questions that wait for the caller's answer: after their "?" the bot's voice stops for that answer (Guy, 15.12 17:06:
// "תרצה להירשם ליום עיון נוסף? ההרשמה תתבצע באופן פרטי או דרך החברה?" - "שאלת שתי שאלות"; 17:10: "רק לוודא – …,
// נכון? יום נעים, להתראות." and the line hung up before the time was confirmed: no rep booked).
const CONFIRM_ASKED = /רק לוודא/;
/** What a link tool sends: the list, or one link per study day (the server sends each once per call). */
const linkKeys = (fc) =>
  fc.name === 'send_catalog' ? ['catalog'] : fc.name === 'send_company_form' ? ['company'] : [fc.args?.day_id, ...(fc.args?.more_day_ids ?? [])].filter(Boolean).map((d) => `day:${d}`);
// A link or the company form only once the bot asked "פרטי או דרך החברה?" out loud in this call: on a bad line
// Gemini heard "דרך המעסיק, הוא משלם" in a customer's "כן, אני… משלם" and sent the company form to someone paying
// himself - the question was never asked (13.12, 11:18). Asked directly, the answer comes clear. Held once a call.
const needsWhoPays = (fc) => fc.name === 'send_company_form' || (fc.name === 'send_purchase_link' && fc.args?.registration === 'private');
const WHO_PAYS_FIRST = {
  ok: false,
  error: 'who_pays_not_asked',
  message_he:
    'עוד לא נשלח כלום: בשיחה הזו עוד לא נשאלה השאלה אם ההרשמה פרטית או דרך החברה, ובטלפון קל לשמוע את זה לא נכון. ' +
    'לשאול עכשיו, בלי להוסיף: "ההרשמה תתבצע באופן פרטי או דרך החברה?" ולחכות לתשובה. ' +
    'פרטי – send_purchase_link עם registration: private. דרך החברה – send_company_form.',
};
// A private purchase link only once the caller heard "קישור או נציג?" (or asked for the link himself): 15.12 12:24,
// "אמרתי פרטי, אני לא רוצה עוד יום" and the link went - "אתה אמור לשאול אותי משהו". Held once a call.
const needsLinkOrRep = (fc) => fc.name === 'send_purchase_link' && fc.args?.registration === 'private';
const LINK_OR_REP_FIRST = {
  ok: false,
  error: 'link_or_rep_not_asked',
  message_he:
    'עוד לא נשלח כלום: הלקוח עוד לא נשאל אם לשלוח קישור או שנציג יחזור. ' +
    'אם הלקוח כבר ביקש קישור בשיחה הזו – לקרוא שוב ל-send_purchase_link עכשיו, בלי לומר כלום. ' +
    'אחרת – לשאול עכשיו, בלי להוסיף: "אפשר לשלוח קישור לרכישה בוואטסאפ, או שנציג יחזור להשלמת ההרשמה והתשלום. מה נוח יותר?" ולחכות לתשובה.',
};
// Only study days the bot itself said in this call (their month): "תשלחי לי את פברואר" was heard as "פברואר וגם מאי
// במלון" and the company form went for May too, a day nobody mentioned (13.12, 11:18). Held once per day.
const MONTHS_HE = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const DAY_ID = /^\d{4}-(\d{2})-\d{2}-(zoom|hotel)$/;
const dayIds = (fc) => [fc.args?.day_id, ...(fc.args?.more_day_ids ?? [])].filter(Boolean);
/** "2027-05-17-hotel" -> "מאי במלון" (null: not a catalog id) */
const dayHe = (id) => {
  const m = DAY_ID.exec(id);
  return m && `${MONTHS_HE[Number(m[1]) - 1]} ${m[2] === 'zoom' ? 'בזום' : 'במלון'}`;
};
/** The day's month in the bot's words ("מאי", "במאי", "ובמאי"); an id that isn't a catalog id isn't checked. */
const monthSaid = (id, said) => {
  const m = DAY_ID.exec(id);
  return !m || new RegExp(`(?:^|[^א-ת])[ובלה]{0,2}${MONTHS_HE[Number(m[1]) - 1]}(?![א-ת])`).test(said);
};
const daysFirst = (fc, unsaid) => ({
  ok: false,
  error: 'day_not_mentioned',
  message_he:
    `עוד לא נשלח כלום: ${unsaid.map(dayHe).join(' ו')} לא הוזכר בשיחה – ייתכן ששמעת לא נכון. ` +
    `לשאול את הלקוח שאלה אחת: "רק לוודא – ${dayIds(fc).map(dayHe).filter(Boolean).join(' ו')}?" ולחכות לתשובה. ` +
    'אחרי התשובה – לשלוח רק את הימים שהוא אישר.',
});

// Ending the call on the customer's word alone (not interested, wrong number, remove me) is checked with them once
// first: the bot may have heard wrong, and the call can't be taken back (30.11: "No, para mí no." became "wrong number"
// and the bot hung up). The tool's description tells the bot not to confirm before, so it asks once.
const CONFIRM_END = { not_interested: 'אין עניין כרגע', wrong_number: 'הגעתי למספר הלא נכון', do_not_call: 'להסיר את המספר הזה מרשימת הפניות שלנו' };
const confirmEnd = (reason) => ({
  ok: false,
  error: 'confirm_first',
  message_he:
    `עוד לא נותק: לפני שמסיימים – לוודא עם הלקוח בשאלה אחת קצרה: "רק לוודא – ${CONFIRM_END[reason]}?" ולחכות לתשובה. ` +
    'אישר – end_call שוב עם אותה סיבה. לא אישר – להמשיך בשיחה כרגיל.',
});

/**
 * The caller's words came through as another language: the line was too bad to understand them (echo, several
 * people talking; 30.11 it heard Spanish, French and Hindi from Hebrew speakers). The customers speak Hebrew.
 * Too few letters to tell: not judged.
 */
export function notHebrew(text) {
  const letters = (text ?? '').match(/\p{L}/gu) ?? [];
  if (letters.length < 4) return false;
  const he = letters.filter((c) => /[\u05d0-\u05ea]/.test(c)).length;
  return he / letters.length < 0.5;
}

/**
 * The bot's answer so far is in another language (English): enough letters to tell, and mostly not Hebrew. An email
 * or a web address it reads out (edena@mishlav.co.il) doesn't count, nor does a single word like "Zoom".
 */
export function botNotHebrew(text) {
  const words = (text ?? '').replace(/\S*[@.]\S*[a-z]\S*/gi, ' ');
  return ((words.match(/\p{L}/gu) ?? []).length >= 10) && notHebrew(words);
}

/** The answer ends asking whether to send the link ("אפשר לשלוח לך את הקישור?"): it waits for a yes. */
export function asksToSendLink(text) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t.endsWith('?')) return false;
  const last = t.split(/(?<=[.!?])\s+/).pop() ?? '';
  return /לשלוח|אשלח|קישור/.test(last);
}

/** The words of a cut answer the caller heard: its text in proportion to the audio played, up to a word's end. */
export function heardPart(text, played, total) {
  const t = text.replace(/\s+/g, ' ').trim();
  if (!t || total <= 0 || played >= total * 0.95) return t;
  const cut = t.slice(0, Math.floor((t.length * Math.max(0, played)) / total));
  const end = cut.lastIndexOf(' ');
  return end > 0 ? `${cut.slice(0, end)}…` : '';
}

/**
 * Events:
 *  'line' ({ who: 'lead' | 'agent' | 'tool' | 'note', text })   a transcript line
 *  'hangup' (reason)                                           drop the call (end_call, silence, failure)
 */
export class CallAgent extends EventEmitter {
  /**
   * @param {{ live: import('./gemini-live.js').GeminiLive, tools: import('./mishlav.js').ToolsClient,
   *           openAfterSilenceMs?: number, genderReminder?: string | null,
   *           denoiser?: import('./denoise.js').Denoiser | null, linkSending?: () => Int16Array | null, anotherDay?: () => Int16Array | null }} opts
   * linkSending: the fixed "אני שולחת עכשיו את הקישור…" in the bot's voice (fixed-lines.js), null while not ready
   */
  constructor({ live, tools, openAfterSilenceMs = 4000, genderReminder = null, gender = 'unknown', genderRules = null, denoiser = null, manualVad = false, linkSending = () => null, anotherDay = () => null, wrapUpMs = WRAP_UP_MS, finalMs = FINAL_MS, memoryNoteTokens = MEMORY_NOTE_TOKENS, summarize = null, overlap = null }) {
    super();
    // the line marks the caller's turns (TURN_END_MS); off: Gemini's own detection
    this.manualVad = manualVad && typeof live.activityStart === 'function';
    this.inTurn = false; // an activityStart was sent and no activityEnd yet
    this.turnVoiceAt = 0; // the caller's last voice in this turn
    this.preroll = []; // the frames before a turn starts (TURN_PREROLL_FRAMES)
    this.linkSending = linkSending;
    this.anotherDay = anotherDay; // the fixed "a rep calls from the next business day - when?" (fixed-lines.js)
    this.denoiser = denoiser; // the caller's noise filter (null: by volume, as before)
    // the caller's words over the bot, transcribed and judged by meaning (overlap-judge.js); null: cut by length
    this.overlap = overlap;
    this.ov = null; // the caller's current words over the bot being judged: { id, start, last, state }
    this.later = null; // their unclear words over the bot, for Gemini once it finishes: { frames, start, last, texts }
    this.ovId = 0;
    this.rawRecent = []; // the caller's last raw frames (the transcription's preroll)
    // the answer playing now: its words and audio (8 kHz), for what the caller heard when they cut in
    this.playText = '';
    this.turnSamples = 0;
    this.answerDone = true;
    // updates from the server for the bot (notify): sent when it isn't mid-answer (the WhatsApp link's result)
    this.pendingNotes = [];
    this.callerLevels = []; // the caller's speech levels while the bot is silent (callerLevel)
    this.lineLevels = []; // the line's level while the bot is audible, every frame (echoLevel)
    this.preTalkAt = 0; // the callee's own voice before the opening made while ringing played
    this.toolAnsweredAt = 0;
    this.toolCallAt = 0;
    this.turnEndAt = 0; // the last activityEnd: the caller's turn ended (manualVad)
    // a tool's answer was sent and Gemini hasn't said a word since: { at, nudged, noted } (_answerTool)
    this.toolReply = null;
    this.contextTokens = 0; // the last turn's context (_watchContext)
    this.quietAfterFixed = null; // { until, noted }: Gemini's words not played after the line's own question
    this.turnStartAt = 0;
    this.inOpening = false; // the opening plays: a "הלו" over it doesn't cut it (OPENING_BARGE_MS)
    // the caller's sentence ended and Gemini hasn't answered it yet (no word, no tool): { at, span, nudged }
    this.leadReply = null;
    this.tail = null; // a sound around the bot's last words, waiting for its words (_tailCheck)
    this.busyHold = null; // the caller's sound while Gemini works, held until its length or words decide (_busyHoldFrame)
    this.awaitingReply = false; // the caller's turn ended and Gemini hasn't spoken yet
    this.heard = []; // the caller's raw voice in what Gemini got since the bot's last answer began (_exactWords)
    this.heardSamples = 0;
    this.turnCompletedAt = 0;
    this.genderReminder = genderReminder; // added to every tool answer the bot gets (not logged by the server)
    this.gender = gender; // as decided before the call; set_customer_gender may change it once
    this.genderRules = genderRules; // { male|female: { reminder, rules } } (line.js, config/address)
    this.genderSet = false;
    this.usage = new UsageMeter(); // Gemini tokens of this call (what it cost)
    this.live = live;
    this.tools = tools;
    this.openAfterSilenceMs = openAfterSilenceMs;
    this.down = new Downsampler();
    this.queue = []; // bot audio waiting to play (8 kHz)
    this.queueOffset = 0;
    this.queued = 0;
    this.playing = false;
    this.inFrames = [];
    this.held = []; // what the caller said while the bot was audible (20 ms frames)
    this.holding = false;
    this.seg = null; // the caller's current speech while the bot is audible: { start, last, peak, noted }
    this.bargedIn = false; // the caller cut in: until the next answer, the caller reaches Gemini at once
    // cut in while Gemini was still sending that answer: the rest of it is dropped until its turn ends
    this.droppingCutTurn = false;
    this.languageCuts = 0; // answers cut because they weren't in Hebrew (botNotHebrew)
    this.prose = []; // the instructions given since the caller last spoke (instructionProse): never read out
    this.echoChecked = false; // this answer's start was compared with them
    this.echoCuts = 0;
    this.genTurn = ''; // what Gemini made of its current turn, played or not (a cut question still asked it)
    this.gateNext = false; // the next answer follows a tool's: its voice waits for its first word (GATE_MAX_MS)
    this.gate = null; // { frames, at }: that voice, held
    this.confirmingTime = false; // a callback time was said back (confirm_time): no hang-up before the caller answers
    this.tailCut = false; // this answer went on after a question that waits (_stopAfterQuestion): the rest isn't played
    // links that went out on this call (linkKeys): asked again, the server doesn't send them twice - and the line
    // doesn't say "אני שולחת עכשיו את הקישור" again (6.12: the list, a "כן" then an "אוקיי" - said twice)
    this.sentLinks = new Set(); // answers cut because the caller's words came through longer than they spoke
    this.benefitSaid = false; // the caller heard the benefit (BENEFIT_SAID): a link may go
    this.benefitInPlay = false; // benefitSaid came from the answer playing now: cut before it, it wasn't heard
    this.moreDayHeard = false; // the caller heard the offer of another day (MORE_DAY_OFFERED)
    this.moreDayInPlay = false; // as benefitInPlay
    // link tool calls by link (linkKeys) -> { body, delivered }: Gemini cancelled the first (the caller spoke) and asked
    // again - the server said "already sent, don't repeat the sentence" and the bot made up its own (10.12 15:54, "לך")
    this.linkCalls = new Map();
    // what the line knows happened, for the reminder before the context is trimmed (_memoryNote)
    this.daysAgreed = ''; // from the bot's own "אז סיכמנו על …"
    this.askedPrivateOrCompany = false; // the bot said "פרטי או דרך החברה?"
    this.whoPaysHeld = false; // a link was held once for that question (WHO_PAYS_FIRST): never again in this call
    this.askedLinkOrRep = false; // the caller heard "קישור או נציג?" (ASKED_LINK_OR_REP)
    this.linkOrRepHeld = false; // a link was held once for it (LINK_OR_REP_FIRST): never again in this call
    this.endConfirmed = new Set(); // end_call reasons already checked with the caller (CONFIRM_END)
    this.daysChecked = new Set(); // days held once as never mentioned (daysFirst): not held again
    this.memoryNoteTokens = memoryNoteTokens;
    this.memoryArmed = true; // a reminder goes when the context nears the trim; again only after a trim
    this.wrapUpMs = wrapUpMs;
    this.wrappedUp = false;
    this.finalMs = finalMs;
    this.finalSaid = false;
    this.summarize = summarize; // (talk lines) => Promise<string[]> (talk-summary.js); null: the facts alone
    this.talk = []; // what the caller and the bot said, for the summary
    this.askedWhoPays = false; // the server asked "who pays?" once (send_purchase_link, not_answered): the next one sends
    this.pendingCue = null; // an answer was cut: once Gemini ends that turn, it gets this (_dropAnswer)
    this.geminiTurnOpen = false; // Gemini is sending an answer (its audio or words came, no turnComplete yet)
    this.audibleUntil = 0;
    this.callerTalkAt = 0;
    this.callerTalkMs = 0;
    this.agentTurnActive = false;
    this.turnText = '';
    this.leadText = '';
    this.waitingSince = 0; // a cue or tool result was sent and the bot hasn't started answering
    this.lastVoice = 0;
    this.lastAudioAt = 0; // last audio chunk from Gemini
    this.voicedRun = 0;
    this.quietSince = 0;
    this.silenceChecks = 0;
    // a tool answered with wait_s (send_catalog): the customer is looking at the study-day list - a quiet line until
    // then is no silence (no "are you there?", no hang-up)
    this.lookingUntil = 0;
    this.hangupState = null; // no answer on the line: { at, spokeAt }
    this.ending = null; // after end_call: { voicemail, mute, at, replyAudio, quietSince }
    // A whole bot turn ended since the caller last spoke: the caller already heard the answer (e.g. the goodbye
    // before an end_call that the silence check prompted). Then the reply to the end_call result is not played:
    // in a test the model said the goodbye again. Words in the same turn as end_call (a filler) don't count.
    this.answeredSinceLead = false;
    this.saidSinceLead = ''; // the bot's words since the caller last spoke
    this.closing = null; // after a closing action: { spoke, doneAt, voiced, confirm }
    this.reconfirm = null; // the closing was cut / not heard: the time said back as a question at the caller's turn end
    this.callerVoiceAt = 0; // last time the caller really talked (100 ms of voice)
    this.turnHadAudio = false;
    this.opened = false;
    this.callerSpoke = false;
    this.agentSpoke = false;
    this.toolsPending = 0;
    this.cancelled = new Set();
    this.turns = []; // latency per turn, for /test/metrics
    this.botEndedAt = 0;
    this.leadVoicedFrames = 0;
    this.reply = null; // the caller's words since the bot last finished: { ms, first, last, cued } (NO_REPLY_CUE_MS)
    this.geminiActivityAt = 0; // Gemini's own "the caller started talking" (for the log)
    this.ended = false;
    this.rec = null; // recording: { lead: [], agent: [] }
    this.warming = null; // while the warm-up turn runs: { at, done }
    // the opening made by the warm-up: { frames (8 kHz), text, failed, dropped, played } (_playOpening)
    this.opening = null;
    this.preVoicedMs = 0; // how long the callee talked before the opening played
    this.preHeld = []; // what they said meanwhile (Gemini got silence)
    this.firstAnswerNoted = false;
    this.geminiHeard = false; // Gemini heard the caller (its transcript or its voice detection)
    this._wire();
  }

  /**
   * While the phone rings: one text turn in which Gemini reads the instructions and says the opening. Its audio is
   * kept and played the moment the callee answers (_playOpening); its tool calls are refused. Resolves with
   * { ms, said } (null: skipped, the call is already up).
   */
  warmUp() {
    if (this.rtp || this.ended || this.warming) return Promise.resolve(null);
    this.opening = { frames: [], text: '', failed: false, dropped: false, played: false };
    return new Promise((resolve) => {
      const at = performance.now();
      const timer = setTimeout(() => this._endWarmUp(), WARM_UP_MAX_MS);
      this.warming = {
        at,
        said: '', // what Gemini answered (never played): logged, to see its language
        done: () => {
          clearTimeout(timer);
          resolve({ ms: Math.round(performance.now() - at), said: this._warmSaid.trim() });
        },
      };
      this.live.sendText(CUES.warmUp);
    });
  }

  _endWarmUp() {
    const w = this.warming;
    this._warmSaid = w?.said ?? '';
    this.warming = null;
    const o = this.opening;
    if (o && !o.played) {
      // the opening is ready: Hebrew words and its audio (once it answered "OK" in English: never played)
      o.text = this._warmSaid.trim();
      if (!o.frames.length || !isHebrewOpening(o.text)) o.failed = true;
    }
    w?.done();
  }

  _openingUsable() {
    const o = this.opening;
    return !!o && !o.failed && !o.dropped && !o.played;
  }

  /**
   * The callee answered: the opening made while ringing plays now, Gemini doesn't make it after the "הלו". Gemini
   * already "said" it (its warm-up turn): the "הלו" said before it stays here, and Gemini hears what comes next.
   * If the warm-up is still sending it, the rest streams in as a normal answer.
   */
  _playOpening(now) {
    const o = this.opening;
    o.played = true;
    this.opened = true;
    this.inOpening = true; // OPENING_BARGE_MS while it plays
    this.preHeld = [];
    const when = this.callerSpoke
      ? `${Math.round(now - this.lastVoice)}ms after the callee's hello`
      : `${Math.round(now - this.startedAt)}ms after the answer (the callee said nothing)`;
    this.emit('line', { who: 'note', text: `opening made while ringing, played ${when}` });
    const streaming = !!this.warming;
    const said = streaming ? this.warming.said : o.text;
    if (streaming) this._endWarmUp();
    this.turnText = said;
    this.saidSinceLead += said;
    Object.assign(this, { agentSpoke: true, agentTurnActive: streaming, turnHadAudio: streaming, lastAudioAt: now, waitingSince: 0, bargedIn: false });
    for (const f of o.frames) this._play(f);
    o.frames = [];
    if (!streaming) {
      this.answeredSinceLead = true;
      this._logAgent(false);
    }
  }

  /** The opening made while ringing won't play (not ready, or the callee talked at length): as before it. */
  _dropOpening(why) {
    this.opening.dropped = true;
    this.opening.frames = [];
    this.emit('line', { who: 'note', text: `opening made while ringing not played: ${why}` });
  }

  /** Connects to Gemini (before the call is answered, so the bot is ready at once). */
  connect() {
    return this.live.connect();
  }

  /** The call is up: wire the audio. The bot waits for the callee's "הלו", or opens after a short silence. */
  start(rtp, { record = false } = {}) {
    this.rtp = rtp;
    if (record) this.rec = { lead: [], agent: [] };
    rtp.nextFrame = () => this._nextFrame();
    rtp.on('audio', (samples) => this._fromLead(samples));
    this.startedAt = this.quietSince = performance.now();
    this.openAt = this.startedAt + Math.max(0, this.openAfterSilenceMs);
    this._watchTimer = setInterval(() => this._watch(), 50);
    this.overlap?.stream.open();
    if (this.openAfterSilenceMs <= 0 && !this._openingUsable()) this._open();
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    clearInterval(this._watchTimer);
    this.denoiser?.destroy();
    this.overlap?.stream.close();
    this._logLead();
    this._logAgent(false);
    this.live.close();
  }

  /** The call's recording: left channel = the caller, right channel = the bot (8 kHz). */
  recording() {
    if (!this.rec) return null;
    const join = (frames) => {
      const out = new Int16Array(frames.reduce((n, f) => n + f.length, 0));
      let o = 0;
      for (const f of frames) out.set(f, (o += f.length) - f.length);
      return out;
    };
    const lead = join(this.rec.lead);
    const agent = join(this.rec.agent);
    const n = Math.max(lead.length, agent.length);
    const stereo = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) {
      stereo[2 * i] = lead[i] ?? 0;
      stereo[2 * i + 1] = agent[i] ?? 0;
    }
    return { samples: stereo, rate: PHONE_RATE, channels: 2 };
  }

  /* ---------------- Gemini ---------------- */

  _wire() {
    const a = this.live;
    a.on('audio', (buf) => {
      if (this.warming) {
        // the warm-up's reply is the opening: kept, played when the callee answers (_playOpening)
        if (this._openingUsable()) this.opening.frames.push(this.down.push(pcmView(buf)));
        return;
      }
      this.toolReply = null; // Gemini speaks: it answered the tool (played or not)
      this.leadReply = null; // and the caller
      this.awaitingReply = false;
      if (this.busyHold) this._busyHoldDone('the bot started answering'); // a sound held meanwhile: its words decide
      if (this.droppingCutTurn) return; // the rest of the answer the caller cut
      if (this._quietAfterFixed()) return; // the line asked the question itself: Gemini's own words aren't played
      if (this.tailCut) return; // after a question that waits (_stopAfterQuestion)
      if (this.ended || this.ending?.voicemail || this.ending?.mute) return; // voicemail: the bot says nothing
      if (this._afterGoodbye()) return;
      const now = performance.now();
      if (this.ending) this.ending.replyAudio = true;
      this.turnHadAudio = true;
      // The bot answers what it understood. Its answer is never cut for how the caller's words were transcribed: the
      // transcript is a separate, much weaker listener (13.12: "באופן פרטי" came through as "No, I'm fine, thank you"
      // while the bot itself heard "לא, באופן פרטי"), and cutting on it left the caller in silence, asked to repeat
      // what the bot had understood (11:25: 8 s, "סליחה, לא שמעתי"). Unclear, the bot asks to repeat by itself.
      if (!this.agentTurnActive) {
        this._logLead(); // the bot starts answering: what the caller said so far goes to the transcript
        this.bargedIn = false; // a new answer: a short word doesn't cut it again
      }
      this._answerStarts();
      this.agentTurnActive = true;
      this.geminiTurnOpen = true;
      this.agentSpoke = true;
      this.waitingSince = 0;
      this.lastAudioAt = now;
      if (this.hangupState && !this.hangupState.spokeAt) this.hangupState.spokeAt = now;
      this._playGated(this.down.push(pcmView(buf)), now);
    });
    a.on('outputTranscript', (text) => {
      if (this.warming) {
        this.warming.said += text; // not the transcript: only the call log, to check its language
        return;
      }
      this.genTurn += text;
      if (this.droppingCutTurn || this.tailCut || this._quietAfterFixed()) return;
      // a reply that isn't played (voicemail, or the goodbye again after end_call) isn't written either: it showed
      // the closing sentence twice in the transcript although the caller heard it once
      if (this.ending?.voicemail || this.ending?.mute) return;
      if (this._afterGoodbye()) return;
      this.geminiTurnOpen = true;
      this._answerStarts();
      this.turnText += text;
      this.saidSinceLead += text;
      if (!this.benefitSaid && BENEFIT_SAID.test(this.turnText)) this.benefitSaid = this.benefitInPlay = true;
      if (!this.moreDayHeard && MORE_DAY_OFFERED.test(this.turnText)) this.moreDayHeard = this.moreDayInPlay = true;
      this.playText += text; // kept after turnComplete: the answer may still be playing when the caller cuts in
      if (this.languageCuts < MAX_LANGUAGE_CUTS && botNotHebrew(this.turnText)) this._cutForLanguage();
      else if (this.echoCuts < MAX_ECHO_CUTS && !this.echoChecked && saysLabel(this.turnText)) {
        this.echoChecked = true;
        this.echoCuts++;
        this._dropAnswer(CUES.readInstructions, `the bot read an instruction's label out, cut: «${this.turnText.trim().slice(0, 80)}»`);
      } else if (!this.echoChecked && plainHe(this.turnText).length >= ECHO_CHARS) {
        this.echoChecked = true;
        if (this.echoCuts < MAX_ECHO_CUTS && readsInstructions(this.turnText, this.prose)) {
          this.echoCuts++;
          this._dropAnswer(CUES.readInstructions, `the bot read its instructions out, cut: «${this.turnText.trim().slice(0, 80)}»`);
        }
      }
      this._stopAfterQuestion();
      this._gateCheck(performance.now());
    });
    a.on('inputTranscript', (text) => {
      this.leadText += text;
      if (text.trim()) {
        this.geminiHeard = true; // it has the caller's words: it answers them (no opening cue)
        this.callerSpoke = true;
        this._leadSpoke();
      }
    });
    a.on('voiceActivity', (va) => {
      if (va?.type === 'ACTIVITY_START') {
        this.geminiActivityAt = performance.now();
        this.geminiHeard = true;
        this.callerSpoke = true;
        this._leadSpoke();
      }
    });
    a.on('interrupted', () => {
      if (this.warming) return this._endWarmUp(); // the callee answered and spoke: the warm-up is over
      this.droppingCutTurn = false; // Gemini dropped the cut answer itself
      if (this.toolReply) this.emit('line', { who: 'note', text: `Gemini stopped (the caller's turn) before it answered the tool, ${Math.round(performance.now() - this.toolReply.at)}ms after the answer` });
      this.genTurn = '';
      this.tailCut = false;
      this.pendingCue = null; // the caller talks: it answers them (a bad answer is cut again)
      this.geminiTurnOpen = false;
      // The caller cut in: stop playing at once
      this._flush();
      this.agentTurnActive = false;
      this.turnHadAudio = false;
      this.answerDone = true;
      this._logAgent(true);
    });
    a.on('turnComplete', () => {
      if (this.warming) return this._endWarmUp();
      // Gemini ended a turn without a word while it owes the tool's answer: it won't speak by itself (_answerTool)
      const silentAfterTool = !!this.toolReply && !this.turnHadAudio && !this.droppingCutTurn;
      // the same after the caller's sentence (16.12 08:01, 08:20: "רגע, שנייה… תשלחי לי את התוכנית" - 8 s of silence
      // until "הלו?", then it sent): no word and no tool from it
      const silentAfterLead = !!this.leadReply && !this.turnHadAudio && !this.droppingCutTurn;
      this.genTurn = '';
      this.tailCut = false;
      this._openGate(); // a short answer: all of it is in
      this.turnCompletedAt = performance.now();
      this.geminiTurnOpen = false;
      if (this.droppingCutTurn) {
        // the end of the answer the caller cut: nothing of it was played, nothing to log
        this.droppingCutTurn = false;
        this.agentTurnActive = false;
        this.turnHadAudio = false;
        this.turnText = '';
        if (this.pendingCue) {
          const cue = this.pendingCue;
          this.pendingCue = null;
          this._cue(cue);
        }
        return;
      }
      this.agentTurnActive = false;
      if (this.turnHadAudio) this.answeredSinceLead = true;
      // Rule 2: the line hangs up only once the bot said goodbye ("…יום נעים, להתראות." ends every closing sentence),
      // after a closing action or without one (R2: it said it 4 times - the silence checks asked again). A closing
      // action alone never drops the call: the bot booked a callback nobody asked for, went on talking about the
      // study day, and the line hung up mid-call (9.12, 22:41).
      // the answer to a question asked after the goodbye: the line drops after it, goodbye or not
      if (this.turnHadAudio && this.closing?.reopened && !this.closing.spoke) this.closing.spoke = true;
      // the closing sentence of a closing action played, but its transcript lost the goodbye at its end: still said -
      // the caller's "כן כן" got a second goodbye (17.12 23:56). The time was agreed before it (confirm_time).
      if (this.turnHadAudio && !this.ending && !this.confirmingTime && this.closing?.say && !this.closing.spoke && !this.closing.reopened && saysClosing(this.turnText, this.closing.say)) {
        this.closing = { ...this.closing, spoke: true };
      }
      if (this.turnHadAudio && !this.ending && !this.confirmingTime && this.turnText.includes(GOODBYE_WORD) && !this.closing?.spoke) {
        if (!this.closing) this.emit('line', { who: 'note', text: 'goodbye said without end_call: hanging up when the line is quiet' });
        this.closing = { ...(this.closing ?? { doneAt: 0, voiced: 0 }), spoke: true };
      }
      // It said the link is on its way, but never called the tool: nothing went (26.11, "שולחת לך קישור עכשיו...
      // משהו נוסף?"). It is told so, once, and calls it now.
      // Not when it ends asking whether to send it ("…קישור מאובטח שאני שולחת בוואטסאפ. אפשר לשלוח לך את הקישור?"): it
      // waits for the answer - the nudge made it send before the customer answered (26.11, 18:01).
      if (this.turnHadAudio && !this.linkToolCalled && !this.linkNudged && saysLinkSent(this.turnText) && !asksToSendLink(this.turnText)) {
        this.linkNudged = true;
        this.emit('line', { who: 'note', text: 'the bot said it sends the link but called no tool: told to send it' });
        this.notify(CUES.linkNotSent);
      }
      this.turnHadAudio = false;
      this.answerDone = true; // it may still be playing; the next words are a new answer
      this._logAgent(false);
      if (silentAfterTool) this._answerTool();
      else if (silentAfterLead) this._answerLead();
    });
    // the turnComplete gemini-live.js holds after a tool call (the call's own turn end): only logged, never acted on -
    // it may come before Gemini's answer to the tool, which then follows
    a.on('turnHeld', () => {
      if (this.toolReply) this.emit('line', { who: 'note', text: `Gemini closed the tool call's turn ${Math.round(performance.now() - this.toolReply.at)}ms after the tool's answer` });
    });
    a.on('toolCall', (calls) => this._onToolCall(calls));
    a.on('usage', (md) => {
      this.usage.add(md);
      this._watchContext(md);
    });
    a.on('toolCancel', (ids) => ids.forEach((id) => this.cancelled.add(id)));
    a.on('goAway', (timeLeft) => this.emit('line', { who: 'note', text: `Gemini goAway (${timeLeft ?? '?'})` }));
    a.on('close', ({ code, reason }) => {
      if (this.ended) return;
      this.emit('line', { who: 'note', text: `Gemini closed the connection (${code}${reason ? `: ${reason}` : ''})` });
      this._hangup('gemini-closed');
    });
    a.on('error', (err) => this.emit('line', { who: 'note', text: `Gemini error: ${err.message}` }));
  }

  /** The tools run on the tools server (validation, logging, answers); the result goes back to the model. */
  async _onToolCall(calls) {
    if (calls.some((fc) => SENDS_LINK.has(fc.name))) this.linkToolCalled = true;
    if (this.warming) {
      // nothing happens before the callee answers: the tools server never hears of it (and no opening came of it)
      if (this.opening) this.opening.failed = true;
      const output = JSON.stringify({ ok: false, error: 'not_started', message_he: 'השיחה עוד לא התחילה – לא להפעיל כלים.' });
      this.live.sendToolResponse(calls.map((fc) => ({ id: fc.id, name: fc.name, response: { output } })));
      return;
    }
    this.toolsPending++;
    this.toolCallAt = performance.now();
    this.leadReply = null; // it acts on what the caller said
    const asked = this.genTurn; // what it said in the breath of this call (the caller's words meanwhile don't change it)
    this._logAgent(false); // the words before the tool call come first in the transcript
    // Rule 1: no action while the caller is talking - it waits for them to finish; if they said more, nothing runs
    const acts = (fc) => ACTS_ON_CALLER.has(fc.name) && !(fc.name === 'end_call' && fc.args?.reason === 'voicemail');
    const saidMore = calls.some(acts) ? await this._untilCallerDone() : false;
    if (this.ended) {
      this.toolsPending--;
      return;
    }
    // No action is held for how the caller's words were transcribed: the bot acts on what it understood (13.12: a
    // private link it got right was held 5 times in 3 days as "«reparti»", "«Belfont, Bretagne»"). What guards a wrong
    // action is what the bot itself said: the who-pays question, the day's month, the benefit (below).
    // The bot's last words since the caller spoke end in a question: the caller hasn't answered it, so no link goes
    // (8.12 20:14: "...גם ליוני וגם לנובמבר?" and the links went 2 s later, with a "private" nobody said)
    // Also when the caller cut that question short: Gemini asked it and acted in the same breath, and the caller's
    // "מה?" over it isn't an answer (15.12 12:19: "…לינק או נציג? מה נוח יותר?" cut by "מה?", and the link went on the
    // "פרטי" said before it)
    const endsAsking = (t) => /\?\s*$/.test(t.replace(/\s+/g, ' ').trim());
    const awaitingAnswer =
      endsAsking(this.saidSinceLead) || endsAsking(asked) || endsAsking(this.genTurn) || ASKING_LINK_OR_REP.test(asked + this.genTurn);
    const early = (fc) => awaitingAnswer && waitsForAnswer(fc);
    // the purchase link goes only with the customer's "private", or when asked again without saying who pays (the server
    // asked once: who_pays_not_answered): no "sending" sentence for a call the tool will refuse
    const willSend = (fc) =>
      SENDS_LINK.has(fc.name) &&
      (fc.name !== 'send_purchase_link' || fc.args?.registration === 'private' || (fc.args?.registration === 'not_answered' && this.askedWhoPays)) &&
      !linkKeys(fc).every((k) => this.sentLinks.has(k) || this.linkCalls.has(k));
    const held = (fc) => (saidMore && acts(fc)) || this.cancelled.has(fc.id); // cancelled by Gemini meanwhile: never run
    const notVoicemail = (fc) => fc.name === 'end_call' && fc.args?.reason === 'voicemail' && this._callerAnswered() >= 2;
    // not when the bot already said its goodbye out loud ("…הוסר מהרשימה, להתראות"): the caller heard what it understood
    const saidGoodbye = this.answeredSinceLead || this.saidSinceLead.includes(GOODBYE_WORD) || !!this.closing?.spoke;
    const forConfirm = new Set(
      calls
        .filter((fc) => fc.name === 'end_call' && CONFIRM_END[fc.args?.reason] && !this.endConfirmed.has(fc.args.reason) && !saidGoodbye && !early(fc) && !held(fc))
        .map((fc) => fc.id),
    );
    const runs = (fc) => willSend(fc) && !early(fc) && !held(fc);
    const forWhoPays = new Set(calls.filter((fc) => runs(fc) && needsWhoPays(fc) && !this.askedPrivateOrCompany && !this.whoPaysHeld).map((fc) => fc.id));
    const forLinkOrRep = new Set(
      calls.filter((fc) => runs(fc) && !forWhoPays.has(fc.id) && needsLinkOrRep(fc) && !this.askedLinkOrRep && !this.linkOrRepHeld).map((fc) => fc.id),
    );
    const saidByBot = this.talk.filter((t) => t.who === 'agent').map((t) => t.text).join(' ');
    const forDays = new Map();
    for (const fc of calls) {
      if (!NEEDS_BENEFIT.has(fc.name) || !runs(fc) || forWhoPays.has(fc.id) || forLinkOrRep.has(fc.id)) continue;
      const unsaid = dayIds(fc).filter((d) => !this.daysChecked.has(d) && !monthSaid(d, saidByBot));
      if (unsaid.length) forDays.set(fc.id, unsaid);
    }
    if (calls.some((fc) => runs(fc) && !forWhoPays.has(fc.id) && !forLinkOrRep.has(fc.id) && !forDays.has(fc.id))) this._sayLinkSending();
    const responses = [];
    let endCall = null;
    let closing = false;
    let owes = false; // a tool's answer the bot must speak after (not a "wait for the caller")
    try {
      for (const fc of calls) {
        const args = fc.args ?? {};
        // what the bot understood the caller said (its own words in the call): the transcript is a weaker listener
        if (ACTS_ON_CALLER.has(fc.name)) this.emit('line', { who: 'note', text: args.customer_said ? `הבוט הבין: «${args.customer_said}»` : 'הבוט לא כתב מה הבין' });
        if (early(fc)) this.emit('line', { who: 'note', text: `${fc.name} not run: the bot asked a question and the caller hasn't answered yet` });
        if (held(fc) && !early(fc)) this.emit('line', { who: 'note', text: `${fc.name} not run: the caller went on talking meanwhile` });
        let body =
          fc.name === GENDER_TOOL.name ? this._setGender(args.gender)
          : early(fc) ? NOT_ANSWERED_YET
          : held(fc) ? SAID_MORE
          : notVoicemail(fc) ? NOT_VOICEMAIL
          : forWhoPays.has(fc.id) ? WHO_PAYS_FIRST
          : forLinkOrRep.has(fc.id) ? LINK_OR_REP_FIRST
          : forDays.has(fc.id) ? daysFirst(fc, forDays.get(fc.id))
          : forConfirm.has(fc.id) ? confirmEnd(args.reason)
          : await this._runTool(fc, await this._withExactWords(fc, args));
        const result = body.status ?? (body.ok ? 'ok' : body.error);
        if (body.status === 'ask_another_day') body = this._sayAnotherDay(body);
        this.emit('line', { who: 'tool', text: `${fc.name}(${JSON.stringify(args)}) → ${result}` });
        // The link went out even if Gemini dropped the call meanwhile (the caller spoke during Texter's 6 s): kept, so
        // its second call for the same link gets no "sending" sentence again (9.12 19:28: said twice)
        if (SENDS_LINK.has(fc.name) && body.ok && (['sent', 'already_sent'].includes(body.status) || body.form_sent)) linkKeys(fc).forEach((k) => this.sentLinks.add(k));
        if (body.error === 'who_pays_not_answered') this.askedWhoPays = true;
        if (body.error === 'who_pays_not_asked') {
          this.whoPaysHeld = true;
          this.emit('line', { who: 'note', text: `${fc.name} not run: "פרטי או דרך החברה?" wasn't asked yet - the bot asks it first` });
        }
        if (body.status === 'check_time') this.emit('line', { who: 'note', text: `${fc.name}: not booked yet - the time the bot heard (${body.when_he}) is checked against the caller's exact words: it calls again` });
        if (body.status === 'confirm_time') {
          this.confirmingTime = true;
          this.emit('line', { who: 'note', text: `${fc.name}: the time is said back first - the line stays up until the caller answers` });
        }
        if (body.error === 'link_or_rep_not_asked') {
          this.linkOrRepHeld = true;
          this.emit('line', { who: 'note', text: `${fc.name} not run: "קישור או נציג?" wasn't asked yet - the bot asks it first` });
        }
        if (body.error === 'day_not_mentioned') {
          forDays.get(fc.id).forEach((d) => this.daysChecked.add(d));
          this.emit('line', { who: 'note', text: `${fc.name} not run: ${forDays.get(fc.id).join(', ')} never came up in the call - the bot checks with the caller` });
        }
        if (body.error === 'not_voicemail') this.emit('line', { who: 'note', text: 'end_call (voicemail) not run: the caller already answered the bot - the line waits for them' });
        if (body.error === 'confirm_first') {
          this.endConfirmed.add(args.reason);
          this.emit('line', { who: 'note', text: `end_call (${args.reason}) not run yet: the bot checks it with the caller once` });
        }
        if (this.cancelled.has(fc.id)) {
          this.emit('line', { who: 'note', text: `${fc.name}: Gemini cancelled the call meanwhile (the caller spoke) - its answer isn't sent` });
          continue;
        }
        // As LiveKit sends it (livekit/plugins/google/utils.py): the JSON text under "output"
        const forBot = labelled(this.genderReminder && body && typeof body === 'object' ? { ...body, customer_gender_he: this.genderReminder } : body);
        responses.push({ id: fc.id, name: fc.name, response: { output: JSON.stringify(forBot) } });
        if (!QUIET_OK.has(body.error ?? body.status)) owes = true;
        for (const v of [forBot?.message_he, forBot?.customer_gender_he]) if (typeof v === 'string') this.prose.push(instructionProse(v));
        if (SENDS_LINK.has(fc.name)) this._linkDelivered(fc, body);
        if (fc.name === 'end_call' && body.ok) endCall = { voicemail: args.reason === 'voicemail' };
        if (body.ok && body.closing) closing = { confirm: body.confirm_he ?? null, say: typeof body.say_he === 'string' ? body.say_he : null };
        if (body.ok && body.wait_s > 0) {
          this.lookingUntil = performance.now() + Math.min(body.wait_s, 180) * 1000;
          this.emit('line', { who: 'note', text: `the customer may look in silence for ${body.wait_s}s` });
        }
      }
    } finally {
      this.toolsPending--;
    }
    if (this.ended) return;
    this.live.sendToolResponse(responses);
    this.genTurn = ''; // its next words are an answer to the tool's
    if (responses.length) this.gateNext = true;
    this.waitingSince = this.toolAnsweredAt = performance.now();
    // the bot owes an answer to it (not to end_call: the line hangs up)
    this.toolReply = owes && !endCall ? { at: this.toolAnsweredAt, nudged: false, noted: false } : null;
    if (closing && !endCall) this.closing = { spoke: false, doneAt: 0, voiced: 0, confirm: closing.confirm, say: closing.say };
    if (endCall) {
      const saidGoodbye = this.answeredSinceLead || this.saidSinceLead.includes(GOODBYE_WORD) || !!this.closing?.spoke;
      const mute = !endCall.voicemail && saidGoodbye;
      this.ending = { ...endCall, mute, at: performance.now(), replyAudio: false, quietSince: 0 };
      if (endCall.voicemail) this._flush();
      if (mute) this.emit('line', { who: 'note', text: 'end_call after a full answer: its reply is not played' });
    }
  }

  /** The caller's turns so far (one still being said counts). */
  _callerTurns() {
    return this.talk.filter((t) => t.who === 'lead').length + (this.leadText.trim() ? 1 : 0);
  }

  /** How many times the caller spoke after the bot did. */
  _callerAnswered() {
    let n = 0;
    for (let i = 1; i < this.talk.length; i++) if (this.talk[i].who === 'lead' && this.talk[i - 1].who === 'agent') n++;
    if (this.leadText.trim() && this.talk.at(-1)?.who === 'agent') n++; // not in the transcript yet
    return n;
  }

  /**
   * A tool call on the tools server. A link asked again before Gemini got the first call's answer (it was cancelled,
   * or still running) gets that answer: the bot says its fixed sentence, once - the link goes once either way.
   */
  _runTool(fc, args) {
    if (!SENDS_LINK.has(fc.name)) return this.tools.callTool(fc.name, args);
    const keys = linkKeys(fc);
    const first = keys.length ? this.linkCalls.get(keys[0]) : null;
    if (first && !first.delivered && keys.every((k) => this.linkCalls.get(k) === first)) {
      this.emit('line', { who: 'note', text: `${fc.name} asked again before Gemini got the first call's answer: that answer is given` });
      return first.body;
    }
    const entry = { body: this.tools.callTool(fc.name, args), delivered: false };
    keys.forEach((k) => this.linkCalls.set(k, entry));
    return entry.body;
  }

  /**
   * A callback time: what the caller said since the bot's last answer, transcribed by ElevenLabs, goes with the call
   * (exact_words) - the server checks the time the bot heard against it. No transcription in time: as the bot heard it.
   */
  async _withExactWords(fc, args) {
    if (!TIME_TOOLS.has(fc.name) || (args.requested_time === undefined && args.in_minutes === undefined)) return args;
    const text = await this._exactWords();
    if (!text) return args;
    return { ...args, exact_words: text };
  }

  /** The caller's words since the bot's last answer, by ElevenLabs (Scribe); null if none or not in time. */
  async _exactWords() {
    const stream = this.overlap?.stream;
    if (!stream?.ready || !this.heardSamples) {
      this.emit('line', { who: 'note', text: `callback time: no exact words (${stream?.ready ? 'nothing heard since the bot spoke' : 'no transcription on this call'}) - as the bot heard it` });
      return null;
    }
    // called again for the same words (after the server's check): the same transcript
    if (this.exactCache?.heard === this.heard && this.exactCache.samples === this.heardSamples) return this.exactCache.text;
    const started = performance.now();
    const ms = Math.round((this.heardSamples / PHONE_RATE) * 1000);
    stream.begin();
    for (const pcm of this.heard) for (let i = 0; i < pcm.length; i += FRAME_SAMPLES) stream.audio(pcm.subarray(i, i + FRAME_SAMPLES));
    const text = await stream.finish(EXACT_WORDS_MS);
    const took = Math.round(performance.now() - started);
    this.emit('line', {
      who: 'note',
      text: text ? `callback time: the caller's exact words (ElevenLabs, ${ms}ms of voice, ${took}ms): «${text}»` : `callback time: no words from ElevenLabs (${text === '' ? 'none heard' : 'not in time'}, ${took}ms) - as the bot heard it`,
    });
    this.exactCache = { heard: this.heard, samples: this.heardSamples, text: text || null };
    return text || null;
  }

  /** Gemini got a link call's answer: a later call for that link goes to the server (it says "already sent"). */
  _linkDelivered(fc, body) {
    for (const k of linkKeys(fc)) {
      if (body.ok) this.linkCalls.get(k) && (this.linkCalls.get(k).delivered = true);
      else this.linkCalls.delete(k); // not sent: asked again, it is tried again
    }
  }

  /** set_customer_gender: that gender's rules from now on, once per call (no back and forth). */
  _setGender(g) {
    const r = this.genderRules?.[g];
    if (!r) return { ok: false, error: 'unknown_gender', message_he: 'רק male או female.' };
    // unknown from the name: neutral to the end (Guy, 16.12: "מה קרה?" heard as a man's words made "עדן" a man)
    if (!GENDER_HE[this.gender]) return { ok: false, error: 'gender_stays_neutral', message_he: 'המגדר לא ידוע מהשם: להמשיך בלשון ניטרלית עד סוף השיחה.' };
    if (this.genderSet || g === this.gender) return { ok: true, status: 'already_set', message_he: 'המגדר כבר נקבע בשיחה הזו – להמשיך לפנות לפיו.' };
    // known from the name: one word heard in the other gender isn't enough - a word in noise can be misheard (15.12
    // 09:36: "ענת" got the male rules on a garbled "אני לא מצטרף"). The caller saying it again, in a later turn, is.
    const turn = this._callerTurns();
    if (GENDER_HE[this.gender] && !(this.genderDoubt?.g === g && turn > this.genderDoubt.turn)) {
      if (!this.genderDoubt || this.genderDoubt.g !== g) this.genderDoubt = { g, turn };
      this.emit('line', { who: 'note', text: `the caller seemed to speak of themselves as ${g}, unlike the name: not changed yet` });
      return {
        ok: false,
        error: 'gender_not_sure',
        message_he:
          `לא הוחלף: הלקוח רשום כ${GENDER_HE[this.gender]} לפי השם, ומילה אחת ברעש יכולה להישמע לא נכון. להמשיך לפנות כמו קודם. ` +
          `רק אם בתור אחר הלקוח שוב מדבר על עצמו כ${GENDER_HE[g]} – לקרוא שוב.`,
      };
    }
    this.gender = g;
    this.genderSet = true;
    this.genderReminder = r.reminder;
    this.emit('line', { who: 'note', text: `the caller spoke of themselves as ${g}: the bot got that gender's rules` });
    return {
      ok: true,
      status: 'set',
      message_he: `מעכשיו ועד סוף השיחה – לפנות ללקוח רק לפי הכללים האלה, במקום הקודמים. להמשיך מאיפה שהפסקת, בלי להתנצל ובלי לומר שהחלפת:\n${r.rules}`,
    };
  }

  /**
   * Rule 1: the bot called an action while the caller is talking (it heard their first words). Waits until they are
   * quiet (QUIET_MS) or TALK_WAIT_MAX_MS; true if they said more meanwhile (SAID_MORE_MS of voice, or still talking).
   */
  async _untilCallerDone() {
    const started = performance.now();
    if (started - this.callerTalkAt >= TALKING_MS) return false;
    const before = this.callerTalkMs;
    while (!this.ended) {
      const now = performance.now();
      if (now - this.callerTalkAt >= QUIET_MS) break;
      if (now - started >= TALK_WAIT_MAX_MS) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    const more = this.callerTalkMs - before >= SAID_MORE_MS;
    this.emit('line', { who: 'note', text: `an action while the caller talked: waited ${Math.round(performance.now() - started)}ms${more ? ', they said more' : ''}` });
    return more;
  }

  /**
   * The link is being sent (send_purchase_link, ~3 s): the line plays the fixed "אני שולחת עכשיו את הקישור
   * בוואטסאפ, רק רגע." in the bot's voice, so the caller isn't left in silence and the model says nothing of its own
   * (it said the sentence twice and didn't send, 26.11). Not if the bot already said it is sending (then it was told
   * to call the tool after saying so).
   */
  _sayLinkSending() {
    if (saysLinkSent(this.saidSinceLead)) {
      this.emit('line', { who: 'note', text: 'the bot already said it sends the link: no fixed sentence' });
      return;
    }
    const audio = this.linkSending();
    if (!audio?.length) {
      this.emit('line', { who: 'note', text: 'the fixed "sending" sentence is not ready: the caller waits for the tool in silence' });
      return;
    }
    this._answerStarts();
    this.playText += SAY_LINK_SENDING;
    this.saidSinceLead += SAY_LINK_SENDING;
    this.agentSpoke = true;
    this.lastAudioAt = performance.now();
    for (let i = 0; i < audio.length; i += FRAME_SAMPLES) this._play(audio.subarray(i, i + FRAME_SAMPLES));
    this.emit('line', { who: 'agent', text: SAY_LINK_SENDING });
  }

  /**
   * A rep asked for today (ask_another_day): the line says the fixed "נציג חוזר רק מיום העסקים הבא. מתי נוח שיחזור –
   * מחר, או ביום אחר?" at once - Gemini sat 18 s on it (16.12 15:53) - and Gemini only waits for the answer. Not ready:
   * Gemini says it, as the server asked.
   */
  _sayAnotherDay(body) {
    const audio = this.anotherDay();
    if (!audio?.length) {
      this.emit('line', { who: 'note', text: 'the fixed "next business day" sentence is not ready: the bot says it' });
      return body;
    }
    this._answerStarts();
    this.playText += SAY_ANOTHER_DAY;
    this.saidSinceLead += SAY_ANOTHER_DAY;
    this.agentSpoke = true;
    this.lastAudioAt = performance.now();
    for (let i = 0; i < audio.length; i += FRAME_SAMPLES) this._play(audio.subarray(i, i + FRAME_SAMPLES));
    this.emit('line', { who: 'agent', text: SAY_ANOTHER_DAY });
    // Gemini said it again right after (16.12 16:18): until the caller answers (or a while after it), not played
    this.quietAfterFixed = { until: performance.now() + (audio.length / PHONE_RATE) * 1000 + QUIET_AFTER_FIXED_MS, noted: false };
    return {
      ok: true,
      status: 'asked_another_day',
      message_he:
        `עוד לא נרשם. המשפט כבר נאמר ללקוח בקול: «${SAY_ANOTHER_DAY}». לא לומר כלום עכשיו – לחכות לתשובה שלו, ` +
        'ואז לקרוא שוב עם המועד שאמר, או עם asap אם לא משנה לו.',
    };
  }

  /** Gemini's answer right after a question the line asked itself (_sayAnotherDay): dropped until the caller answers. */
  _quietAfterFixed() {
    const q = this.quietAfterFixed;
    if (!q) return false;
    if (performance.now() > q.until) {
      this.quietAfterFixed = null;
      return false;
    }
    if (!q.noted) {
      q.noted = true;
      this.emit('line', { who: 'note', text: "Gemini spoke after the line's own question: not played - it waits for the caller" });
    }
    return true;
  }

  /**
   * The closing sentence of a closing action played to its end, and the caller said something short ("תודה", "ביי"):
   * Gemini's reply to it is not played and the line drops as usual. It asked "יש משהו נוסף שאוכל לעזור בו?" after
   * "יום נעים, להתראות." (26.11, 18:02).
   */
  /** The booked time's closing sentence wasn't heard: no hang-up, the time is said back at the caller's turn end. */
  _closingNotHeard(why) {
    const confirm = this.closing?.confirm;
    if (!confirm) return;
    this.closing = null;
    this.reconfirm = confirm;
    this.emit('line', { who: 'note', text: `${why}: no hang-up - the time is said back as a question` });
  }

  /** Sends the time said back (reconfirm) once the caller's turn is over. */
  _sendReconfirm() {
    if (!this.reconfirm || this.inTurn) return;
    const confirm = this.reconfirm;
    this.reconfirm = null;
    this.confirmingTime = true; // no hang-up on its goodbye words before the caller answers
    this._cue(reconfirmCue(confirm));
  }

  _afterGoodbye() {
    if (!this.closing?.doneAt) return false;
    if (!this.closing.muteNoted) {
      this.closing.muteNoted = true;
      this.emit('line', { who: 'note', text: "after the goodbye: the bot's reply to a short word is not played" });
    }
    return true;
  }

  _open() {
    this.opened = true;
    this.inOpening = !this.agentSpoke; // its answer to this cue is the opening (OPENING_BARGE_MS)
    this._cue(CUES.open);
  }

  /**
   * Gemini ended its turn without a word after a tool's answer (15.12 20:08: "רק לוודא…" came 5 s late, after the
   * caller's "הלו"; 20:11: 9 s and the caller hung up). Its turn is over, so a cue can't meet an answer on its way:
   * told once per tool answer to answer the caller. Not while the caller talks - it answers them then.
   */
  _answerTool() {
    const t = this.toolReply;
    if (!t || t.nudged || this.ended || this.ending || this.hangupState || this.toolsPending > 0 || this.closing?.spoke) return;
    const ms = Math.round(performance.now() - t.at);
    if (this.inTurn) {
      this.emit('line', { who: 'note', text: `Gemini ended its turn without a word ${ms}ms after the tool's answer - the caller is talking: no cue` });
      return;
    }
    t.nudged = true;
    this.emit('line', { who: 'note', text: `Gemini ended its turn without a word ${ms}ms after the tool's answer: told to answer the caller` });
    this._cue(CUES.answerTool);
  }

  /**
   * Gemini ended its turn without a word, and without a tool, after the caller's sentence: told once to answer it.
   * Like _answerTool, only once its turn is over. Not while the caller talks, nor around the goodbye.
   */
  _answerLead(what = 'ended its turn without a word') {
    const l = this.leadReply;
    if (!l || l.nudged || this.ended || this.ending || this.hangupState || this.closing || this.toolsPending > 0 || !this.opened || this._afterGoodbye()) return;
    const ms = Math.round(performance.now() - l.at);
    if (this.inTurn) {
      this.emit('line', { who: 'note', text: `Gemini ${what} ${ms}ms after the caller's sentence (${Math.round(l.span)}ms) - the caller is talking again: no cue` });
      return;
    }
    l.nudged = true;
    if (this.reply) this.reply.cued = true; // the reply check doesn't cue it again
    this.emit('line', { who: 'note', text: `Gemini ${what} ${ms}ms after the caller's sentence (${Math.round(l.span)}ms): told to answer it` });
    this._cue(CUES.lookReply);
  }

  /**
   * An update from the server for the bot, e.g. "the WhatsApp link went out - say the goodbye". It waits until the
   * bot isn't answering: after a tool, until the bot's answer to it ended (it was saying "אני שולחת לך עכשיו…") -
   * text sent mid-answer would cut it off. A bot that says nothing after the tool gets it after 4 s anyway.
   */
  notify(text) {
    if (this.ended) return;
    this.pendingNotes.push(text);
    this._flushNotes(performance.now());
  }

  _flushNotes(now) {
    if (!this.pendingNotes.length || this.ended) return;
    if (this.agentTurnActive || this.toolsPending > 0) return;
    const answeredTool = this.turnCompletedAt > this.toolAnsweredAt || now - this.toolAnsweredAt > NOTE_AFTER_TOOL_MS;
    if (!answeredTool) return;
    const note = this.pendingNotes.shift();
    this.emit('line', { who: 'note', text: `server update for the bot: ${note.slice(0, 80)}` });
    this._cue(note);
  }

  /** Each turn's usage: the context nears the trim -> one reminder of what happened (again only after a trim). */
  _watchContext(md) {
    const billed = Number(md?.promptTokenCount) || 0;
    if (!billed) return;
    // A turn with a tool call is two generations or more (the call, then the answer to its result), and its usage is
    // their sum: the whole context counted twice or three times (16.12 16:35: 18,361 -> 37,642, text and audio both
    // doubled). The context itself grows a few hundred tokens a turn, so N times the last one is N generations.
    const last = this.contextTokens;
    const gens = last && billed > last * 1.5 ? Math.round(billed / last) : 1;
    const tokens = Math.round(billed / gens);
    if (tokens !== last) {
      const parts = (Array.isArray(md.promptTokensDetails) ? md.promptTokensDetails : []).map((d) => `${String(d?.modality ?? '?').toLowerCase()} ${d?.tokenCount ?? 0}`);
      const sum = gens > 1 ? `; billed ${billed} for ${gens} generations` : '';
      this.emit('line', { who: 'note', text: `context: ${tokens} tokens${parts.length ? ` (${parts.join(', ')})` : ''}, ${tokens >= last ? '+' : ''}${tokens - last}${sum}` });
      this.contextTokens = tokens;
    }
    // trimmed (to CONTEXT_TARGET_TOKENS: 48,000 < 0.9 x 55,000), or still far: armed again
    if (tokens < this.memoryNoteTokens * 0.9) this.memoryArmed = true;
    if (!this.memoryArmed || tokens < this.memoryNoteTokens || this.ended) return;
    this.memoryArmed = false;
    this.emit('line', { who: 'note', text: `the context is near the trim (${tokens} tokens): the bot gets a summary of the call so far` });
    const facts = this._memoryNote();
    if (!this.summarize) return this.notify(facts([]));
    Promise.resolve()
      .then(() => this.summarize(this.talk.slice()))
      .then(
        (items) => this.notify(facts(items)),
        (err) => {
          this.emit('line', { who: 'note', text: `the call summary failed (${err?.message ?? err}): the line's facts alone` });
          this.notify(facts([]));
        },
      );
  }

  /** What already happened on this call, as the line knows it (never from the bot's memory) - plus the summary. */
  _memoryNote() {
    const f = ['הפתיחה כבר נאמרה – לא לפתוח מחדש ולא להציג את עצמך שוב'];
    if (GENDER_HE[this.gender]) f.push(`הלקוח: ${GENDER_HE[this.gender]} – לפנות לפי זה`);
    if (this.sentLinks.has('catalog')) f.push('רשימת ימי העיון נשלחה בוואטסאפ');
    // the days from the bot's own last "אז סיכמנו על…": only without a summary - a cut sentence leaves it behind
    // (11.12, מיכל: "…בפברואר, ויום…" cut, the summary had both days)
    const days = this.daysAgreed;
    if (this.benefitSaid) f.push('ההטבה של 500 ש"ח כבר נאמרה');
    if (this.askedPrivateOrCompany) f.push('כבר נשאלה השאלה "פרטי או דרך החברה?"');
    if (this.askedLinkOrRep) f.push('כבר נשאלה השאלה "קישור או נציג?"');
    const linked = [...this.sentLinks].filter((k) => k.startsWith('day:')).map((k) => k.slice(4));
    if (linked.length) f.push(`נשלח קישור רכישה ל: ${linked.join(', ')}`);
    if (this.sentLinks.has('company')) f.push('נשלח טופס רישום לחברות');
    return (items) =>
      `(הודעת מערכת: סיכום – מה שכבר קרה בשיחה הזו: ${[...f, ...(days && !items.length ? [`סוכם על: ${days}`] : [])].join('. ')}.` +
      (items.length ? `\nמהשיחה עד עכשיו:\n${items.map((i) => `- ${i}`).join('\n')}\n` : ' ') +
      'להמשיך מאותה נקודה, בלי לחזור על מה שכבר נאמר ובלי לשאול שוב. לא לומר ללקוח שקיבלת סיכום.)';
  }

  _cue(text) {
    this.prose.push(instructionProse(text));
    this.waitingSince = this.quietSince = performance.now();
    this.live.sendText(text);
  }

  _leadSpoke() {
    this.prose = [];
    this.confirmingTime = false; // the caller answered it
    this.gateNext = false; // the bot answers the caller now, not a tool
    this.answeredSinceLead = false;
    this.saidSinceLead = '';
    this.quietSince = performance.now();
    this.silenceChecks = 0;
    this.hangupState = null;
    this.waitingSince = 0;
  }

  /* ---------------- Audio ---------------- */

  /** 20 ms of the caller: sent to Gemini (40 ms per message), or held aside while the bot is audible. */
  _fromLead(samples) {
    if (this.ended) return;
    const now = performance.now();
    const level = rms(samples);
    // the noise filter: a person talking (not cars / a plane), and the audio Gemini gets without the noise
    const clean = this.denoiser?.process(samples);
    const voiced = level > VOICE_RMS && (!clean || clean.vad >= SPEECH_VAD);
    const heard = clean ? clean.samples : samples;
    // the caller's own level: their speech while the bot is silent (cutting in is measured against it)
    if (voiced && !(this.queued > 0 || now < this.audibleUntil)) {
      this.callerTalkAt = now; // the caller's own voice, not the bot's echo (an action waits for them: _untilCallerDone)
      this.callerTalkMs += 20;
      this.callerLevels.push(level);
      if (this.callerLevels.length > CALLER_LEVEL_FRAMES) this.callerLevels.shift();
    }
    if (this.queued > 0) {
      this.lineLevels.push(voiced ? level : 0); // a voice (the echo is one), not cars or wind
      if (this.lineLevels.length > ECHO_LEVEL_FRAMES) this.lineLevels.shift();
    }
    if (voiced) {
      this.lastVoice = now;
      this.leadVoicedFrames++;
      if (++this.voicedRun >= CALLER_SPOKE_FRAMES) {
        this.callerSpoke = true;
        this.answeredSinceLead = false;
        this.saidSinceLead = '';
        this.callerVoiceAt = now;
      }
    } else this.voicedRun = 0;
    this.rec?.lead.push(samples); // the recording keeps what the caller really sounded like
    this.rawRecent.push(samples);
    if (this.rawRecent.length > RAW_PREROLL_FRAMES) this.rawRecent.shift();
    // noise only (filtered to near silence) or a quiet line: Gemini gets clean silence, so it hears the end of speech
    const frame = (clean ? rms(heard) : level) < SILENCE_RMS ? new Int16Array(samples.length) : heard;
    // ...and the caller's exact words (_exactWords) are transcribed from the raw voice, not the filtered one: the
    // filter took the soft start of "אחת עשרה וחצי" - Gemini heard "תשע וחצי", ElevenLabs "12:30" (16.12 09:59)
    frame.raw = samples;

    if (!this.opened && this._openingUsable()) {
      // Before the opening made while ringing plays, Gemini hears silence: it already "said" the opening, so it must
      // not answer the "הלו" by itself. Talking at length isn't a "הלו" (a voicemail greeting, a question): Gemini
      // gets it all, as before this opening existed.
      // Only a voice as loud as the callee's own counts as them talking: Bluetooth earbuds' echo and voices around
      // made a "Hello" count as 1.5 s of talk (26.11, 17:52) and the opening was dropped.
      if (voiced && level >= this._bargeLevel()) {
        this.preVoicedMs += 20;
        this.preTalkAt = now;
      }
      this.preHeld.push(frame);
      if (this.preHeld.length > HOLD_MS / 20) this.preHeld.shift();
      if (this.preVoicedMs < LONG_HELLO_MS) {
        this._toAgent(new Int16Array(samples.length));
        return;
      }
      this._dropOpening(`the callee talked ${this.preVoicedMs}ms first`);
      this.held = this.preHeld;
      this.preHeld = [];
      this._releaseHeld();
      // Gemini made the opening while ringing, so it "said" it - but nobody heard it. Without this it went straight
      // on to "אני מתקשרת בהמשך…" without introducing itself (26.11, 17:52).
      this._cue(CUES.openingNotHeard);
      return;
    }

    const audible = this.queued > 0 || now < this.audibleUntil;
    if (audible && !this.bargedIn) {
      if (!this.holding) Object.assign(this, { holding: true, held: [], seg: null, ans: null });
      this.held.push(frame);
      if (this.held.length > (this._judging() ? HELD_MAX_MS : HOLD_MS) / 20) this.held.shift();
      // A possible answer to the bot's last words: a voice louder than the echo is enough - the bar for cutting the
      // bot off (as loud as the caller, against voices around) dropped a soft "כן" said as the bot ended, silently
      // (30.11: "כן", no reaction, "אני אומר שכן, כן")
      if (voiced && level >= this._answerLevel()) {
        const a = this.ans;
        if (!a || now - a.last > WORD_GAP_MS) this.ans = { start: now, last: now };
        else a.last = now;
      }
      // only speech about as loud as the caller's own cuts in: quieter voices around them don't
      const callerVoice = voiced && level >= this._bargeLevel();
      const long = this._leadTalking(now, callerVoice, level);
      if (this._judging()) {
        if (this._overlapFrame(now, samples, callerVoice, voiced, level)) {
          this._overlapStop(`caller talked ${Math.round(now - this.ov.start)}ms over the bot (${this._levels()}): bot stopped`);
          return;
        }
      } else if (long) {
        this.bargedIn = true;
        this.emit('line', { who: 'note', text: `caller talked ${this._segMs()}ms over the bot (${this._levels()}): bot stopped` });
        this._cutIn();
        this._releaseHeld(this.seg.start);
        Object.assign(this, { holding: false, held: [], seg: null, ans: null }); // sent: nothing left to judge
        return;
      }
      this._toAgent(new Int16Array(samples.length));
      this._turnEndIfQuiet(now);
      return;
    }
    if (this.later && this.holding) this._sendLater('the bot finished');
    if (this.holding && this.ov) {
      // The bot finished while the caller's words over it were still being judged: they reach the bot, which answers
      // them (or goes on after a plain "כן") - never dropped
      const o = this.ov;
      const ms = Math.round(o.last - o.start + 20);
      const note = `the bot ended while the caller's words over it were being checked (${ms}ms)`;
      if (o.partial) {
        // words were heard: they reach the bot, which answers them
        this._overlapDone();
        this.emit('line', { who: 'note', text: `${note}: «${o.partial}» - sent` });
        this._releaseHeld(o.start);
        this._replyHeard(o.start, o.last);
      } else {
        // no words yet: their transcription decides (_tailCheck)
        if (o.state === 'listening') {
          o.state = 'judging';
          o.words = this.overlap.stream.finish(TAIL_WORDS_MS);
        }
        this.ov = null; // its judge, if asked, is ignored: the bot is done
        this._tailCheck(this._heldFrom(o.start), o.start, o.last, o.words, note);
      }
      Object.assign(this, { holding: false, held: [], seg: null, ans: null });
    }
    if (this.holding) {
      // The bot finished: what the caller started saying around its last words is probably the answer
      const s = this.seg;
      const a = this.ans;
      // the bot's echo is known to be (almost) nothing: a voice over its end is the caller's, wherever it started
      const noEcho = this.lineLevels.length >= ECHO_LEVEL_MIN_FRAMES && this.echoLevel() < ECHO_PRESENT_RMS;
      if (a && now - a.last < ANSWER_MS && (noEcho || a.start >= this.botEndedAt - ANSWER_START_MS)) {
        const ms = Math.round(a.last - a.start + 20);
        const note = s ? `the caller talked over the bot's end (${ms}ms, ${this._levels()})` : `a soft answer as the bot ended (${ms}ms)`;
        const stream = this.overlap?.stream;
        if (stream?.ready) {
          // what Gemini would hear of it goes to the transcription first (_tailCheck)
          const frames = this._heldFrom(a.start);
          stream.begin();
          for (const f of frames) stream.audio(f);
          this._tailCheck(frames, a.start, a.last, stream.finish(TAIL_WORDS_MS), note);
        } else {
          this.emit('line', { who: 'note', text: `${note}: sent` });
          this._releaseHeld(a.start);
          this._replyHeard(a.start, a.last);
        }
      } else if (s && now - s.last < ANSWER_MS) this.emit('line', { who: 'note', text: `voice over the bot from its start (${this._segMs()}ms, ${this._levels()}): echo / people around, not sent` });
      Object.assign(this, { holding: false, held: [], seg: null, ans: null });
    }
    if (this.busyHold) {
      if (this._busyHoldFrame(now, frame, voiced && level >= this._answerLevel())) return;
    } else if (voiced && level >= this._answerLevel() && !this.inTurn && this._botWorking(now) && this.overlap?.stream.ready && !this.overlap.off) {
      // Gemini is working on the caller's answer: a sound now is held until it is long enough or has words
      this.busyHold = { start: now, last: now, frames: [...this.preroll, frame] };
      this.preroll = [];
      return;
    }
    // louder than the echo: the caller
    else if (voiced && level >= this._answerLevel()) {
      if (this.tail) this._sendTail(this.tail, 'they talk on'); // their words' start, before what comes now
      this._replyHeard(now, now);
      this.turnVoiceAt = now;
      this._turnStart();
    }
    this._toAgent(frame);
    this._turnEndIfQuiet(now);
  }

  /** Gemini is working on the caller's answer: it thinks after their turn, a tool runs, or the tool's answer is back. */
  _botWorking(now) {
    return this.manualVad && (this.toolsPending > 0 || !!this.toolReply || (this.awaitingReply && now - this.turnEndAt < BUSY_WAIT_MAX_MS));
  }

  /** A frame of the held sound (busyHold). true: held (not sent); false: decided, the frame goes on as usual. */
  _busyHoldFrame(now, frame, loud) {
    const h = this.busyHold;
    h.frames.push(frame);
    if (loud) h.last = now;
    if (h.last - h.start + 20 >= BUSY_SOUND_MS) {
      // a real stretch of speech: the caller's turn, as before
      this.busyHold = null;
      this.emit('line', { who: 'note', text: `the caller talked ${Math.round(h.last - h.start + 20)}ms while the bot worked on the answer: sent` });
      this._releaseHeld(undefined, h.frames);
      this._replyHeard(h.start, h.last);
      return true;
    }
    if (now - h.last < TURN_END_MS) return true;
    this._busyHoldDone('it ended');
    return false;
  }

  /** The held short sound ended (or the bot began): sent as the caller's turn only if ElevenLabs finds words in it. */
  _busyHoldDone(why) {
    const h = this.busyHold;
    this.busyHold = null;
    const stream = this.overlap.stream;
    stream.begin();
    for (const f of h.frames) stream.audio(f);
    const note = `a short sound while the bot worked on the answer (${Math.round(h.last - h.start + 20)}ms, ${why})`;
    this._tailCheck(h.frames, h.start, h.last, stream.finish(TAIL_WORDS_MS), note);
  }

  /** manualVad: the caller started talking - Gemini gets activityStart, then the frames just before it. */
  _turnStart() {
    if (!this.manualVad || this.inTurn) return;
    this.inTurn = true;
    this.quietAfterFixed = null; // the caller answers: the bot answers them
    this.turnStartAt = performance.now();
    this.longTurnNoted = false;
    this.leadReply = null; // a new turn: its own end decides
    if (this.toolReply) this.emit('line', { who: 'note', text: `the caller's voice opened a turn ${Math.round(performance.now() - this.toolReply.at)}ms after the tool's answer, before the bot answered it` });
    this._flushToAgent();
    if (this.live.ready) this.live.activityStart();
    this.inFrames.push(...this.preroll);
    this.preroll = [];
  }

  /** manualVad: TURN_END_MS without the caller's voice - the turn ends and Gemini answers it. */
  _turnEndIfQuiet(now) {
    if (!this.inTurn || now - this.turnVoiceAt < TURN_END_MS) return;
    this._flushToAgent();
    if (this.live.ready) this.live.activityEnd();
    this.inTurn = false;
    this.turnEndAt = now;
    this.awaitingReply = true;
    this._sendReconfirm();
    const span = this.turnVoiceAt - this.turnStartAt;
    this.leadReply = span >= LEAD_SENTENCE_MS ? { at: now, span, nudged: false, noted: false } : null;
    // Gemini has the caller's words and answers them: the "הלו" needs no opening cue (it opened twice otherwise -
    // Gemini's own detection used to say so with its ACTIVITY_START)
    this.geminiHeard = true;
  }

  /** The caller's voice from `from` to `to`, heard while the bot is silent: part of their answer. */
  _replyHeard(from, to) {
    const r = (this.reply ??= { ms: 0, first: from, last: to, cued: false });
    r.ms += to - from + 20;
    r.last = to;
  }

  /**
   * The caller cut in: stop playing now, ourselves. Gemini makes its answer faster than it plays, so it has often
   * finished it already and sends no 'interrupted': waiting for it left seconds of the old answer playing over the
   * caller. If Gemini is still sending it, the rest is dropped until that turn ends.
   */
  _cutIn() {
    this._closingNotHeard('the caller cut in on the closing sentence');
    const stillSending = this.agentTurnActive;
    // what the caller heard of it: the transcript shows only that
    // Only when it is known AND part of it was heard: the opening made while ringing has no text here, and "heard
    // nothing" made the bot start the opening over and over while the caller said "הלו" (26.11, 17:34). Otherwise
    // nothing is sent and the bot answers what the caller said.
    // No note to Gemini any more (v1.11-v1.28 sent one): it made the bot read it out loud ("(הלקוח קטע אותי. מה הוא
    // אמר?)", 26.11 17:59) and start its sentence over and over. The bot just answers what the caller said. The log
    // still shows what the caller heard.
    let heard = heardPart(this.playText, this.turnSamples - this.queued, this.turnSamples);
    // the fixed "sending" sentence plays before the tool's answer, in the same stretch of audio, and has its own line:
    // not written again at the start of the answer's line (9.12 00:30: "…רק רגע.הקישורים נשלחו…")
    if (heard && this.playText.startsWith(SAY_LINK_SENDING) && this.turnText) {
      const rest = heard.startsWith(SAY_LINK_SENDING) ? heard.slice(SAY_LINK_SENDING.length).trim() : '';
      if (!rest || rest === '…') {
        this.emit('line', { who: 'note', text: 'the caller cut in during the "sending" sentence: heard nothing of the answer after it' });
        this.turnText = '';
        heard = '';
      } else heard = rest;
    }
    // the benefit was in this answer but the caller cut in before it: not heard, so no link goes yet (10.12 15:58: cut
    // after "תרצי להירשם ליום עיון נוסף?" and the link went without the 500)
    if (this.benefitInPlay && !BENEFIT_SAID.test(heard)) {
      this.benefitSaid = this.benefitInPlay = false;
      this.emit('line', { who: 'note', text: 'the caller cut in before the benefit: not heard yet' });
    }
    if (this.moreDayInPlay && !MORE_DAY_OFFERED.test(heard)) this.moreDayHeard = this.moreDayInPlay = false;
    if (heard) {
      if (this.turnText) this.turnText = heard; // still coming: its line is only what was heard
      else this.emit('line', { who: 'note', text: `the caller heard only: «${heard}»` }); // its line is already written
    }
    this.answerDone = true;
    this._flush();
    this._logAgent(true);
    this.turnHadAudio = false;
    if (stillSending) this.droppingCutTurn = true;
    else this.agentTurnActive = false;
  }

  /** The caller's words over the bot are judged by meaning (not length): a transcription works, the opening is over. */
  _judging() {
    // not after the judge failed twice in this call (overlap.off): by length, as in 2.6
    return !!(this.overlap?.stream.ready && !this.overlap.off && this.botEndedAt);
  }

  /**
   * 20 ms of the caller while the bot is audible, in judging mode: their words go to the transcription; once they
   * pause, what they said is judged (_overlapJudge). True: talking on this long, they take the turn - stop now.
   */
  _overlapFrame(now, samples, callerVoice, voiced, level) {
    const { stream } = this.overlap;
    let o = this.ov;
    if (!o && callerVoice) {
      // the bar it started at holds while they talk: their own voice over the bot is counted as the line's echo level
      // (lineLevels), which would otherwise climb to it after 2 s and end their speech mid-sentence
      o = this.ov = { id: ++this.ovId, start: now, last: now, state: 'listening', bar: this._bargeLevel(), early: 0 };
      stream.begin();
      stream.onPartial = (text) => this._overlapEarly(o, text);
      for (const f of this.rawRecent.slice(0, -1)) stream.audio(f); // the moment before the voice
    }
    if (!o) return false;
    if (o.state === 'listening') {
      stream.audio(samples);
      if (voiced && level >= o.bar) o.last = now;
      if (o.last - o.start + 20 >= (this.overlap.longMs ?? LONG_OVERLAP_MS)) return true; // the admins' setting
      if (now - o.last >= OVERLAP_GAP_MS) {
        o.state = 'judging';
        o.endAt = now;
        o.words = stream.finish(o.partial ? FINAL_WAIT_MS : undefined);
        this._overlapJudge(o);
      }
    }
    return false;
  }

  /**
   * The words so far, while the caller still talks over the bot (13.12: waiting for their pause, the last word, the
   * final transcript and only then the judge stopped the bot ~2 s after "איזה מלון?" began - sometimes after its
   * sentence was over). Judged at once: "stop" stops the bot mid-question; "continue" waits for the rest. One question
   * at a time, at most EARLY_JUDGE per stretch of speech (the Gemini key's free tier allows ~15 a minute).
   */
  _overlapEarly(o, text) {
    if (this.ended || this.ov !== o) return;
    o.partial = text;
    o.firstWords ??= Math.round(performance.now() - o.start);
    if (o.asking || o.early >= EARLY_JUDGE || same(text, o.going)) return;
    o.asking = true;
    o.early++;
    const asked = performance.now();
    (o.trail ??= []);
    this.overlap
      .judge({ botSaid: this.playText, callerSaid: text })
      .then((decision) => {
        o.asking = false;
        o.trail.push(`«${text}» ${decision} ${Math.round(performance.now() - asked)}ms`);
        if (this.ended || this.ov !== o) return;
        if (decision === 'stop') {
          this._overlapStop(`caller said «${text}» over the bot (judged while they spoke, ${Math.round(performance.now() - o.start)}ms after they began; first words ${o.firstWords}ms after): bot stopped`);
          return;
        }
        if (decision === 'continue') o.going = text; // unclear words wait for the final transcript
        if (!same(o.partial, text)) this._overlapEarly(o, o.partial); // more came meanwhile
      })
      .catch((err) => {
        o.asking = false; // the judge at their pause decides (or length)
        o.trail.push(`«${text}» failed: ${err.message.slice(0, 60)}`);
      });
  }

  /** What the caller said over the bot, and whether the bot stops for it. Ignored if things moved on meanwhile. */
  async _overlapJudge(o) {
    const ms = Math.round(o.last - o.start + 20);
    const current = () => !this.ended && this.ov === o;
    // no answer in time (or no transcription): by length, as before this judge
    const byLength = (why) => {
      if (!current()) return;
      if (ms >= BARGE_MS) this._overlapStop(`caller talked ${ms}ms over the bot, ${why}: bot stopped (by length)`);
      else this._overlapGo(`caller said something short (${ms}ms) over the bot, ${why}; bot went on (by length)`);
    };
    const final = await o.words;
    if (!current()) return;
    const text = final ?? o.partial ?? null; // the final transcript, or the words so far if it's late
    const wordsMs = Math.round(performance.now() - o.endAt);
    const how = () =>
      `${ms}ms; words ${wordsMs}ms after their pause${final == null && o.partial ? ' (so far)' : ''}` +
      `${o.firstWords != null ? `, first words ${o.firstWords}ms after they began` : ', no words while they spoke'}` +
      `${o.trail?.length ? `; while they spoke: ${o.trail.join(', ')}` : ''}`;
    if (text === null) return byLength('no transcription in time');
    if (!text) return this._overlapGo(`voice over the bot without words (${ms}ms: a cough / noise); bot went on`);
    if (same(text, o.going)) return this._overlapGo(`caller said «${text}» over the bot (${how()}): listening, bot went on`);
    let decision;
    try {
      decision = await this.overlap.judge({ botSaid: this.playText, callerSaid: text });
    } catch (err) {
      return byLength(`«${text}» not judged (${err.message})`);
    }
    if (!current()) return;
    const took = Math.round(performance.now() - o.endAt);
    const judged = `judged ${took}ms after their pause (+${OVERLAP_GAP_MS}ms of it)`;
    if (decision === 'stop') this._overlapStop(`caller said «${text}» over the bot (${how()}; ${judged}): bot stopped`);
    else if (decision === 'later') this._overlapLater(o, text, `caller said «${text}» over the bot (${how()}; ${judged}): not clear - bot went on, Gemini gets it when the bot finishes`);
    else this._overlapGo(`caller said «${text}» over the bot (${how()}; ${judged}): listening, bot went on`);
  }

  /** The caller's words over the bot are a turn of theirs: the bot stops, and all they said reaches Gemini. */
  _overlapStop(note) {
    const o = this.ov;
    this._overlapDone();
    this.emit('line', { who: 'note', text: note });
    if (!this.holding || this.bargedIn) return; // the bot ended meanwhile: sent there
    this.bargedIn = true;
    this._cutIn();
    this._sendLater('the bot stopped');
    this._releaseHeld(o.start);
    Object.assign(this, { holding: false, held: [], seg: null, ans: null });
  }

  /** Unclear words: the bot goes on, and their own voice is kept for Gemini, sent when the bot finishes (_sendLater). */
  _overlapLater(o, text, note) {
    const frames = this.held.slice(-Math.ceil((performance.now() - o.start + PREROLL_MS) / 20));
    const l = (this.later ??= { frames: [], start: o.start, last: o.last, texts: [] });
    l.frames.push(...frames);
    if (l.frames.length > HELD_MAX_MS / 20) l.frames.splice(0, l.frames.length - HELD_MAX_MS / 20);
    l.last = o.last;
    l.texts.push(text);
    this._overlapGo(note);
  }

  /** The kept unclear words reach Gemini, as the start of the caller's turn: it answers them or asks. */
  _sendLater(why) {
    const l = this.later;
    this.later = null;
    if (!l?.frames.length) return;
    this.emit('line', { who: 'note', text: `the caller's unclear words over the bot (${l.texts.map((t) => `«${t}»`).join(', ')}): sent to Gemini now that ${why}` });
    if (this.manualVad) {
      this.preroll = [];
      this.turnVoiceAt = performance.now();
      this._turnStart();
    }
    this._flushToAgent();
    this.inFrames.push(...l.frames);
    this._flushToAgent();
    this._replyHeard(l.start, l.last);
  }

  _overlapGo(note) {
    this._overlapDone();
    this.emit('line', { who: 'note', text: note });
  }

  _overlapDone() {
    const o = this.ov;
    this.ov = null;
    if (o?.state === 'listening') this.overlap.stream.finish().catch(() => {}); // what was sent is closed off
  }

  /** Tracks the caller's speech while the bot is audible. True once it is long enough to cut in. */
  _leadTalking(now, voiced, level) {
    const s = this.seg;
    if (s && !s.noted && now - s.last >= ANSWER_MS) {
      s.noted = true;
      // judged by its words (_overlapFrame), with its own note
      if (!this._judging()) this.emit('line', { who: 'note', text: `caller said something short (${this._segMs()}ms, ${this._levels()}) over the bot; bot went on` });
    }
    if (!voiced) return false;
    if (!s || now - s.last > WORD_GAP_MS) this.seg = { start: now, last: now, peak: level, noted: false };
    else Object.assign(s, { last: now, peak: Math.max(s.peak, level) });
    return now - this.seg.start + 20 >= (this.inOpening ? OPENING_BARGE_MS : BARGE_MS);
  }

  /** The caller's own level (the typical one of their speech while the bot is silent); null until 0.5 s of it. */
  callerLevel() {
    const l = this.callerLevels;
    if (l.length < CALLER_LEVEL_MIN_FRAMES) return null;
    return [...l].sort((a, b) => a - b)[Math.floor(l.length * 0.6)];
  }

  /** The echo's level on the line (the median while the bot talks); 0 until 2 s of the bot. */
  echoLevel() {
    const l = this.lineLevels;
    if (l.length < ECHO_LEVEL_MIN_FRAMES) return 0;
    return [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)];
  }

  /** How loud speech over the bot must be to cut it off. */
  _bargeLevel() {
    const c = this.callerLevel();
    return Math.max(c ? Math.max(VOICE_RMS, c * BARGE_REL) : BARGE_DEFAULT_RMS, this.echoLevel() * ECHO_MARGIN);
  }

  /** How loud a voice at the bot's end must be to count as the answer: a voice, and louder than the echo. */
  _answerLevel() {
    return Math.max(VOICE_RMS, this.echoLevel() * ECHO_MARGIN);
  }

  /** For the log: the segment's peak against the level needed, and the caller's own level. */
  _levels() {
    const c = this.callerLevel();
    return `peak ${(this.seg?.peak ?? 0).toFixed(3)}, needs ${this._bargeLevel().toFixed(3)}, caller ${c ? c.toFixed(3) : '?'}, echo ${this.echoLevel().toFixed(3)}`;
  }

  _segMs() {
    return Math.round(this.seg.last - this.seg.start + 20);
  }

  /** Sends what was held aside: all of it, or from PREROLL_MS before `from` (the caller's speech started). */
  _releaseHeld(from, frames) {
    let held = frames ?? this.held;
    if (!frames) this.held = [];
    if (from !== undefined) held = held.slice(-Math.ceil((performance.now() - from + PREROLL_MS) / 20));
    if (!held.length) return;
    if (this.manualVad) {
      this.preroll = []; // what is held is the turn's start (the silence sent meanwhile isn't)
      this.turnVoiceAt = performance.now();
      this._turnStart();
    }
    this._flushToAgent();
    for (const frame of held) this.inFrames.push(frame);
    this._flushToAgent();
  }

  /** The held frames from `from` (with the moment before it). */
  _heldFrom(from) {
    return this.held.slice(-Math.ceil((performance.now() - from + PREROLL_MS) / 20));
  }

  /**
   * A sound around the bot's last words: sent to Gemini as the caller's turn only if the transcription found words in
   * it. No words (a breath, a click, people around) - not sent: Gemini made words of such sounds and answered them
   * (16.12 07:59 "Ja." -> "סליחה, לא שמעתי"; 08:30 "עדיין איתי?" while the caller thought). No transcript in time - sent.
   */
  _tailCheck(frames, start, last, words, note) {
    const t = (this.tail = { frames, start, last, note });
    const timeout = new Promise((r) => setTimeout(() => r(null), TAIL_WORDS_MS).unref?.());
    Promise.race([words ?? Promise.resolve(null), timeout]).then((text) => {
      if (this.tail !== t || this.ended) return;
      if (text === '') {
        this.tail = null;
        this.emit('line', { who: 'note', text: `${note}: no words (a sound) - not sent` });
        return;
      }
      this._sendTail(t, text == null ? 'no transcript in time' : `«${text}»`);
    });
  }

  _sendTail(t, why) {
    this.tail = null;
    this.emit('line', { who: 'note', text: `${t.note}: ${why} - sent` });
    this._releaseHeld(undefined, t.frames);
    this._replyHeard(t.start, t.last);
  }

  _toAgent(frame) {
    if (this.manualVad && !this.inTurn) {
      // between turns Gemini gets nothing: the last moment is kept for the start of the next turn
      this.preroll.push(frame);
      if (this.preroll.length > TURN_PREROLL_FRAMES) this.preroll.shift();
      return;
    }
    this.inFrames.push(frame);
    if (this.inFrames.length >= 2) this._flushToAgent();
  }

  _flushToAgent() {
    if (!this.inFrames.length) return;
    const pcm = new Int16Array(this.inFrames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of this.inFrames) {
      pcm.set(f, o);
      o += f.length;
    }
    const raw = new Int16Array(pcm.length);
    o = 0;
    for (const f of this.inFrames) {
      raw.set(f.raw ?? f, o);
      o += f.length;
    }
    this.inFrames = [];
    this.heard.push(raw);
    this.heardSamples += raw.length;
    while (this.heardSamples - this.heard[0].length >= EXACT_WORDS_MAX_S * PHONE_RATE) this.heardSamples -= this.heard.shift().length;
    if (this.live.ready) this.live.sendAudio(pcmBuffer(pcm), PHONE_RATE);
  }

  /** The first audio or words of a new answer: what is played of it is counted from here (a cut-in tells Gemini). */
  _answerStarts() {
    if (!this.answerDone) return;
    this.answerDone = false;
    this.echoChecked = false;
    this.heard = []; // a new answer: what the caller says next is what it answers
    this.heardSamples = 0;
    this.playText = '';
    this.turnSamples = 0;
    this.benefitInPlay = false;
    this.moreDayInPlay = false;
  }

  _play(samples) {
    if (!samples?.length) return;
    this.queue.push(samples);
    this.queued += samples.length;
    this.turnSamples += samples.length;
  }

  /**
   * The answer is coming out in English (botNotHebrew): its voice stops now, the rest of the turn is dropped, and
   * when Gemini ends it, it is told to say it again in Hebrew. Not written in the transcript (a note in the log).
   */
  _cutForLanguage() {
    this.languageCuts++;
    this._dropAnswer(CUES.notHebrew, `answer not in Hebrew, cut and asked again in Hebrew: «${this.turnText.trim().slice(0, 80)}»`);
  }

  /** Stops the answer now, drops the rest of it, and sends `cue` once Gemini ends that turn. Not in the transcript. */
  _dropAnswer(cue, note) {
    this.emit('line', { who: 'note', text: note });
    this._flush();
    this.turnText = '';
    this.playText = '';
    if (this.benefitInPlay) this.benefitSaid = this.benefitInPlay = false; // the answer is dropped and made again
    if (this.moreDayInPlay) this.moreDayHeard = this.moreDayInPlay = false;
    this.turnHadAudio = false;
    this.answerDone = true;
    // its words can come after Gemini ended the turn: nothing left to drop, it is told at once
    if (!this.geminiTurnOpen) return this._cue(cue);
    this.droppingCutTurn = true;
    this.pendingCue = cue;
  }

  /**
   * The answer asked a question that waits for the caller (another study day, a callback time said back) and goes on:
   * its voice stops after the "?". The words after it are dropped from the queue by their share of the text (the text
   * and the voice come together), so a syllable may be off; the rest of the answer isn't played or written.
   */
  _stopAfterQuestion() {
    if (this.tailCut) return;
    const t = this.turnText;
    const m = MORE_DAY_OFFERED.exec(t) ?? (this.confirmingTime ? CONFIRM_ASKED.exec(t) : null);
    if (!m) return;
    const q = t.indexOf('?', m.index);
    if (q < 0) return;
    const extra = t.length - (q + 1);
    if (!/[\p{L}\p{N}]/u.test(t.slice(q + 1))) return;
    this._openGate(); // its voice so far is in the queue
    const keepChars = Math.max(0, this.playText.length - extra);
    const keep = this.playText.length ? Math.round((this.turnSamples * keepChars) / this.playText.length) : this.turnSamples;
    this._dropTail(this.turnSamples - keep);
    this.tailCut = true;
    this.emit('line', { who: 'note', text: `the bot went on after its question - not played: «${t.slice(q + 1).trim().slice(0, 80)}»` });
    this.turnText = t.slice(0, q + 1);
    this.playText = this.playText.slice(0, keepChars);
    this.saidSinceLead = this.saidSinceLead.slice(0, Math.max(0, this.saidSinceLead.length - extra));
  }

  /** Drops `n` samples from the end of what is still to play. */
  _dropTail(n) {
    n = Math.min(n, this.queued);
    while (n > 0 && this.queue.length) {
      const last = this.queue[this.queue.length - 1];
      const avail = this.queue.length === 1 ? last.length - this.queueOffset : last.length;
      const take = Math.min(avail, n);
      if (take === avail) this.queue.pop();
      else this.queue[this.queue.length - 1] = last.subarray(0, last.length - take);
      this.queued -= take;
      this.turnSamples -= take;
      n -= take;
    }
  }

  /** Gemini's voice to the line; right after a tool's answer, held until its first word is known (_gateCheck). */
  _playGated(samples, now) {
    if (this.gateNext && !this.gate) {
      this.gateNext = false;
      if (mayBeLabel(this.turnText)) this.gate = { frames: [], at: now };
    }
    if (this.gate) this.gate.frames.push(samples);
    else this._play(samples);
  }

  /** The held voice goes on once its first word isn't a label, or after GATE_MAX_MS. */
  _gateCheck(now) {
    if (this.gate && (!mayBeLabel(this.turnText) || now - this.gate.at >= GATE_MAX_MS)) this._openGate();
  }

  _openGate() {
    const g = this.gate;
    this.gate = null;
    for (const f of g?.frames ?? []) this._play(f);
  }

  _flush() {
    this.gate = null; // held voice: never played
    if (this.playing) this.botEndedAt = performance.now();
    this.inOpening = false;
    this.queue = [];
    this.queueOffset = 0;
    this.queued = 0;
    this.playing = false;
    this.down.reset();
  }

  /** A caller turn ended and the bot's answer starts playing now: one latency sample. */
  _botStarts(now) {
    const answered = this.leadVoicedFrames >= TURN_MIN_VOICED_FRAMES && this.lastVoice > this.botEndedAt;
    if (!this.firstAnswerNoted) {
      // the start of the call: how long the callee waited for the bot's first words
      this.firstAnswerNoted = true;
      const text = answered
        ? `first answer: ${Math.round(now - this.lastVoice)}ms after the caller stopped`
        : `bot opened ${Math.round(now - this.startedAt)}ms after the call was answered (the caller said nothing)`;
      this.emit('line', { who: 'note', text });
    }
    if (answered) {
      const ms = Math.round(now - this.lastVoice);
      if (ms < 15000) this.turns.push({ turn: this.turns.length + 1, latency_ms: ms });
      if (ms >= SLOW_ANSWER_MS) {
        const at = (t) => (t > this.lastVoice ? `+${Math.round(t - this.lastVoice)}ms` : 'before');
        this.emit('line', {
          who: 'note',
          text: `slow answer: ${ms}ms after the caller stopped (their turn ended ${at(this.turnEndAt)}, last tool call ${at(this.toolCallAt)}, its answer ${at(this.toolAnsweredAt)})`,
        });
      }
    }
    this.leadVoicedFrames = 0;
    this.reply = null;
  }

  /** The next frame to play on the line (160 samples), or null for silence. */
  _nextFrame() {
    let frame = null;
    if (this.queued && (this.playing || this.queued >= START_BUFFER || !this.agentTurnActive)) {
      if (!this.playing) this._botStarts(performance.now());
      this.playing = true;
      frame = new Int16Array(FRAME_SAMPLES);
      let n = 0;
      while (n < FRAME_SAMPLES && this.queue.length) {
        const head = this.queue[0];
        const take = Math.min(FRAME_SAMPLES - n, head.length - this.queueOffset);
        frame.set(head.subarray(this.queueOffset, this.queueOffset + take), n);
        n += take;
        this.queueOffset += take;
        if (this.queueOffset >= head.length) {
          this.queue.shift();
          this.queueOffset = 0;
        }
      }
      this.queued -= n;
      this.audibleUntil = performance.now() + ECHO_TAIL_MS;
    } else if (!this.queued && this.playing) {
      this.playing = false;
      this.botEndedAt = performance.now();
      this.inOpening = false; // the opening was heard to its end
      this.leadVoicedFrames = 0;
    }
    this.rec?.agent.push(frame ?? new Int16Array(FRAME_SAMPLES));
    return frame;
  }

  /* ---------------- The line ---------------- */

  /** Every 50 ms: the opening, end_call, and the quiet line (check the line, then goodbye and hang up). */
  _watch() {
    if (this.ended) return;
    const now = performance.now();
    if (now - this.startedAt > MAX_CALL_MS) return this._hangup('max-duration');
    if (!this.wrappedUp && now - this.startedAt > this.wrapUpMs && !this.closing && !this.ending && !this.hangupState) {
      this.wrappedUp = true;
      this.emit('line', { who: 'note', text: `the call is ${Math.round(this.wrapUpMs / 60000)} minutes long: the bot offers a rep to finish` });
      this.notify(CUES.wrapUp);
    }
    if (!this.finalSaid && now - this.startedAt > this.finalMs && !this.closing && !this.ending && !this.hangupState) {
      this.finalSaid = true;
      this.emit('line', { who: 'note', text: `the call is ${Math.round(this.finalMs / 60000)} minutes long: the bot ends it, a rep calls back` });
      this.notify(CUES.finalWrap);
    }
    this._flushNotes(now);
    this._gateCheck(now);
    const tr = this.toolReply;
    if (tr && !tr.nudged && !this.inTurn && now - tr.at >= TOOL_SILENT_CUE_MS) {
      if (!this.toolsPending && !this.ending && !this.hangupState && !this.closing?.spoke) {
        tr.nudged = true;
        this.emit('line', { who: 'note', text: `Gemini silent ${Math.round(now - tr.at)}ms after the tool's answer, no word yet: told to answer the caller` });
        this._cue(CUES.answerTool);
      }
    }
    if (tr && !tr.noted && now - tr.at >= TOOL_SILENT_NOTE_MS) {
      tr.noted = true;
      this.emit('line', { who: 'note', text: `no word from Gemini ${Math.round(now - tr.at)}ms after the tool's answer (${this.inTurn ? 'the caller is talking' : 'the caller is quiet'}${tr.nudged ? ', after the cue' : ''})` });
    }
    const lr = this.leadReply;
    if (lr && !lr.noted && !this.inTurn && now - lr.at >= LEAD_SILENT_CUE_MS && !this.toolsPending) {
      lr.noted = true;
      this.emit('line', {
        who: 'note',
        text: `no word and no tool from Gemini ${Math.round(now - lr.at)}ms after the caller's sentence (${Math.round(lr.span)}ms) ended (Gemini's turn ${this.geminiTurnOpen ? 'open' : 'not started'}${lr.nudged ? ', after the cue' : ''})`,
      });
      // it hasn't started an answer: it waits, as it did for the caller's "הלו" - told to answer now
      if (!this.geminiTurnOpen) this._answerLead('gave no answer');
    }
    if (this.inTurn && !this.longTurnNoted && now - this.turnStartAt >= LONG_TURN_NOTE_MS) {
      this.longTurnNoted = true;
      this.emit('line', {
        who: 'note',
        text: `the caller's turn is still open after ${Math.round(now - this.turnStartAt)}ms: their voice last ${Math.round(now - this.turnVoiceAt)}ms ago (level ${this.callerLevel()?.toFixed(3) ?? '?'}) - Gemini answers only when it ends`,
      });
    }

    const e = this.ending;
    if (e) {
      if (now - e.at > END_MAX_MS) return this._hangup('end_call');
      if (this.queued > 0 || now - this.lastAudioAt < 400) {
        e.quietSince = 0;
        return;
      }
      e.quietSince ||= now;
      const replyOver = e.voicemail || e.mute || e.replyAudio || now - e.at >= END_REPLY_START_MS;
      if (replyOver && now - e.quietSince >= (e.voicemail ? 200 : HANGUP_GRACE_MS)) {
        this._hangup(e.voicemail ? 'voicemail' : 'end_call');
      }
      return;
    }

    // the closing wasn't heard: its time is said back once the caller stopped
    if (this.reconfirm && !this.inTurn && now - this.callerTalkAt >= TURN_END_MS) this._sendReconfirm();
    const c = this.closing;
    if (c?.spoke) {
      if (this.queued > 0 || this.agentTurnActive || this.toolsPending > 0) c.doneAt = 0;
      else {
        if (!c.doneAt) {
          c.doneAt = now;
          c.talkMs = this.callerTalkMs;
        }
        if (c.confirm && this.callerTalkMs - c.talkMs >= RECONFIRM_TALK_MS) {
          this._closingNotHeard('the caller spoke after the closing sentence');
        } else if (!c.reopened && this.callerTalkMs - c.talkMs >= ASKED_AFTER_GOODBYE_MS) {
          // a question after the goodbye: the bot answers it, once, then the line drops (its next answer)
          c.reopened = true;
          c.spoke = false;
          c.doneAt = 0;
          this.emit('line', { who: 'note', text: 'the caller asked something after the goodbye: one answer, then the line drops' });
        } else if (now - c.doneAt >= CLOSE_WAIT_MS && (now - this.callerTalkAt >= TALKING_MS || now - c.doneAt >= CLOSE_WAIT_MAX_MS)) {
          return this._hangup('closing');
        }
      }
    }

    if (!this.opened && this._openingUsable()) {
      // the opening made while ringing: right after the "הלו", or after the short silence if the callee says nothing
      const o = this.opening;
      // after the callee's "הלו" (their own voice, not echo or voices around), or after the short silence; voices
      // around that never stop don't hold it back more than OPENING_PLAY_LATEST_MS
      const talkAt = this.preTalkAt || this.lastVoice;
      const afterHello = now - talkAt >= PLAY_AFTER_HELLO_MS || now - this.startedAt >= OPENING_PLAY_LATEST_MS;
      if (o.frames.length && (this.callerSpoke ? afterHello : now >= this.openAt)) {
        this._playOpening(now);
      } else if (!o.frames.length && now - this.startedAt >= OPENING_WAIT_MS) this._dropOpening('not ready in time');
    }
    if (!this.opened && !this._openingUsable()) {
      // Gemini answers the "הלו" by itself; if it missed it (no word from the bot 1.5 s after the caller stopped), or
      // the callee says nothing (openAt), the opening cue. Once the bot spoke, the opening is never cued again.
      // Gemini heard the caller: it answers by itself (a cue now could make it open twice).
      const geminiBusy = this.agentTurnActive || this.queued > 0 || this.toolsPending > 0;
      if (this.agentSpoke || this.geminiHeard) this.opened = true;
      else if (this.callerSpoke) {
        if (!geminiBusy && now - this.lastVoice >= OPEN_AFTER_CALLER_MS) {
          this.emit('line', { who: 'note', text: 'the caller spoke and the bot stayed silent: opening cue' });
          this._open();
        }
      } else if (now >= this.openAt) this._open();
    }

    const speaking = this.queued > 0 || this.agentTurnActive;
    const waiting = this.toolsPending > 0 || (this.waitingSince && now - this.waitingSince < 15000);
    const looking = now < this.lookingUntil; // the customer looks at the list (send_catalog's wait_s)
    if (now - this.lastVoice < 300 || speaking || waiting || looking || !this.opened) this.quietSince = now;

    const r = this.reply;
    // only an answer to something the bot said: the callee's "הלו" before it is the opening's (above)
    const busy = speaking || waiting || looking || !this.opened || !this.agentSpoke || this.hangupState || this.ending;
    if (r && !r.cued && !busy && r.ms >= REPLY_MIN_MS && r.ms <= REPLY_MAX_MS && now - r.last >= (this.manualVad ? NO_REPLY_CUE_MANUAL_MS : NO_REPLY_CUE_MS)) {
      r.cued = true;
      const heard = this.manualVad ? 'its turn was sent' : this.geminiActivityAt >= r.first - 1000 ? 'Gemini heard speech' : 'Gemini heard no speech';
      this.emit('line', { who: 'note', text: `the caller answered (${Math.round(r.ms)}ms) and the bot stayed silent ${Math.round(now - r.last)}ms (${heard}): reply cue` });
      if (this.leadReply) this.leadReply.nudged = true; // one cue per silence
      this._cue(CUES.noReply);
    }

    if (looking && r && !r.cued && r.ms >= LOOK_REPLY_MIN_MS && now - r.last >= LOOK_REPLY_CUE_MS && !speaking && !this.toolsPending && this.agentSpoke && !this.hangupState && !this.ending) {
      r.cued = true;
      this.emit('line', { who: 'note', text: `the customer said something (${Math.round(r.ms)}ms) while looking at the list and the bot stayed silent ${Math.round(now - r.last)}ms: reply cue` });
      if (this.leadReply) this.leadReply.nudged = true; // one cue per silence
      this._cue(CUES.lookReply);
    }

    const h = this.hangupState;
    if (h) {
      if (h.spokeAt && now - h.spokeAt > SILENCE_GOODBYE_MAX_MS) return this._hangup('silence');
      if (speaking) return; // wait for the goodbye to finish playing
      if (h.spokeAt ? now - this.quietSince >= HANGUP_GRACE_MS : now - h.at >= 6000) this._hangup('silence');
      return;
    }
    if (now - this.quietSince < (this.silenceChecks === 0 ? SILENCE_CHECK_MS : SILENCE_GOODBYE_MS)) return;
    if (this.silenceChecks++ === 0) this._cue(CUES.silence);
    else {
      this._cue(CUES.hangup);
      this.hangupState = { at: now, spokeAt: 0 };
    }
  }

  _hangup(reason) {
    if (this._hangupSent) return;
    this._hangupSent = true;
    this.emit('hangup', reason);
  }

  /* ---------------- Transcript ---------------- */

  _logLead() {
    const text = this.leadText.replace(/\s+/g, ' ').trim();
    this.leadText = '';
    if (text) {
      this.talk.push({ who: 'lead', text });
      this.emit('line', { who: 'lead', text });
    }
  }

  _logAgent(interrupted) {
    const text = this.turnText.replace(/\s+/g, ' ').trim();
    this.turnText = '';
    if (text) this.talk.push({ who: 'agent', text: interrupted ? `${text} (נקטע)` : text });
    if (text && !interrupted) {
      const agreed = AGREED.exec(text);
      if (agreed) this.daysAgreed = agreed[1].trim();
    }
    // cut off: its text is what the caller heard of it (_cutIn) - the question counts if they heard it
    if (ASKED_WHO_PAYS.test(text)) this.askedPrivateOrCompany = true;
    if (ASKED_LINK_OR_REP.test(text)) this.askedLinkOrRep = true;
    if (text) this.emit('line', { who: 'agent', text: interrupted ? `${text} — נקטע` : text });
  }
}

/** The warm-up's words are the opening only if they are Hebrew (it once answered in English). */
export function isHebrewOpening(text) {
  const he = (text.match(/[֐-׿]/g) ?? []).length;
  const en = (text.match(/[A-Za-z]/g) ?? []).length;
  return he >= 10 && he > en * 3;
}
