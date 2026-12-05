// CMS · cms-send
// 1. Agent clicks "שלח" in the dashboard:  SB.functions.invoke("cms-send", { body: { phone, stage } })  (logged-in agent)
//    Backup send of one failed channel:     { phone, stage, only: "email" | "sms" }
//    One channel only (agent's choice):     { phone, stage, alone: "email" | "sms" }   (old: email_only: true)
//    EMAIL ROUND 2 (05.12.2026):           { phone, stage, flow: "r2" }  -> Round 2 stage (email only, Yair's templates)
//    SEPARATE FLOWS (16.11.2026):            { phone, stage, flow: "email" | "sms" }  -> that flow's stage, status and channel only
//    (no flow = the old shared behaviour, so a dashboard page still open from before keeps working)
// 2. The scheduler (pg_cron, every 15 min):  POST {"auto": true} with header x-cms-cron = CRON_SECRET
//    -> sends every stage 2-4 that is due now, inside the window (Sun-Thu 08:00-20:00 Israel time, no holidays).
// Every send runs the same rules as the dashboard (send.js plan()), so the server can't be talked into skipping one.
import { admin, agent, json, loadCase, loadLog, loadOpenCases, R, sendStage, sendWaStage, env, testMode, sendingOn, isTestRecipient, switchesOff } from "../_shared/cms.ts";

