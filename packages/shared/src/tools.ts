import { z } from "zod";
import { EndCallReason, RequestHumanReason, type ToolName } from "./enums";

export interface ToolSchemaOptions {
  /** Test-only: allow request_human.name/phone (scenario 3). Must be false in production (spec 4.2). */
  captureDictatedDetails: boolean;
}

const dayId = () =>
  z.string().trim().min(1).max(100).describe("Study day id from the closed catalogue in the prompt");

const requestedTime = () => z.string().trim().min(10).max(40).optional();
const inMinutes = () => z.number().int().min(1).max(600).optional();
// what the next person (a rep, or the bot on the next call) should know: goes into the contact's notes in Gold
const note = () =>
  z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      "A short note in Hebrew of what the customer asked or said that the next caller should know, beyond the reason " +
        "(e.g. \"מוכן לשלם 590 במקום 790\", \"מעדיף יום במלון\"). Omit when there is nothing to add. Never a card number",
    );

// What the bot understood the customer said, in its own words: the only text of its understanding there is. Gemini's
// transcript of the caller is a separate, much weaker listener (13.12: "באופן פרטי" transcribed "No, I'm fine, thank
// you" while the bot heard it right), so the log shows this next to each action.
const customerSaid = () =>
  z
    .string()
    .trim()
    .max(300)
    .optional()
    .describe(
      "Always fill: the customer's words this action is based on, in Hebrew, exactly as you understood them " +
        "(e.g. \"באופן פרטי, תשלחי לי את יוני\"). Not a summary of the call",
    );

