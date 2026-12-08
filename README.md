# Smiley collections desk — dashboard

The page the collections agent works in: https://smiley-finance.github.io/smiley-gvia/ (the old address yairecom.github.io/smiley-gvia redirects here)

Everything is in one file, `index.html` (HTML + CSS + JS, Hebrew, RTL). There is no build step. GitHub Pages serves `main` as is.

## How changes go live
1. Make a branch, edit `index.html`, push the branch.
2. Preview your branch, logged in with your own (agent) account:
   - locally: `python3 -m http.server 8000` in the repo folder → http://localhost:8000
   - or online: `https://raw.githack.com/smiley-finance/smiley-gvia/<your-branch>/index.html`
3. Open a Pull Request into `main`. Write in the description what changed and add a screenshot.
4. It goes live only after Yair approves and merges it. Direct pushes to `main` are blocked.

## What the page talks to
- Supabase project `pqlfvflccwccgsakovcj`, with the **anon** key that is already in the file (it is public by design). Never put any other key in this repo.
- Login = Supabase Auth (email + password). Accounts are created by Yair only.

Data you can **read** (logged in):
| table | what |
|---|---|
| `coll_cases` | one row per customer (key = `phone`, international format). Name, email, orders (jsonb), amount (agorot), payment link, letter, status, dates |
| `coll_events` | history per case |
| `coll_payments` | payments verified in Stripe, with the commission per payment |
| `coll_payouts` | which months' commission was paid |
| `coll_admins` | manager emails (decides what the page shows) |
| storage `coll-letters` | warning-letter PDFs (`createSignedUrl`) |

The **only write** the page can do is the RPC `coll_set_status(p_phone, p_status, p_note?, p_promise?, p_letter?)`.
Valid statuses (the server rejects anything else):
`חדש` / `נשלחה הודעה` / `בתהליך` / `בוצע – ממתין לאימות` / `נשלח מכתב התראה` / `סגור`.
`שולם – אומת` is set by the system only, when Stripe confirms a payment.

The status flow, the ready messages and the next-step logic are all in `index.html` (`next()`, `msgs()`).

## What is not here (and can't be changed from the page)
New cases, payment links, letters, payment verification, commission and subscription cancelling all run in a separate private engine on a schedule. Commission is calculated on the server from Stripe. Nothing in this page can change it.
Manager actions (marking a month's commission as paid) are checked on the server: `coll_mark_payout` refuses anyone who is not in `coll_admins`.

## Rules
- Keep everything working as it does now: same statuses, same buttons and the same automatic status change when a message is sent.
- No new external scripts except from `cdn.jsdelivr.net` / `cdnjs.cloudflare.com` with a pinned version.
- Don't send data anywhere except Supabase. No analytics or trackers.
- Test on your branch before opening the PR.

## The pages (tabs)
- **📊 סיכום**: the day / week / month at a glance (sent, paid, open).
- **👥 לקוחות**: every customer case. Clicking a card opens the customer panel (phases, history, orders, shipments, ready replies).
- **📧 מייל**: the email flow. A Round 1 / Round 2 switch, a board with one column per stage, the replies inbox and the log of sent emails.
- **📱 SMS**: the same board for SMS.
- **💬 וואטסאפ**: the WhatsApp flow, sent by hand (see below).
- **עמלות ושכר**: commission and pay (managers).

On every send page, a **send order** picker (amount high → low, low → high, newest → oldest, oldest → newest) decides the order of the board and of the **▶ סבב שליחה** send round (one customer after another). The choice is remembered in the browser.

## Email + SMS (CMS)
Stage 1 is sent by the agent. Stages 2–4 go out automatically (day 3, day 8 with the letter, day 11, all counted from stage 1), Sunday–Thursday 08:00–20:00 only, never on Shabbat or chagim. The scheduler runs every 15 minutes and sends at most 20 per run, so a large batch due at the same hour goes out over the next runs.
Each flow has its own status and history (`cms_cases`, `cms_events`, `cms_messages`); the old WhatsApp status in `coll_cases` is never changed by it. The page's writes for it are RPCs only (`cms_set_status`, `cms_set_sms_status`, `cms_set_r2_status`, `cms_set_wa_status`, `cms_set_switch`, `cms_reply_set`, `cms_set_cs_forward`); sending is done by the Supabase Edge Function `cms-send`.
Each channel has a main switch on its page (two clicks to change). Off = nothing goes out on that channel, including the automatic stages.

**Email Round 2**: the same 4 emails again, email only, starting automatically 7 days after Round 1 stage 4 for customers who still haven't paid. Its own status, history and switch (`email_r2`), shown on the 📧 page under "סבב 2".

**Customer replies** (📥 inbox on each page): `cms-inbox` reads the collections@ inbox (read only) every 15 minutes and sorts each reply into one of Yair's ready-reply types. The agent sends the ready reply from the dashboard (`cms-reply-send`), in the same Gmail thread. A reply never pauses the timer.

## WhatsApp (manual mode)
WhatsApp is sent **by hand** from the business WhatsApp (`WA_MANUAL = true` in `send.js`). The server never sends WhatsApp.
- **📲 פתח בוואטסאפ** opens the chat in the WhatsApp **app** (`whatsapp://send?phone=…&text=…`, not WhatsApp Web) with Yair's text already written. The agent sends it there, then clicks **✓ שלחתי** in the dashboard to log the stage. At stage 3, **📄 הורד את המכתב** downloads the letter to attach in the chat.
- Limits that protect the number: at most **40** WhatsApp stages a day for all agents together (`WA_DAY_CAP`, checked on the server too), one stage a day per customer, and no WhatsApp on a day the customer already got an email or SMS (one channel a day).
- **🔍 חיפוש לקוח** at the top of the page: search by name, phone, last 4 digits, order, email or tracking number. Clicking a result opens the customer panel.
- **Ready WhatsApp replies** in the customer panel (on the 💬 page): each reply is filled with the customer's name, amount and payment link, with 📲 open in WhatsApp, 📋 copy and **✓ סמן שנשלחה**. The mark is saved per customer (a `cms_events` row, flow `wa`, no status, written by `cms-reply-send` with `mark_used`) and every agent sees it as "✓ נשלחה DD.MM". It never changes a status or the timer. **↩ בטל סימון** undoes it.
- The Cloud API version (automatic sending through Meta, `cms-wa-hook`) is built but not in use while `WA_MANUAL` is true.

## Texts and send rules
The source is `supabase/functions/_shared/` (`templates.js`, `send.js`, `replies.js`). The Edge Functions use these files directly; `index.html` holds a copy. After editing them, run `python supabase/sync_index.py` to copy them into `index.html`. Never edit the copied block inside `index.html`.
Changes to a customer-facing text or link go to Yair first.

Server side (SQL, functions, setup steps, rollback): `supabase/README.md`. Nothing is sent while the `CMS_SENDING` secret is not `on`.
Preview with fake data: `cms-demo/README.md`.