const MAX_PER_RUN = 20;
// 🟢 WhatsApp pacing (protects the number's quality rating on Meta): a few per run, random gaps, a daily cap.
// Runs every 15 minutes in the window -> at most ~16 a hour. Raise WA_DAILY_CAP slowly (secret) as Meta raises the number's tier.
const WA_PER_RUN = () => 2 + Math.floor(Math.random() * 3);          // 2-4 per run
const WA_GAP_MS = () => 15000 + Math.floor(Math.random() * 25000);   // 15-40 s between two WhatsApp messages
const WA_DAILY_CAP = () => Number(env("WA_DAILY_CAP")) || 150;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));                                       // stays well inside the function time limit; the rest go next run

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json(req, "ok");
  if (req.method !== "POST") return json(req, { ok: false, error: "POST only" }, 405);
  const sb = admin(), now = new Date();
  // deno-lint-ignore no-explicit-any
  const body: any = await req.json().catch(() => ({}));

  // ---------- TEST ONLY: run one stage (or the timer) for a test customer, any day/hour ----------
  // Allowed only with the server's own key (x-cms-cron), only in test mode, and only when BOTH the customer's
  // email and phone are in CMS_TEST_TO. Real customers can never pass this check.
  if (body.test) {
    if (!env("CRON_SECRET") || req.headers.get("x-cms-cron") !== env("CRON_SECRET")) return json(req, { ok: false, error: "forbidden" }, 403);
    if (!testMode) return json(req, { ok: false, error: "test mode is off (CMS_TEST_TO)" }, 403);
    const c = await loadCase(sb, String(body.phone || ""));
    if (!c) return json(req, { ok: false, error: "no such case" }, 404);
    if (!isTestRecipient(c.email) || !isTestRecipient(c.phone)) return json(req, { ok: false, error: "not a test customer" }, 403);
    const log = await loadLog(sb, c.phone);
    // deno-lint-ignore no-explicit-any
    const tflow = body.flow === "email" || body.flow === "sms" || body.flow === "r2" || body.flow === "wa" ? body.flow : undefined;
    const pick = body.stage ? { stage: Number(body.stage), auto: false } : (R.autoPick([c], log, now, { ignoreQuiet: true, flow: tflow })[0] as any);
    if (!pick) return json(req, { ok: true, note: "timer: nothing due for this customer", track: R.track(c, log, now, tflow) });
    const r = tflow === "wa" ? await sendWaStage(sb, c, pick.stage, { log, now, auto: !body.stage, by: "test", ignoreQuiet: true })
      : await sendStage(sb, c, pick.stage, { log, now, auto: !body.stage, by: "test", ignoreQuiet: true, flow: tflow });
    return json(req, { ...r, timer: !body.stage });
  }

  // ---------- the scheduler ----------
  if (body.auto) {
    if (!env("CRON_SECRET") || req.headers.get("x-cms-cron") !== env("CRON_SECRET")) return json(req, { ok: false, error: "forbidden" }, 403);
    if (!sendingOn) {                                         // main switch off: the scheduler does nothing at all
      await sb.from("cms_runs").insert({ kind: "auto", sent: 0, note: "השליחה כבויה (CMS_SENDING)" });
      return json(req, { ok: true, sent: 0, note: "sending off" });
    }
    const off = await switchesOff(sb);
    if (off.email && off.sms && off.wa) {                               // both channels switched off on the dashboard: nothing to send
      await sb.from("cms_runs").insert({ kind: "auto", sent: 0, note: "מייל ו-SMS כבויים במתג הראשי" });
      return json(req, { ok: true, sent: 0, note: "both channels off" });
    }
    const closed = R.quiet(now);
    if (closed) {
      await sb.from("cms_runs").insert({ kind: "auto", sent: 0, note: closed });
      return json(req, { ok: true, sent: 0, note: closed });
    }
    try {
      const [cases, log] = await Promise.all([loadOpenCases(sb), loadLog(sb)]);
      // deno-lint-ignore no-explicit-any
      // separate flows: the email timer and the SMS timer each pick their own due stages (a flow whose switch is off is skipped)
      // deno-lint-ignore no-explicit-any
      // Round 2 (r2, email only) runs only while BOTH the email switch and its own switch (email_r2) are on
      const flows = (["email", "sms", "r2"] as const).filter(f => f === "r2" ? !off.email && !off.email_r2 : !off[f]);
      const picks = ([] as any[]).concat(...flows.map(f => R.autoPick(cases, log, now, { flow: f, off })))
        .slice(0, MAX_PER_RUN);
      const done = [];
      for (const p of picks) {
        const r = await sendStage(sb, p.c, p.stage, { log: await loadLog(sb, p.c.phone), now: new Date(), auto: true, by: null, flow: p.flow });
        done.push({ phone: p.c.phone, stage: p.stage, flow: p.flow, ok: r.ok, sent: r.sent, failed: r.failed, errors: r.errors });
      }
      // 🟢 WhatsApp: its own small, paced batch
      if (!off.wa) {
        const ilDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(d), today = ilDay(now);
        const sentToday = log.filter((m) => m.channel === "wa" && m.status !== "failed" && ilDay(new Date(m.at)) === today).length;
        const room = Math.max(0, Math.min(WA_PER_RUN(), WA_DAILY_CAP() - sentToday));
        const wp = R.autoPick(cases, log, now, { flow: "wa", off }).sort(() => Math.random() - 0.5).slice(0, room);
        for (let i = 0; i < wp.length; i++) {
          if (i) await sleep(WA_GAP_MS());
          const p = wp[i];
          const r = await sendWaStage(sb, p.c, p.stage, { log: await loadLog(sb, p.c.phone), now: new Date(), auto: true, by: null });
          done.push({ phone: p.c.phone, stage: p.stage, flow: "wa", ok: r.ok, sent: r.sent, failed: r.failed, errors: r.errors });
        }
      }
      await sb.from("cms_runs").insert({ kind: "auto", sent: done.filter(d => d.ok).length,
        note: `${picks.length} הגיע זמנם${done.some(d => !d.ok) ? ` · ${done.filter(d => !d.ok).length} נכשלו` : ""}${testMode ? " · מצב בדיקה" : ""}` });
      return json(req, { ok: true, sent: done.filter(d => d.ok).length, done });
    } catch (e) {
      await sb.from("cms_runs").insert({ kind: "auto", sent: 0, note: "⚠ שגיאה: " + String((e as Error).message || e).slice(0, 200) });
      return json(req, { ok: false, error: String(e) }, 500);
    }
  }

  // ---------- an agent's click ----------
  const by = await agent(sb, req);
  if (!by) return json(req, { ok: false, error: "צריך להתחבר מחדש" }, 401);
  const phone = String(body.phone || ""), stage = Number(body.stage);
  if (!/^9725\d{8}$/.test(phone) && !/^\d{9,15}$/.test(phone)) return json(req, { ok: false, error: "טלפון לא תקין" }, 400);
  if (![1, 2, 3, 4].includes(stage)) return json(req, { ok: false, error: "שלב לא תקין" }, 400);
  // backup send: {only: "email"|"sms"} resends just that channel of a stage whose send failed (send.js plan() checks it)
  const only = body.only === "email" || body.only === "sms" ? body.only : undefined;
  if (body.only !== undefined && !only && !(body.only === "wa" && body.flow === "wa")) return json(req, { ok: false, error: "ערוץ לא תקין" }, 400);
  // "send only email / only SMS" in the send window: this stage goes out on that one channel
  const alone = only ? undefined : body.alone === "email" || body.alone === "sms" ? body.alone : body.email_only === true ? "email" : undefined;
  const flow = body.flow === "email" || body.flow === "sms" || body.flow === "r2" || body.flow === "wa" ? body.flow : undefined;
  if (body.flow !== undefined && !flow) return json(req, { ok: false, error: "זרימה לא תקינה" }, 400);
  const c = await loadCase(sb, phone);
  if (!c) return json(req, { ok: false, error: "התיק לא נמצא" }, 404);
  // ignore_quiet works ONLY in test mode (CMS_TEST_TO set). Live, the window can't be skipped from the page.
  if (flow === "wa") {                                        // 🟢 WhatsApp click (stage 1, or "send now"); body.only "wa" = resend a failed one
    const r = await sendWaStage(sb, c, stage, { log: await loadLog(sb, phone), now, auto: false, by, ignoreQuiet: !!body.ignore_quiet, only: body.only === "wa" ? "wa" : undefined, manual: body.manual === true });   // manual = 💬 sent from the phone, log only
    return json(req, { ...r, error: r.ok ? null : r.errors.join(" · ") });
  }
  const r = await sendStage(sb, c, stage, { log: await loadLog(sb, phone), now, auto: false, by, ignoreQuiet: !!body.ignore_quiet, only, alone: flow ? undefined : alone, flow });
  return json(req, { ...r, error: r.ok ? null : r.errors.join(" · ") });
});