/** Strict zod input schemas for the 7 tools. Unknown fields are rejected. */
export function buildToolInputSchemas(opts: ToolSchemaOptions) {
  const reason = RequestHumanReason.describe("Why a human rep is needed");
  // when the customer wants the rep to call (same two fields as schedule_callback); none = as soon as possible
  const when = {
    // the study day the customer chose, if one was discussed: the rep's note names it (course number, dates)
    day_id: dayId()
      .optional()
      .describe("The study day the customer chose or talked about, if any (from the catalogue). Omit when none"),
    more_day_ids: z.array(dayId()).max(7).optional().describe("The other study days the customer chose, in the same call. Omit for one day"),
    requested_time: requestedTime().describe(
      "Only when the customer said a specific hour: ISO 8601 date-time (Asia/Jerusalem local time), exactly the hour and minutes they said - never rounded, never made up",
    ),
    in_minutes: inMinutes().describe("When the customer says \"in N minutes\": just N. Use instead of requested_time"),
    // 16.12: "ביום ראשון" alone was booked for 09:00, an hour Gemini made up - the server asks the hour now
    day_only: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("The customer named a day but no hour (\"ביום ראשון\", \"מחר\"): that date only, YYYY-MM-DD. Never requested_time with an hour they didn't say. The server asks them the hour"),
    asap: z
      .literal(true)
      .optional()
      .describe("Only after the customer ANSWERED without a specific hour (\"לא משנה\", \"מתי שנוח\", \"מחר, לא יודע מתי\", \"שפשוט יתקשר\"). Alone - never with requested_time. Never before they answered"),
    note: note(),
  };
  const atMostOne = (v: { requested_time?: string; in_minutes?: number; day_only?: string; asap?: true }) =>
    [v.requested_time, v.in_minutes, v.day_only, v.asap].filter((x) => x !== undefined).length <= 1;
  const requestHuman = opts.captureDictatedDetails
    ? z.strictObject({
        reason,
        ...when,
        customer_said: customerSaid(),
        name: z.string().trim().min(1).max(100).optional().describe("TEST ONLY: name the customer dictated"),
        phone: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .optional()
          .describe("TEST ONLY: phone number the customer dictated, digits exactly as heard"),
      })
    : z.strictObject({ reason, ...when, customer_said: customerSaid() });

  return {
    get_day_info: z.strictObject({ day_id: dayId() }),
    send_purchase_link: z.strictObject({
      day_id: dayId(),
      // a customer who registers for several study days (Guy, 1.12): one call sends a link for each - a call closes
      // the conversation after its answer, so a second call never came
      more_day_ids: z
        .array(dayId())
        .max(7)
        .optional()
        .describe("The other study days the customer also registers for, in the same call. Omit for one day"),
      // the customer's answer to "פרטי או דרך החברה?" (Eden, 30.11: asked before every link, even when the customer
      // asked for the link). not_answered is a real choice: with only private / company, a customer insisting "just send
      // the link" got a "private" nobody said (9.12, 21:32 and 21:35)
      registration: z
        .enum(["private", "company", "not_answered"])
        .describe(
          "The customer's own answer to \"ההרשמה היא באופן פרטי או דרך החברה?\" (who pays: they or the company). " +
            "not_answered when they asked for the link without answering it - never guess private",
        ),
      customer_said: customerSaid(),
    }),
    // relevant notes: they are brought up right after the list, not instead of offering it (Guy, 11.12)
    send_catalog: z.strictObject({
      from_notes: z
        .boolean()
        .optional()
        .describe(
          "true when the notes in the call context say what the customer wants or what was agreed: Zoom or hotel, a topic, a month, " +
            "a question they asked, who pays, a study day already chosen or registered for. Then the answer is only the first sentence, " +
            "and you offer from the notes in the same turn. Omit for notes that only say they didn't answer or when to call back",
        ),
      rep_requested: z
        .boolean()
        .optional()
        .describe(
          "true when the customer asked in this call to talk to a person / a rep / someone of the team by name. Then the answer " +
            "is only the first sentence (no waiting on the line, no callback offer): ask when a rep should call, then request_human",
        ),
      customer_said: customerSaid(),
    }),
    send_company_form: z.strictObject({
      day_id: dayId().optional().describe("The study day the customer chose (from the catalogue). Omit when none yet"),
      // several days through the company: one call (9.12: called once per day, the second "already sent")
      more_day_ids: z.array(dayId()).max(7).optional().describe("The other study days the customer chose, in the same call. Omit for one day"),
      note: note(),
      customer_said: customerSaid(),
    }),
    schedule_callback: z
      .strictObject({
        requested_time: requestedTime().describe(
          "ISO 8601 date-time, e.g. 2026-11-17T15:10:00 (Asia/Jerusalem local time when no offset), exactly the hour and minutes the customer said - never rounded",
        ),
        // "call me back in 10 minutes": the server adds them to its own clock, so the model can't get the time wrong
        in_minutes: inMinutes().describe(
          "When the customer says \"in N minutes\": just N. The server computes the time. Use instead of requested_time",
        ),
        note: note(),
        customer_said: customerSaid(),
      })
      .refine((v) => (v.requested_time === undefined) !== (v.in_minutes === undefined), {
        message: "pass exactly one of requested_time or in_minutes",
      }),
    request_human: requestHuman.refine(atMostOne, { message: "pass at most one of requested_time, in_minutes, day_only or asap" }),
    end_call: z.strictObject({
      reason: EndCallReason.optional().describe("Why the call ends"),
      customer_said: customerSaid(),
    }),
  } satisfies Record<ToolName, z.ZodType>;
}

