// Smiley CMS · send.js: THE source of the email/SMS send rules. Used by the Edge Functions and the demo (cms-demo/).
// After editing, run:  python supabase/sync_index.py   (copies it into index.html, which must stay one file).
// CMS · the send rules. This is the logic the Supabase Edge Function will run (here it runs in the mock).
// plan(c, stage, ctx) decides IF a stage may go out, to which channels, with which deadline and texts.
// Nothing is sent from here: the caller (fake server now, Edge Function later) does the sending.
//
// Flow: the agent sends stage 1 by hand. Stages 2-4 then go out AUTOMATICALLY on the day timer
// (a scheduler runs every 15 minutes on the server: autoPick() says what is due now).
// Sending window for every stage: Sunday-Thursday, 08:00-20:00 Israel time. Never Friday or Saturday.
//
// ctx = { log: [messages of this case], now: Date, ignoreQuiet: bool (test only),
//         only: "email"|"sms" = BACKUP SEND: resend just that channel of a stage that already went out, because it failed,
//         alone: "email"|"sms" = the agent chose ONE channel for this send (the stage itself moves as usual; emailOnly: true = alone "email"),
//         off: { email: bool, sms: bool } = MAIN SWITCH: that channel is turned off for every send (dashboard, table cms_switches) }
// log rows look like the planned table cms_messages:
//   { id, phone, stage, channel: "email"|"sms", to, subject, body, due, status: "queued"|"sent"|"delivered"|"failed"|"bounced", error, at }
(function (root) {
  const T = root.CMS_T;
  const DONE = "בוצע – ממתין לאימות", HOLD = "בבדיקה/המתנה";
  const DAY = 864e5;

  // Israel time parts (the server runs in UTC, the rules are Israeli)
  // il() and quiet() are cached per 15-minute slot (18.11.2026): the Intl calendar calls are slow, and the timer checks
  // thousands of slots per run (it crashed on the server's CPU limit). Israel's hour, day, weekday and every send-window
  // edge only change on a whole hour, so one answer per 15-minute slot is exact. Keeps at most a few thousand entries.
  const memo = (fn, cache = new Map()) => d => { const k = Math.floor(+d / 9e5); let v = cache.get(k);
    if (v === undefined) { if (cache.size > 20000) cache.clear(); v = fn(new Date(k * 9e5)); cache.set(k, v); } return v; };
  const il = memo(ilRaw);
  function ilRaw(now) {
    const p = Object.fromEntries(IL_PARTS.formatToParts(now).map(x => [x.type, x.value]));
    return { wd: p.weekday, h: Number(p.hour), day: `${p.year}-${p.month}-${p.day}` };
  }
  const ilDay = d => il(new Date(d)).day;
  // date formatters are made once (making one per call was the slowest part of drawing the dashboard)
  const IL_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jerusalem", weekday: "short", hour: "numeric", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit" });
  const IL_DATE = new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", day: "2-digit", month: "2-digit", year: "numeric" });
  const IL_HM = new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" });
  const fmt = d => IL_DATE.format(d).replace(/\//g, ".");

  // Israeli holidays (no sending all day), from the Hebrew calendar built into every browser and Deno: no list to update.
  // Yom tov days + Yom HaZikaron/Yom HaAtzmaut. The eve of Rosh Hashana, Yom Kippur, Sukkot, Pesach and Shavuot: nothing from 13:00.
  const HEB = new Intl.DateTimeFormat("en-u-ca-hebrew", { timeZone: "Asia/Jerusalem", month: "long", day: "numeric" });
  const hebDay = d => { const p = Object.fromEntries(HEB.formatToParts(d).map(x => [x.type, x.value])); return p.month + " " + p.day; };
  const HOLIDAYS = { "Tishri 1": "ראש השנה", "Tishri 2": "ראש השנה", "Tishri 10": "יום כיפור", "Tishri 15": "סוכות",
    "Tishri 22": "שמחת תורה", "Nisan 15": "פסח", "Nisan 21": "שביעי של פסח", "Sivan 6": "שבועות" };
  const EVES = { "Elul 29": "ערב ראש השנה", "Tishri 9": "ערב יום כיפור", "Tishri 14": "ערב סוכות", "Tishri 21": "ערב שמחת תורה",
    "Nisan 14": "ערב פסח", "Nisan 20": "ערב שביעי של פסח", "Sivan 5": "ערב שבועות" };
  // Yom HaAtzmaut is 5 Iyar, moved so it never touches Shabbat (Fri/Sat -> Thursday before, Monday -> Tuesday); Yom HaZikaron is the day before.
  function atzmaut(now) {
    const { wd } = il(now), hd = hebDay(now), back = n => hebDay(new Date(+now - n * DAY)), fwd = n => hebDay(new Date(+now + n * DAY));
    const isAtz = (wd === "Thu" && (hd === "Iyar 4" || hd === "Iyar 3")) ? (fwd(1) === "Iyar 5" || fwd(2) === "Iyar 5")
      : wd === "Tue" && hd === "Iyar 6" ? back(1) === "Iyar 5"
      : hd === "Iyar 5" && !["Fri", "Sat", "Mon"].includes(wd);
    if (isAtz) return "יום העצמאות";
    if (atzmautTomorrow(now)) return "יום הזיכרון";
    return null;
  }
  const atzmautTomorrow = now => { const t = new Date(+now + DAY), { wd } = il(t), hd = hebDay(t);
    return (wd === "Thu" && (hd === "Iyar 4" || hd === "Iyar 3") && (hebDay(new Date(+t + DAY)) === "Iyar 5" || hebDay(new Date(+t + 2 * DAY)) === "Iyar 5"))
      || (wd === "Tue" && hd === "Iyar 6" && hebDay(new Date(+t - DAY)) === "Iyar 5") || (hd === "Iyar 5" && !["Fri", "Sat", "Mon"].includes(wd)); };
  function holiday(now) {
    const hd = hebDay(now), { h } = il(now);
    if (HOLIDAYS[hd]) return `חג (${HOLIDAYS[hd]}): לא שולחים היום`;
    const n = atzmaut(now); if (n) return `${n}: לא שולחים היום`;
    if (EVES[hd] && h >= 13) return `${EVES[hd]}: לא שולחים אחרי 13:00`;
    return null;
  }

  // sending window: Sunday-Thursday 08:00-20:00. Friday + Saturday + Israeli holidays: nothing goes out.
  const quiet = memo(quietRaw);
  function quietRaw(now) {
    const { wd, h } = il(now);
    if (wd === "Fri" || wd === "Sat") return "סוף שבוע: שולחים רק בימים א׳–ה׳";
    const hol = holiday(now); if (hol) return hol;
    if (h < 8 || h >= 20) return "מחוץ לשעות: שולחים רק בין 08:00 ל-20:00";
    return null;
  }
  // the first moment from d (or now) that is inside the window, on a 15-minute step (the scheduler's rhythm)
  function nextWindow(d) {
    let t = new Date(Math.ceil(+new Date(d) / 9e5) * 9e5);
    for (let i = 0; i < 4 * 24 * 8 && quiet(t); i++) t = new Date(+t + 9e5);
    return t;
  }
  const WD = { Sun: "א׳", Mon: "ב׳", Tue: "ג׳", Wed: "ד׳", Thu: "ה׳", Fri: "ו׳", Sat: "ש׳" };
  const when = d => `יום ${WD[il(d).wd]} ${fmt(d).slice(0, 5)} ${IL_HM.format(d)}`;
  const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || ""));
  const validPhone = p => /^9725\d{8}$/.test(String(p || ""));                                // Israeli mobile, international format
  const isPaid = c => Number(c.paid_amount || 0) * 100 >= c.amount - 1;

  // the deadline the customer sees (13.12.2026, owner decision): ALWAYS counted from the moment the message is sent,
  // never copied from an earlier message, so no customer ever gets a date that has already passed.
  // Stages 1-2: 7 days from the send; stages 3-4: 14 days. Same for every flow, resends and Round 2.
  function dueFor(c, stage, log, now) {
    return fmt(new Date(+now + (stage <= 2 ? 7 : 14) * DAY));
  }

  // ---------- separate flows (16.11.2026): 📧 email and 📱 SMS each have their own stages, status, timer and history ----------
  // A flow sees ONLY its own channel's messages and its own status (email_status / sms_status). Deadlines stay shared,
  // so a customer never gets two different dates for the same stage. No flow given = the old shared behaviour.
  const STOP = ["סגור", DONE, HOLD, "בתהליך"];
  // sms_status is empty for every case from before the split: it then follows the email status if SMS already went out,
  // or if the email flow is paused / closed (so the SMS timer never restarts a case the agents stopped). Otherwise "חדש".
  function smsStatus(c, allLog) {
    if (c.sms_status) return c.sms_status;
    const e = c.email_status || "חדש";
    if (STOP.includes(e)) return e;
    return allLog.some(m => m.phone === c.phone && m.channel === "sms") ? e : "חדש";
  }
  const rnd = m => m.round || 1;                                 // null round = Round 1 (every message from before 05.12.2026)
  function view(c, allLog, flow) {
    const mine = allLog.filter(m => m.phone === c.phone && rnd(m) === 1);
    if (flow !== "email" && flow !== "sms" && flow !== "wa") return { c, log: mine };
    const log = mine.filter(m => m.channel === flow);
    if (flow === "email") return { c, log };
    if (flow === "wa") {                                          // 🟢 WhatsApp: its own status (wa_status), "חדש" until it moves
      const first = log.slice().sort((a, b) => a.at.localeCompare(b.at))[0];
      return { log, c: Object.assign({}, c, { email_status: c.wa_status || "חדש", email_touched_at: c.wa_touched_at || (first && first.at) || null, email_last_at: c.wa_last_at || null }) };
    }
    const first = log.slice().sort((a, b) => a.at.localeCompare(b.at))[0];
    return { log, c: Object.assign({}, c, { email_status: smsStatus(c, allLog),
      email_touched_at: c.sms_touched_at || (first && first.at) || (c.sms_status ? null : c.email_touched_at) || null,
      email_last_at: c.sms_last_at || null }) };
  }

  // 🚫 SIDE LIST (13.12.2026, owner): a customer who can't be reached on a channel (wrong / dead email, number not on
  // WhatsApp...) is put on that channel's side list by a clicker. That flow then stops for them: no click, no timer.
  // Per channel: cms_cases.unreach_<email|sms|wa>_at (null = in the flow). Round 2 is email, so it follows the email mark.
  const UNRN = { email: "במייל", sms: "ב-SMS", wa: "בוואטסאפ" };
  const unreach = (c, flow) => { const f = flow === "r2" ? "email" : flow; return f && UNRN[f] ? c["unreach_" + f + "_at"] || null : null; };
  const unreachErr = (c, flow) => unreach(c, flow) ? `הלקוח ברשימת הצד: לא ניתן להשיג אותו ${UNRN[flow === "r2" ? "email" : flow]}. להחזיר אותו לזרימה כדי לשלוח` : null;

  function plan(c, stage, ctx) {
    ctx = ctx || {};
    if (ctx.flow === "r2") return planR2(c, stage, ctx);
    if (ctx.flow === "wa") return planWa(c, stage, ctx);
    const flow = ctx.flow === "email" || ctx.flow === "sms" ? ctx.flow : null;
    const all = (ctx.log || []).filter(m => m.phone === c.phone && rnd(m) === 1);
    const V = view(c, all, flow);
    c = V.c;
    const now = ctx.now || new Date(), log = V.log;
    if (flow) ctx = Object.assign({}, ctx, { alone: flow, emailOnly: false });     // a flow sends its own channel only
    const errors = [], warnings = [];
    const sent = s => log.some(m => m.stage === s && m.status !== "failed");

    // 1. the case. The email/SMS flow has its OWN status (email_status), separate from the WhatsApp status.
    //    Shared between the flows: the customer details, and a payment verified in Stripe (it ends both).
    const st = c.email_status || "חדש", FN = flow === "sms" ? "ה-SMS" : flow === "email" ? "המייל" : "המייל/SMS";
    if (unreachErr(c, flow)) errors.push(unreachErr(c, flow));
    if (st === "סגור") errors.push(`התיק סגור בזרימת ${FN}`);
    if (isPaid(c) || String(c.status).startsWith("שולם")) errors.push("התיק שולם (אומת ב-Stripe)");
    if (st === DONE) errors.push("הלקוח אמר ששילם: ממתינים לאימות התשלום");
    if (st === HOLD) errors.push("התיק בבדיקה/המתנה");
    if (c.status && c.status !== "חדש") warnings.push(`לידיעה: בוואטסאפ הלקוח בסטטוס "${c.status}" (זרימה נפרדת)`);
    // 2. the stage
    const only = ctx.only === "email" || ctx.only === "sms" ? ctx.only : null;
    if (only && flow && only !== flow) errors.push("שליחה חוזרת רק לערוץ של הזרימה הזו");
    const bad = st2 => st2 === "failed" || st2 === "bounced";
    if (only) {
      // backup send: the stage went out, but this one channel failed. Resend only it, same texts (deadline counted fresh from now).
      const mine = log.filter(m => m.stage === stage && m.channel === only);
      if (!log.some(m => m.stage === stage)) errors.push(`שלב ${stage} עוד לא נשלח. שליחה חוזרת רק לשלב שכבר יצא`);
      else if (mine.some(m => !bad(m.status))) errors.push(`ה${only === "email" ? "מייל" : "-SMS"} של שלב ${stage} נשלח / נמסר: אין מה לשלוח שוב`);
      else if (!mine.length) errors.push(`בשלב ${stage} לא נשלח ${only === "email" ? "מייל" : "SMS"} בכלל`);
      if (only === "email" && mine.some(m => m.status === "bounced" && String(m.to || "").toLowerCase() === String(c.email || "").toLowerCase()))
        errors.push("המייל חזר מהכתובת הזו (כתובת שגויה). קודם לתקן את כתובת המייל של הלקוח");
    } else {
      if (sent(stage)) errors.push(`שלב ${stage} כבר נשלח ללקוח הזה`);
      if (log.some(m => m.status !== "failed" && ilDay(m.at) === il(now).day)) errors.push("כבר נשלחה ללקוח הודעה היום. שלב אחד ביום לכל היותר");
    }
    if (stage === 2 && st === "חדש" && !sent(1)) errors.push("קודם לשלוח את הפנייה הראשונה (שלב 1)");
    if (stage === 3 && !c.letter_path) errors.push("מכתב ההתראה עוד לא מוכן (אין PDF)");
    if (stage === 4 && st !== "נשלח מכתב התראה" && !sent(3)) errors.push("קודם לשלוח את מכתב ההתראה (שלב 3)");
    // 3. when
    const q = quiet(now);
    if (q) (ctx.ignoreQuiet ? warnings : errors).push(q + (ctx.ignoreQuiet ? " (מצב בדיקה: מתעלמים)" : ""));
    // 4. the channels
    let email = validEmail(c.email), sms = validPhone(c.phone);
    // HARD BOUNCE guard (22.11.2026): a previous email to the address the customer STILL has came back (bounced). Stop emailing
    // that dead address — the SMS flow keeps running, and fixing the customer's email address resumes it. A backup resend (only) keeps its own check below.
    const emailBouncedSame = email && all.some(m => m.channel === "email" && m.status === "bounced" && String(m.to || "").toLowerCase() === String(c.email || "").toLowerCase());
    if (emailBouncedSame && !only) email = false;
    const off = ctx.off || {};
    const alone = only ? null : ctx.alone === "email" || ctx.alone === "sms" ? ctx.alone : ctx.emailOnly ? "email" : null;   // agent's choice in the send window
    let hasEmail = email && !(off.email && !only) && alone !== "sms";   // the texts still say "we also emailed you" on an SMS-only resend (not when no email goes out now)
    // SMS flow: the SMS says "the details are in your email" only if an email of this stage (or earlier) really went out
    if (flow === "sms") hasEmail = all.some(m => m.channel === "email" && m.stage <= stage && m.status !== "failed" && m.status !== "bounced");
    if (only === "email") { if (!email) errors.push("אין כתובת מייל תקינה ללקוח"); sms = false; }
    if (only === "sms") { if (!sms) errors.push("אין מספר נייד ישראלי תקין"); email = false; }
    if (alone === "email") { if (!email) errors.push(emailBouncedSame ? "המייל של הלקוח חזר (bounce) מהכתובת הזו: לא שולחים מייל עד שהכתובת תתוקן. ה-SMS ממשיך בנפרד" : "אין כתובת מייל תקינה: אי אפשר לשלוח מייל בלבד"); sms = false; }
    if (alone === "sms") { if (!sms) errors.push("אין מספר נייד ישראלי תקין: אי אפשר לשלוח SMS בלבד"); email = false; }
    if (!only && !alone && !email) warnings.push(emailBouncedSame ? "המייל של הלקוח חזר (bounce) מהכתובת הזו: יישלח SMS בלבד עד שהכתובת תתוקן" : c.email ? `כתובת המייל לא תקינה (${c.email}): יישלח SMS בלבד` : "אין מייל ללקוח: יישלח SMS בלבד. כדאי להמשיך בוואטסאפ");
    if (!only && !alone && !sms) warnings.push("מספר הטלפון אינו נייד ישראלי: יישלח מייל בלבד");
    if (!only && !alone && !email && !sms) errors.push("אין מייל ואין נייד תקין: אי אפשר לשלוח");
    // main switch: a channel that is off is skipped, whatever was chosen above
    if (off.email && email) { email = false; warnings.push("📧 המייל כבוי במתג הראשי: לא יישלח מייל"); }
    if (off.sms && sms) { sms = false; warnings.push("💬 ה-SMS כבוי במתג הראשי: לא יישלח SMS"); }
    if ((off.email || off.sms) && !email && !sms && !errors.length) errors.push("אין ערוץ פתוח לשליחה: הערוץ כבוי במתג הראשי");
    if (log.some(m => m.channel === "email" && (m.status === "failed" || m.status === "bounced"))) warnings.push("מייל קודם ללקוח הזה חזר (נכשל). לבדוק את הכתובת");

    const due = dueFor(c, stage, flow ? all : log, now);   // fresh from the send time, also for a resend / the other flow's same stage
    const msg = T.render(c, stage, { due, hasEmail, now });
    if (sms && msg.smsInfo.parts > 2) warnings.push(`ה-SMS ארוך: ${msg.smsInfo.parts} חלקים`);
    return { ok: errors.length === 0, errors, warnings, stage, due, channels: { email, sms },
             to: { email: email ? c.email : null, sms: sms ? c.phone : null }, msg, statusAfter: T.STATUS_AFTER[stage], only, alone, emailOnly: alone === "email", flow, flowStatus: st };
  }

  // where a customer stands in the 4 stages, and when the next one is due (same days as the WhatsApp flow):
  // Email/SMS timer (the user's decision 12.11.2026): stage 1 (agent) day 0 -> stage 2 day 3 -> stage 3 letter day 8 -> stage 4 day 11.
  // All counted from the day stage 1 was sent. (The WhatsApp flow keeps its own timing.)
  // Uses ONLY the email/SMS flow: its log and its own status (email_status). The WhatsApp status is not used here.
  // 💬 WhatsApp MANUAL mode (06.12.2026, owner: no Meta connection). Every stage is a clicker's job: the dashboard
  // opens the chat in WhatsApp with Yair's text, the clicker sends it from the business phone and clicks "sent".
  // Nothing is ever sent by the server, so the timer never picks WhatsApp. Set to false once Meta (Cloud API) is connected.
  const WA_MANUAL = true;
  const WA_DAY_CAP = 40;          // 💬 most WhatsApp stages logged per day (all clickers together): a calm, human pace for one number
  function track(c, allLog, now, flow) {
    now = now || new Date();
    if (flow === "r2") return trackR2(c, allLog, now);
    const V = view(c, allLog, flow); c = V.c;
    const log = V.log.sort((a, b) => a.at.localeCompare(b.at));
    const ok = log.filter(m => m.status !== "failed");
    const at = s => { const m = ok.find(x => x.stage === s); return m ? new Date(m.at) : null; };
    const st = c.email_status || "חדש";
    let stage = Math.max(0, ...ok.map(m => m.stage));
    if (!stage && st === "נשלח מכתב התראה") stage = 3;              // the agent moved the email status by hand
    else if (!stage && st === "נשלחה הודעה") stage = 1;
    const s1 = at(1) || (c.email_touched_at && new Date(c.email_touched_at)), s3 = at(3) || (st === "נשלח מכתב התראה" && c.email_last_at && new Date(c.email_last_at));
    const closed = st === "סגור" || isPaid(c) || String(c.status).startsWith("שולם");
    const waiting = st === DONE || st === HOLD;
    const talking = st === "בתהליך";                            // in a conversation with the customer: no automatic next stage
    const side = !!unreach(c, flow);                             // 🚫 on this channel's side list: the flow stops
    const plus = (d, n) => d ? new Date(+d + n * DAY) : now;
    let next = null, due = null;
    if (!closed && !waiting && !talking && !side && stage < 4) {
      next = stage + 1;
      due = next === 1 ? now : next === 2 ? plus(s1, 3) : next === 3 ? plus(s1, 8) : plus(s1, 11);
    }
    const last = log[log.length - 1] || null, lastStage = last ? log.filter(m => m.stage === last.stage) : [];
    const man = flow === "wa" && WA_MANUAL;
    const auto = !man && !!next && next >= 2;                       // stages 2-4 go out by themselves (not in 💬 manual mode)
    const sendAt = auto ? nextWindow(due > now ? due : now) : null;   // when the scheduler will actually send it
    return {
      stage, next, due, dueNow: !!due && due <= now, auto, sendAt, sendAtText: sendAt ? when(sendAt) : null,
      manualDue: next === 1 || (man && !!due && due <= now),         // stage 1 waits for an agent's click (💬 manual: every due stage)
      blocked: next === 3 && !c.letter_path ? "מכתב בהכנה" : null,
      lastAt: last ? new Date(last.at) : null,
      email: (lastStage.find(m => m.channel === "email") || {}).status || null,     // delivery of the last stage, per channel
      sms: (lastStage.find(m => m.channel === "sms") || {}).status || null,
      failed: log.some(m => m.status === "failed" || m.status === "bounced"),
      closed, waiting, talking, side, sideAt: unreach(c, flow), status: st, count: log.length, flow: flow || null,
    };
  }


  // ---------- EMAIL ROUND 2 (05.12.2026, owner's decision) ----------
  // Round 2 = THE SAME 4 EMAILS AS ROUND 1, sent again (owner: "same emails, just going through the batching again").
  // EMAIL ONLY. Every customer who still hasn't paid enters it automatically 7 days after Round 1 stage 4.
  //   R2-1 = Round 1 stage 4 + 7 days -> template 1 (first message, new 7-day deadline)
  //   R2-2 = R2-1 + 3 days            -> template 2 (reminder, same deadline as R2-1)
  //   R2-3 = R2-1 + 8 days            -> template 3 (warning letter + PDF, new 14-day deadline)
  //   R2-4 = R2-1 + 11 days           -> template 4 (final reminder, same deadline as R2-3)
  // Same days, texts and deadlines as Round 1; all 4 go out by themselves (timer) inside the same window.
  // Its own status (r2_status) and switch (email_r2, starts OFF).
  // A customer who paid, is closed / waiting / on hold / talking in Round 1, or bounced, never enters Round 2.
  const R2 = { after: 7, at: { 2: 3, 3: 8, 4: 11 }, tpl: { 1: 1, 2: 2, 3: 3, 4: 4 },
    status: T.STATUS_AFTER, names: T.NAMES };
  const okSent = m => m.status !== "failed" && m.status !== "bounced";
  function r2Parts(c, allLog) {
    const mine = allLog.filter(m => m.phone === c.phone);
    const r1 = mine.filter(m => rnd(m) === 1 && m.channel === "email"), log = mine.filter(m => rnd(m) === 2 && m.channel === "email")
      .sort((a, b) => a.at.localeCompare(b.at));
    const r1s4 = r1.filter(m => m.stage === 4 && okSent(m)).map(m => m.at).sort()[0] || null;
    return { r1, log, r1s4: r1s4 ? new Date(r1s4) : null, st: c.r2_status || "חדש", r1st: c.email_status || "חדש" };
  }
  function planR2(c, stage, ctx) {
    const now = ctx.now || new Date(), errors = [], warnings = [];
    const all = (ctx.log || []).filter(m => m.phone === c.phone);
    const { log, r1s4, st, r1st } = r2Parts(c, all);
    const sent = s => log.some(m => m.stage === s && okSent(m));
    const only = ctx.only === "email" ? "email" : null;
    if (![1, 2, 3, 4].includes(stage)) errors.push("שלב לא תקין");
    if (isPaid(c) || String(c.status).startsWith("שולם")) errors.push("התיק שולם (אומת ב-Stripe)");
    if (STOP.includes(r1st)) errors.push(`בסבב 1 התיק בסטטוס "${r1st}": לא נכנס לסבב 2`);
    if (st === "סגור") errors.push("סבב 2 סגור לתיק הזה");
    if (unreachErr(c, "r2")) errors.push(unreachErr(c, "r2"));
    if (st === DONE) errors.push("הלקוח אמר ששילם: ממתינים לאימות התשלום");
    if (st === HOLD) errors.push("סבב 2 בבדיקה/המתנה");
    if (st === "בתהליך") errors.push("בשיחה עם הלקוח: אין שליחה אוטומטית");
    if (only) {
      if (!log.some(m => m.stage === stage)) errors.push(`סבב 2 שלב ${stage} עוד לא נשלח`);
      else if (log.some(m => m.stage === stage && okSent(m))) errors.push(`סבב 2 שלב ${stage} נשלח: אין מה לשלוח שוב`);
    } else {
      if (sent(stage)) errors.push(`סבב 2 שלב ${stage} כבר נשלח ללקוח הזה`);
      if (all.some(m => m.channel === "email" && m.status !== "failed" && ilDay(m.at) === il(now).day)) errors.push("כבר נשלח ללקוח מייל היום. שלב אחד ביום לכל היותר");
      if (stage === 1 && !r1s4) errors.push("סבב 1 עוד לא הסתיים (שלב 4 לא נשלח)");
      if (stage === 1 && r1s4 && +now < +r1s4 + R2.after * DAY) errors.push(`סבב 2 מתחיל ${R2.after} ימים אחרי שלב 4`);
      if (stage > 1 && !sent(stage - 1)) errors.push(`קודם לשלוח את סבב 2 שלב ${stage - 1}`);
    }
    const tpl = R2.tpl[stage];
    if (tpl === 3 && !c.letter_path) errors.push("מכתב ההתראה עוד לא מוכן (אין PDF)");
    const q = quiet(now);
    if (q) (ctx.ignoreQuiet ? warnings : errors).push(q + (ctx.ignoreQuiet ? " (מצב בדיקה: מתעלמים)" : ""));
    let email = validEmail(c.email);
    if (!email) errors.push("אין כתובת מייל תקינה: סבב 2 הוא מייל בלבד");
    const bounced = email && all.some(m => m.channel === "email" && m.status === "bounced" && String(m.to || "").toLowerCase() === String(c.email || "").toLowerCase());
    if (bounced && !only) { email = false; errors.push("המייל של הלקוח חזר (bounce) מהכתובת הזו: לא שולחים עד שהכתובת תתוקן"); }
    const off = ctx.off || {};
    if ((off.email || off.email_r2) && email) { email = false; errors.push("📧 סבב 2 כבוי במתג הראשי"); }
    // deadlines exactly like Round 1: fresh from the send time (7 days for R2-1/R2-2, 14 for R2-3/R2-4)
    const due = dueFor(c, stage, log, now);
    const msg = T.render(c, tpl, { due, hasEmail: true, now });
    return { ok: errors.length === 0, errors, warnings, stage, round: 2, tpl, due, channels: { email, sms: false },
             to: { email: email ? c.email : null, sms: null }, msg, statusAfter: R2.status[stage], only, alone: "email", emailOnly: true, flow: "r2", flowStatus: st };
  }
  function trackR2(c, allLog, now) {
    const { log, r1s4, st, r1st } = r2Parts(c, allLog);
    const ok = log.filter(okSent), at = s => { const m = ok.find(x => x.stage === s); return m ? new Date(m.at) : null; };
    const stage = Math.max(0, ...ok.map(m => m.stage));
    const closed = st === "סגור" || isPaid(c) || String(c.status).startsWith("שולם") || STOP.includes(r1st);
    const waiting = st === DONE || st === HOLD, talking = st === "בתהליך";
    const bounced = log.concat(allLog.filter(m => m.phone === c.phone && m.channel === "email")).some(m => m.status === "bounced" && String(m.to || "").toLowerCase() === String(c.email || "").toLowerCase());
    let next = null, due = null;
    const side = !!unreach(c, "r2");
    if (r1s4 && !closed && !waiting && !talking && !side && !bounced && validEmail(c.email) && stage < 4) {
      next = stage + 1; const s1 = at(1);
      due = next === 1 ? new Date(+r1s4 + R2.after * DAY) : s1 ? new Date(+s1 + R2.at[next] * DAY) : null;
    }
    const last = log[log.length - 1] || null;
    const sendAt = due ? nextWindow(due > now ? due : now) : null;
    return { stage, next, due, dueNow: !!due && due <= now, auto: !!next, sendAt, sendAtText: sendAt ? when(sendAt) : null, manualDue: false,
      blocked: next && R2.tpl[next] === 3 && !c.letter_path ? "מכתב בהכנה" : null, lastAt: last ? new Date(last.at) : null,
      email: last ? last.status : null, sms: null, failed: log.some(m => m.status === "failed" || m.status === "bounced"),
      closed, waiting, talking, side, sideAt: unreach(c, "r2"), status: st, count: log.length, flow: "r2", round: 2, eligible: !!r1s4 };
  }

  // ---------- 🟢 WHATSAPP (Cloud API, 06.12.2026, owner's decision): run like the email flow ----------
  // Stage 1 = the clicker's click in the dashboard; stages 2-4 automatic on the same days (3 / 8 / 11) and window.
  // Texts = Yair's SMS texts as Meta-approved templates (templates.js wa()). Own status wa_status, switch 'wa' (starts OFF).
  // Pacing (cms-send): a few WhatsApp messages per 15-minute run with random gaps and a daily cap, so the number's
  // quality rating is protected. This is volume control on Meta's official API, not hiding anything.
  function planWa(c, stage, ctx) {
    const now = ctx.now || new Date(), errors = [], warnings = [];
    const all = (ctx.log || []).filter(m => m.phone === c.phone && rnd(m) === 1);
    const V = view(c, all, "wa"), log = V.log, st = V.c.email_status || "חדש";
    const sent = s => log.some(m => m.stage === s && m.status !== "failed");
    const only = ctx.only === "wa" ? "wa" : null;
    if (![1, 2, 3, 4].includes(stage)) errors.push("שלב לא תקין");
    if (st === "סגור") errors.push("התיק סגור בזרימת הוואטסאפ");
    if (unreachErr(c, "wa")) errors.push(unreachErr(c, "wa"));
    if (isPaid(c) || String(c.status).startsWith("שולם")) errors.push("התיק שולם (אומת ב-Stripe)");
    if (st === DONE) errors.push("הלקוח אמר ששילם: ממתינים לאימות התשלום");
    if (st === HOLD) errors.push("התיק בבדיקה/המתנה");
    if (only) {
      if (!log.some(m => m.stage === stage)) errors.push(`שלב ${stage} עוד לא נשלח בוואטסאפ`);
      else if (log.some(m => m.stage === stage && m.status !== "failed")) errors.push(`הוואטסאפ של שלב ${stage} נשלח: אין מה לשלוח שוב`);
    } else {
      if (sent(stage)) errors.push(`שלב ${stage} כבר נשלח בוואטסאפ ללקוח הזה`);
      if (log.some(m => m.status !== "failed" && ilDay(m.at) === il(now).day)) errors.push("כבר נשלחה ללקוח הודעת וואטסאפ היום. שלב אחד ביום לכל היותר");
      // 13.12.2026 owner decision: email/SMS and WhatsApp may go out on the same day (the old "one channel a day" rule is gone)
      if (stage > 1 && !sent(stage - 1) && !(stage === 4 && st === "נשלח מכתב התראה")) errors.push(`קודם לשלוח את שלב ${stage - 1} בוואטסאפ`);
    }
    if (stage === 3 && !c.letter_path) errors.push("מכתב ההתראה עוד לא מוכן (אין PDF)");
    const q = quiet(now);
    if (q) (ctx.ignoreQuiet ? warnings : errors).push(q + (ctx.ignoreQuiet ? " (מצב בדיקה: מתעלמים)" : ""));
    let wa = validPhone(c.phone);
    if (!wa) errors.push("אין מספר נייד ישראלי תקין");
    if (!WA_MANUAL && (ctx.off || {}).wa && wa) { wa = false; errors.push("🟢 הוואטסאפ כבוי במתג הראשי"); }
    // a fresh deadline from the send time, like Round 1 (never another flow's older date)
    const due = dueFor(c, stage, all, now);
    const msg = T.render(c, stage, { due, hasEmail: false, now });
    return { ok: errors.length === 0, errors, warnings, stage, due, channels: { email: false, sms: false, wa }, to: { wa: wa ? c.phone : null },
             msg, statusAfter: T.STATUS_AFTER[stage], only, alone: "wa", flow: "wa", flowStatus: st };
  }

  // the scheduler: which automatic stages (2-4) go out right now. Same rules as a manual send (plan), plus the window.
  function autoPick(cases, allLog, now, opt) {
    now = now || new Date(); opt = opt || {};
    if (opt.flow === "wa" && WA_MANUAL) return [];                  // 💬 manual: the server never sends WhatsApp
    if (quiet(now) && !opt.ignoreQuiet) return [];
    return cases.map(c => ({ c, t: track(c, allLog, now, opt.flow) }))
      .filter(({ t }) => t.auto && t.dueNow && !t.blocked)
      .map(({ c, t }) => ({ c, stage: t.next, flow: opt.flow || null, plan: plan(c, t.next, { log: allLog, now, ignoreQuiet: opt.ignoreQuiet, flow: opt.flow, off: opt.off }) }))
      .filter(x => x.plan.ok);
  }

  root.CMS_SEND = { unreach, UNRN, WA_MANUAL, WA_DAY_CAP, R2, plan, track, autoPick, smsStatus, view, quiet, holiday, nextWindow, when, validEmail, validPhone, fmt };
})(typeof window !== "undefined" ? window : globalThis);
