-- The Gemini Live model for every call (Guy, 1.12): 3.1 / 3.8 / 3.8 Extended, picked in the dashboard (סקירה → מודל
-- הבוט) once test calls show which is better. null: the server's PHONE_GEMINI_MODEL (else 3.1). A test call can try
-- another. Kept here, next to the voice, so a deploy keeps it.
alter table dialer_control add column if not exists model text;