export type ToolInputSchemas = ReturnType<typeof buildToolInputSchemas>;

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  get_day_info:
    "Get the agenda of one study day (the only thing the catalogue doesn't hold). " +
    "The dates, hours, place, price and lecturers are in the catalogue - say those at once, without this tool. " +
    "Call it without saying anything first; never make up an answer it didn't give. Use only a day_id from the catalogue.",
  send_purchase_link:
    "Send the customer a purchase link for a study day, to the phone number on file. A customer who registers for several " +
    "study days gets them all in ONE call: day_id for the first and more_day_ids for the others - one WhatsApp for each, " +
    "one sentence at the end; a second call would come after the call is over. " +
    "Only after the customer clearly agreed to receive the link, in any wording - a question about the link, hesitation or " +
    "asking for an explanation is not agreement yet: answer it and wait. Then call it at once, saying nothing before it: the line itself plays " +
    "\"I'm sending you the link now\" while it is sent. Its answer comes when the sending is over and has the one sentence to say. " +
    "Never takes a phone number. registration: private only when the customer answered that they register privately (pay " +
    "themselves); through the company is send_company_form; asked for the link without answering - not_answered, and its answer says what next.",
  send_catalog:
    "Send the customer, on WhatsApp, the list of all the study days (dates, topics, Zoom or hotel), to the phone number " +
    "on file. For a customer with no study day in mind, after they agreed to get the list. Its answer says what to " +
    "offer next: a minute to look now while you wait on the line, or a callback in two business days " +
    "(callback_if_undecided) when they don't decide. Never read the whole list out instead. With relevant notes pass " +
    "from_notes: true - its answer then has only the first sentence, and you go on to the offer from the notes.",
  send_company_form:
    "The company pays for the customer (or their employees): send the registration form for companies on WhatsApp, " +
    "to the phone number on file, and note that a rep calls them back to complete it. Call it once the customer said " +
    "it goes through the company, saying nothing before it; its answer has the one sentence to say (say_he). " +
    "Pass the study day if one was chosen, and the others in more_day_ids - one call for all of them. Never give a phone number of the college or of a person.",
  schedule_callback:
    "Only when the customer clearly asked to be called back (garbled speech or talk in the background is no request: ask again). " +
    "Note the customer's request to be called back at the time they asked for (\"in N minutes\" -> in_minutes: N). It is a note for the team " +
    "that calls back - you have no calendar and see no one's schedule. If the time is outside business hours, " +
    "the response proposes an alternative - confirm it with the customer before ending.",
  request_human:
    "Note that a human rep should call the customer back, at the time the customer chose (requested_time / in_minutes, " +
    "or asap when they answered without a specific hour). Ask when first and wait for the answer: without a time the " +
    "hand-off is not noted (except other and course_interest). Reasons: wants a person, pays via a rep, a company purchase already in " +
    "process (company_purchase; a new registration through the company is send_company_form), " +
    "asks for a discount, asks about another course (course_interest), or asks something that is not in the knowledge base (other). It is not a live " +
    "transfer: the rep calls back the number on file - never ask for a phone number. With other and course_interest " +
    "the call goes on (e.g. the link can still be sent): other - only that question goes to the rep; course_interest - " +
    "pass the time if the customer said one, never ask for it.",
  end_call:
    "Only on a clear statement of the customer (garbled speech, a lone word or talk in the background is not one: ask them to repeat). " +
    "End the call. Its answer carries the closing sentence (say_he): say it word for word unless you already " +
    "said a closing sentence; never hang up in silence, except on voicemail. Pass the reason: completed, not_interested (the customer declined: " +
    "\"I'll get back to you\" / \"I'll think and call\" is not a refusal - ask when to call back instead, schedule_callback), do_not_call (asked to be removed), " +
    "voicemail (reached an answering machine - say nothing), already_registered, wrong_number. " +
    "not_interested, wrong_number and do_not_call: call it as soon as the customer says so, without confirming first - " +
    "its first answer asks you to check it with them once.",
};

export interface ToolDefinition {
  name: ToolName;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * JSON-Schema tool definitions for providers (ElevenLabs webhooks, LiveKit function tools).
 * day_id has no enum: the study days change in the dashboard while the bot runs; the prompt's catalogue
 * ({{day_catalog}}) lists the ids, and an unknown id gets unknown_day_id with the ids that exist.
 */
export function toolDefinitions(opts: ToolSchemaOptions): ToolDefinition[] {
  const schemas = buildToolInputSchemas(opts);
  return (Object.keys(schemas) as ToolName[]).map((name) => {
    const json = z.toJSONSchema(schemas[name], { target: "draft-7" }) as Record<string, unknown>;
    delete json.$schema;
    return { name, description: TOOL_DESCRIPTIONS[name], parameters: json };
  });
}
