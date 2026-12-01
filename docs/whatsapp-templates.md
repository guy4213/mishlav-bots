# WhatsApp templates for Texter (to create and get approved by Meta)

The bot sends them with `send_catalog` and `send_company_form` (apps/backend/src/tools/handlers.ts). Once Texter shows a
template as approved, its id goes into `config/settings.yaml` → `whatsapp.catalog.template` /
`whatsapp.company_form.template`. Until then the bot doesn't offer the list, and a rep brings the company form.

Both: language Hebrew (he). Body `{{1}}` = the customer's first name. A URL button whose link ends in `{{1}}`: the
file's name. The fixed part of the link (the button prefix in settings.yaml) is the public folder of the files:

    https://otimdvfajyywwkkwccyz.supabase.co/storage/v1/object/public/public-files/{{1}}

## 1. The list of study days

- Name: `mishlav_study_days_list`
- Category: Marketing (it offers the study days; Meta would reclassify it as such anyway)
- Body:

  > היי {{1}}, כמו שדיברנו בטלפון – זו רשימת כל ימי העיון לחשבי שכר 2027 של מכללת מישלב, מאושרים על ידי לשכת רואי החשבון. אפשר לבחור יום שמתאים ונחזור להרשמה. לשאלות: 03-5262135

- Example for `{{1}}` in the body: `דנה`
- Button: type URL (dynamic), text `לרשימת ימי העיון`, link as above, example for its `{{1}}`: `study-days-2027.jpg`

## 2. The company registration form

- Name: `mishlav_company_form`
- Category: Utility (a form the customer asked for on the call)
- Body:

  > היי {{1}}, כמו שדיברנו בטלפון – זה טופס ההרשמה לחברות לימי העיון לחשבי שכר של מכללת מישלב. ממלאים את פרטי המשתתפים, מסמנים את ימי העיון, חותמים עם חותמת החברה ושולחים למייל edena@mishlav.co.il. לשאלות: 03-5262135

- Example for `{{1}}` in the body: `דנה`
- Button: type URL (dynamic), text `לטופס ההרשמה`, link as above, example for its `{{1}}`: `company-registration-form-2027.pdf`

## After approval

Send Claude (or put in settings.yaml) each template's id as Texter shows it - e.g. `bulk_utility_448` for the purchase
link. Nothing else changes: the links and the button prefix are already in settings.yaml (v1.53).
