# CMS server: email + SMS for the collections desk

Built to fit how the desk works today:
- The page stays **one file** (`index.html`), no build step, no new external scripts, no keys except the public anon key.
- Agents only **read** tables; the only page write is an **RPC** (`cms_set_status`, like `coll_set_status`).
- Sending runs on the **server** (Supabase Edge Functions). The SMTP and SMS keys live only in Supabase secrets.
- **Nothing existing is changed.** Everything new is named `cms_*`. `coll_*` tables, the WhatsApp flow and the private engine are untouched. The email flow keeps its own status in `cms_cases`, not in `coll_cases`.
- One command undoes it all: `rollback.sql`.

## What it adds
| piece | what |
|---|---|
| `migrations/..._cms_tables.sql` | tables `cms_cases` (email/SMS status per customer), `cms_messages` (every email/SMS), `cms_events` (history), `cms_runs` (scheduler log). Logged-in read only. RPC `cms_set_status`. A unique index stops a stage being sent twice. |
| `migrations/..._cms_cron.sql` | pg_cron every 15 min → `cms-send` with `{"auto":true}`. Runs with nobody logged in. |
| `functions/cms-send` | agent click (stage 1, or any stage early) + the scheduler (stages 2–4). Runs the same rules as the page (`send.js`). |
| `functions/cms-report` | Sendy delivery reports (signed webhook: delivered / undelivered / failed). |
| `functions/cms-bounce` | every 15 min (cron `cms-bounce`): reads the collections@ mailbox READ ONLY over IMAP (same app password), finds Gmail bounces, sets the email row to `bounced` (shown as "חזר") and adds a note to the customer's history. Sends nothing. `{"dry":true}` = report only. |
| `migrations/..._cms_bounces.sql` | status `bounced` + the `cms-bounce` cron. |
| `functions/cms-health` | the connection dot in the header. Sends nothing. |
| `migrations/..._cms_resend.sql` | a bounced or failed email no longer blocks sending that stage again (after the address is fixed). |
| `migrations/..._cms_switches.sql` | table `cms_switches` + RPC `cms_set_switch`: the main on/off switch per channel. |
| `migrations/..._cms_sms_flow.sql` | SMS as its own flow: `sms_status` / `sms_touched_at` / `sms_last_at` + RPC `cms_set_sms_status`. |
| `migrations/..._live_updates.sql` | Realtime on the desk's tables, so the open dashboard refreshes itself. Settings only. |
| `migrations/..._commission_backfill.sql` | one-time commission mark for manual email/SMS sends, backed up in `cms_backfill_commission`. |
| `migrations/..._cms_replies.sql` (+ `_reply_out`, `_replies_retsub`) | table `cms_replies` (customers' replies), RPC `cms_reply_set`, cron `cms-inbox`, reply-sent columns, the "return / cancel subscription" type. |
| `migrations/..._cms_cs_forward.sql` | "forwarded to customer service" tag + RPC `cms_set_cs_forward`. A tag only: no status or timer change. |
| `migrations/..._cms_stage4_active_status.sql` | status "תזכורת אחרונה נשלחה", so stage-4 cases stay on the board. |
| `migrations/..._cms_keepalive_cron.sql` | cron `cms-keepalive` every 4 min: a light read-only ping that stops the API freezing on quiet weekends. |
| `migrations/..._cms_email_round2.sql` | email Round 2: `round` on `cms_messages` / `cms_events` (null = Round 1), `r2_*` columns, RPC `cms_set_r2_status`, switch `email_r2` (starts off). |
| `migrations/..._cms_whatsapp_cloud.sql` | WhatsApp as its own flow: `wa_*` columns, RPC `cms_set_wa_status`, switch `wa`, channel/flow `wa`. |
| `functions/cms-inbox` | every 15 min (cron `cms-inbox`): reads the collections@ inbox READ ONLY, matches each reply to a customer, sorts it by type, saves it in `cms_replies`. Sends nothing, never pauses the timer. |
| `functions/cms-reply-send` | the agent's "send ready reply" (same Gmail thread, text built on the server from `replies.js`), and `mark_used`: saves the ✓ "ready WhatsApp reply sent" mark as a `cms_events` row (flow `wa`, no status). Never changes a status or the timer. |
| `functions/cms-wa-hook` | Meta's WhatsApp webhook (Cloud API): delivery reports, customer replies, quality drop → switch off. Not in use while WhatsApp is manual (`WA_MANUAL`). |
| `functions/_shared` | `templates.js` + `send.js` + `replies.js`: the texts and rules. `index.html` holds a copy: after editing, run `python supabase/sync_index.py`. |

## Timer and window (same as the page)
Stage 1 is the agent's click. Then stage 2 goes out on day 3, stage 3 (the letter, PDF from `coll-letters`) on day 8, and stage 4 on day 11 (all counted from stage 1).
The scheduler (`cms-auto`, every 15 min) sends at most 20 messages per run (`MAX_PER_RUN` in `cms-send`); the rest wait for the next run.
Email Round 2 uses the same days, counted from its own stage 1, which starts 7 days after Round 1 stage 4 (`R2` in `send.js`).
WhatsApp is manual (`WA_MANUAL`): the scheduler never sends it. The agent logs each stage; the server caps it at 40 a day (`WA_DAY_CAP`).
Sending only happens Sunday–Thursday, 08:00–20:00 Israel time. Nothing goes out on Friday, Saturday, chagim or Yom HaZikaron/HaAtzmaut, or after 13:00 on a chag eve.
`בתהליך`, `בבדיקה/המתנה` and `בוצע – ממתין לאימות` pause the timer. A payment verified in Stripe ends it.

## Setup on the TEST project first (step by step)
1. Run `migrations/20261112000001_cms_tables.sql` in the SQL editor.
2. Add these Edge Function secrets in Settings → Edge Functions → Secrets:
   - `GMAIL_USER` = the collections@ address. `GMAIL_APP_PASSWORD` = its 16-letter app password (2-step verification must be on).
   - `CRON_SECRET` and `WEBHOOK_SECRET` = two long random strings.
   - **`CMS_TEST_TO`** = your own email and phone (`9725XXXXXXXX`), comma separated. **While this is set, nobody else can receive anything.**
   - SMS (Sendy, sendy.co.il): `SMS_PROVIDER=sendy`, `SMS_TOKEN` (API token from Sendy → Developers), `SMS_SENDER` (an approved sender exactly as Sendy lists it).
   - Sendy → Developers → Webhooks: URL `https://<project-ref>.supabase.co/functions/v1/cms-report`, events message.sent / delivered / undelivered / failed. Put Sendy's signing secret (`whsec_…`) in `WEBHOOK_SECRET`.
3. Deploy: `supabase functions deploy cms-send cms-report cms-health cms-bounce cms-inbox cms-reply-send cms-wa-hook` (`config.toml` sets the login checks).
4. Store the two scheduler values in the vault (see the top of `..._cms_cron.sql`), then run that file.
5. The page (`index.html` in this repo) is already connected: it reads the `cms_*` tables and calls the functions.
6. Test with your own details only. Go through stage 1 → 2 → 3 → 4, the window, a bounce, and a duplicate click.
7. Go live: delete `CMS_TEST_TO`.

Stop the scheduler any time: `select cron.unschedule('cms-auto');`. Remove everything: `rollback.sql`.

## Not verified yet
- **Email bounces:** handled by `cms-bounce` (since 13.11.2026). Matched by the `X-CMS-Id` header on every email, or the original Message-ID. A bounced email still counts as "stage sent" (the SMS usually went out); the agent fixes the address.
- SMS: written from Sendy's public docs (sendy.co.il/docs). First real send happens in the fake-customer test.
