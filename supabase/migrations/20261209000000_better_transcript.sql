-- The transcript made again after the call (better-transcript.ts): the bot's lines as it said them, the customer's
-- from the recording by Gemini Flash (the live transcript mishears Hebrew as French / Spanish). calls.transcript then
-- holds the better one, calls.transcript_live the one made during the call.
-- transcript_status: 'improving' while it runs, 'improved' when done; null: the live one (none made, or it failed).
alter table calls add column if not exists transcript_live jsonb;
alter table calls add column if not exists transcript_status text;
