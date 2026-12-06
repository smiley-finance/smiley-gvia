// CMS · shared server code for the Edge Functions.
// The rules and the texts are send.js + templates.js next to this file (the same code is copied into index.html by supabase/sync_index.py).
import "./templates.js";
import "./send.js";
import "./replies.js";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.45.4";
import { emailReady, sendEmail } from "./email.ts";
import { smsReady, sendSms } from "./sms.ts";
import { waReady, sendWa } from "./wa.ts";

// deno-lint-ignore no-explicit-any
const G = globalThis as any;
export const R = G.CMS_SEND, T = G.CMS_T, REPLIES = G.CMS_REPLIES;
export const env = (k: string) => Deno.env.get(k) ?? "";

// service role: only inside the functions, never in the page
export const admin = () => createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

// the dashboard runs on GitHub Pages (+ local preview); only those origins may call the functions from a browser
const ORIGINS = (env("CMS_ORIGINS") || "https://smiley-finance.github.io,https://yairecom.github.io,http://localhost:8000,https://raw.githack.com").split(",").map(s => s.trim());
export function cors(req: Request): Record<string, string> {
  const o = req.headers.get("origin") || "";
  return {
    "Access-Control-Allow-Origin": ORIGINS.includes(o) ? o : ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
export const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

// TEST MODE: while CMS_TEST_TO is set, ONLY these emails / phones (972...) can get anything. Everyone else is refused.
// Go live = delete the CMS_TEST_TO secret.
const TEST_TO = env("CMS_TEST_TO").split(",").map(s => s.trim().toLowerCase()).filter(Boolean);
export const testMode = TEST_TO.length > 0;
// MAIN SWITCH: nothing is ever sent unless the secret CMS_SENDING is exactly "on". Not set = connected, but silent.
export const sendingOn = env("CMS_SENDING") === "on";
const allowed = (to: string) => !testMode || TEST_TO.includes(String(to).toLowerCase());
export const isTestRecipient = (to: string) => testMode && TEST_TO.includes(String(to || "").toLowerCase());

// MAIN SWITCH (table cms_switches, changed from the dashboard): which channels are turned OFF right now
export async function switchesOff(sb: SupabaseClient) {
  const { data } = await sb.from("cms_switches").select("channel,is_on");
  // email_r2 (Round 2) is OFF unless its row says on; email / sms are on unless their row says off
  const off: Record<string, boolean> = { email: false, sms: false, email_r2: true, wa: true };   // wa: OFF unless its row says on
  for (const r of data || []) off[r.channel] = r.is_on === false;
  return off;
}

// the logged-in agent behind a request (null = not logged in)
export async function agent(sb: SupabaseClient, req: Request): Promise<string | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await sb.auth.getUser(token);
  return error || !data.user ? null : (data.user.email || data.user.id);
}

// a case = the coll_cases row (read only) + the email flow's own status from cms_cases
// deno-lint-ignore no-explicit-any
type Case = Record<string, any>;
function merge(c: Case, e?: Case | null): Case {
  return Object.assign(c, { email_status: e?.email_status || "חדש", email_touched_at: e?.email_touched_at || null, email_last_at: e?.email_last_at || null,
    sms_status: e?.sms_status || null, sms_touched_at: e?.sms_touched_at || null, sms_last_at: e?.sms_last_at || null,
    wa_status: e?.wa_status || null, wa_touched_at: e?.wa_touched_at || null, wa_last_at: e?.wa_last_at || null,
    r2_status: e?.r2_status || null, r2_touched_at: e?.r2_touched_at || null, r2_last_at: e?.r2_last_at || null });   // null sms_status: send.js smsStatus()
}
export async function loadCase(sb: SupabaseClient, phone: string): Promise<Case | null> {
  const [{ data: c }, { data: e }] = await Promise.all([
    sb.from("coll_cases").select("*").eq("phone", phone).maybeSingle(),
    sb.from("cms_cases").select("*").eq("phone", phone).maybeSingle()]);
  return c ? merge(c, e) : null;
}
// PAGING (06.12.2026): the Supabase API hands back at most 1000 rows per request (max_rows). The send log passed 1000
// rows on 29.11, so the timer saw only the oldest 1000 messages: customers whose phase 1 was sent later looked like
// "phase 1 not sent" and phase 2 never went out. Every full read now walks the table page by page, ordered by a unique key.
// deno-lint-ignore no-explicit-any
export async function allRows(mk: () => any): Promise<Case[]> {
  const out: Case[] = [];
  for (;;) {
    const { data, error } = await mk().range(out.length, out.length + 999);
    if (error) throw error;
    if (!data || !data.length) return out;          // stop on an empty page (also right if max_rows is set below 1000)
    out.push(...data);
  }
}
export async function loadOpenCases(sb: SupabaseClient): Promise<Case[]> {
  const [cs, es] = await Promise.all([
    allRows(() => sb.from("coll_cases").select("*").eq("removed", false).order("phone")),
    allRows(() => sb.from("cms_cases").select("*").order("phone"))]);
  const E = new Map(es.map((r: Case) => [r.phone, r]));
  return cs.map((c: Case) => merge(c, E.get(c.phone)));
}
export async function loadLog(sb: SupabaseClient, phone?: string): Promise<Case[]> {
  return allRows(() => {
    let q = sb.from("cms_messages").select("id,phone,stage,channel,status,due,at,to,round");
    if (phone) q = q.eq("phone", phone);
    return q.order("id");
  });
}

// ---------- send one stage to one customer: the same steps the mock plays (fake-sb.js cmsSend) ----------
// COMMISSION (16.11.2026, owner's decision): email/SMS are part of the same debt return. A send that a person clicked
// marks the case as worked by an agent (coll_cases.agent_touched_at), exactly like a WhatsApp status click (coll_set_status):
// set once (an earlier mark is never moved), never by the timer or a test, never for a manager who does not earn.
// The payments engine gives commission to a payment whose case had this mark before it was paid.
export async function markClicker(sb: SupabaseClient, phone: string, by: string | null) {
  if (!by || by === "test") return;
  try {
    const { data: adm } = await sb.from("coll_admins").select("earns").eq("email", by).maybeSingle();
    if (adm && !adm.earns) return;
    const now = new Date().toISOString();
    await sb.from("coll_cases").update({ agent_touched_at: now, updated_at: now }).eq("phone", phone).is("agent_touched_at", null);
  } catch (_) { /* the send already went out; a failed mark must never fail it */ }
}

export async function sendStage(sb: SupabaseClient, c: Case, stage: number,
  o: { log: Case[]; now: Date; auto: boolean; by: string | null; ignoreQuiet?: boolean; only?: "email" | "sms"; alone?: "email" | "sms"; flow?: "email" | "sms" | "r2" }) {
  if (!sendingOn) return { ok: false, errors: ["השליחה כבויה בשרת (CMS_SENDING לא מופעל). שום הודעה לא יוצאת."], warnings: [], stage, sent: [], failed: [] };
  const plan = R.plan(c, stage, { log: o.log, now: o.now, ignoreQuiet: !!o.ignoreQuiet && testMode, only: o.only, alone: o.alone, flow: o.flow, off: await switchesOff(sb) });
  // which status columns this send moves: the SMS flow has its own (sms_*), everything else is the email flow (email_*)
  // Round 2 (flow "r2") is email only, with its own status columns (r2_*) and round = 2 on every row it writes
  const R2 = o.flow === "r2", P = o.flow === "sms" ? "sms" : R2 ? "r2" : "email", FLOW = R2 ? "email" : o.flow || null, ROUND = R2 ? 2 : null;
  const RN = R2 ? "סבב 2 · " : "";
  const useSms = plan.channels.sms && smsReady();
  if (plan.channels.email && !emailReady()) plan.errors.push("המייל עוד לא מחובר (חסרים GMAIL_USER / GMAIL_APP_PASSWORD)");
  if (plan.channels.sms && !smsReady()) plan.warnings.push("ה-SMS עוד לא מחובר: יישלח מייל בלבד");
  if (plan.channels.email && !allowed(plan.to.email)) plan.errors.push("מצב בדיקה: המייל לא ברשימת הבדיקה (CMS_TEST_TO)");
  if (useSms && !allowed(plan.to.sms)) plan.errors.push("מצב בדיקה: הטלפון לא ברשימת הבדיקה (CMS_TEST_TO)");
  if (!plan.channels.email && !useSms) plan.errors.push("אין ערוץ שליחה זמין");
  if (plan.errors.length) return { ok: false, errors: plan.errors, warnings: plan.warnings, stage, sent: [], failed: [] };

  const m = plan.msg, base = { phone: c.phone, stage, due: plan.due, auto: o.auto, by_email: o.by, ...(R2 ? { round: 2 } : {}) };
  const rows: Case[] = [];
  if (plan.channels.email) rows.push({ ...base, channel: "email", to: c.email, subject: m.subject, body: m.text, attach: m.attach });
  if (useSms) rows.push({ ...base, channel: "sms", to: c.phone, subject: "", body: m.sms, parts: m.smsInfo.parts });

  // 1. claim: the unique index refuses a second copy of this stage (agent click + scheduler at the same moment)
  const { data: ins, error } = await sb.from("cms_messages").insert(rows).select("id,channel");
  if (error) return { ok: false, errors: [error.code === "23505" ? `${RN}שלב ${stage} כבר נשלח (או נשלח ממש עכשיו)` : "שגיאת שרת: " + error.message], warnings: [], stage, sent: [], failed: [] };

  // 2. send each channel, then write what happened
  const sent: string[] = [], failed: string[] = [];
  for (const r of ins as Case[]) {
    try {
      if (r.channel === "email") {
        const attachments = [];
        if ((plan.tpl || stage) === 3 && c.letter_path) {      // Round 2 uses the letter template on its stages 1 and 3                    // the warning letter PDF, from the private engine's storage
          const { data: pdf, error: e } = await sb.storage.from("coll-letters").download(c.letter_path);
          if (e || !pdf) throw new Error("לא הצלחתי לצרף את מכתב ההתראה");
          attachments.push({ filename: m.attach || "מכתב התראה.pdf", content: new Uint8Array(await pdf.arrayBuffer()), contentType: "application/pdf" });
        }
        const id = await sendEmail({ to: c.email, subject: m.subject, html: m.html, text: m.text, attachments, id: r.id });
        // email: "delivered" = accepted by Gmail. If it bounces later, cms-bounce finds the bounce in the collections@ inbox and sets "bounced".
        await sb.from("cms_messages").update({ status: "delivered", provider_id: id, updated_at: new Date().toISOString() }).eq("id", r.id);
      } else {
        const pid = await sendSms(c.phone, m.sms, r.id);       // SMS: "sent" until Sendy's delivery report (cms-report)
        await sb.from("cms_messages").update({ status: "sent", provider_id: pid, updated_at: new Date().toISOString() }).eq("id", r.id);
      }
      sent.push(r.channel);
    } catch (e) {
      failed.push(r.channel);
      await sb.from("cms_messages").update({ status: "failed", error: String((e as Error).message || e).slice(0, 300), updated_at: new Date().toISOString() }).eq("id", r.id);
    }
  }

  // 3. move the email/SMS status (never the WhatsApp one) + history, only if something went out
  const how = sent.map(x => x === "email" ? "מייל" : "SMS").join(" + ");
  if (o.only) {
    // backup send of one channel: the stage already moved the status, so only the history and "last touched" change
    const now = new Date().toISOString();
    const { data: cur } = await sb.from("cms_cases").select("email_status,sms_status,r2_status").eq("phone", c.phone).maybeSingle();
    const curSt = (P === "sms" ? cur?.sms_status || plan.flowStatus : P === "r2" ? cur?.r2_status || plan.flowStatus : cur?.email_status) || c.email_status;
    if (sent.length) { await sb.from("cms_cases").update({ [P + "_last_at"]: now, updated_at: now }).eq("phone", c.phone); await markClicker(sb, c.phone, o.by); }
    await sb.from("cms_events").insert({ phone: c.phone, status: curSt, by_email: o.by, flow: FLOW, round: ROUND,
      note: sent.length ? `🔁 ${RN}שלב ${stage}: נשלח שוב (${how} בלבד) · מועד אחרון ${plan.due}` : `⚠ שלב ${stage}: השליחה החוזרת נכשלה (${failed.join(", ")})` });
    return { ok: sent.length > 0, errors: sent.length ? [] : ["השליחה החוזרת נכשלה, ראו ביומן ההודעות"], warnings: plan.warnings,
             stage, sent, failed, statusAfter: curSt, due: plan.due, only: o.only, flow: FLOW };
  }
  if (sent.length) {
    const now = new Date().toISOString();
    const { data: cur } = await sb.from("cms_cases").select("email_touched_at,sms_touched_at,r2_touched_at").eq("phone", c.phone).maybeSingle();
    await sb.from("cms_cases").upsert({ phone: c.phone, [P + "_status"]: plan.statusAfter, [P + "_touched_at"]: (cur as Case | null)?.[P + "_touched_at"] || now, [P + "_last_at"]: now, updated_at: now });
    await markClicker(sb, c.phone, o.by);
    await sb.from("cms_events").insert({ phone: c.phone, status: plan.statusAfter, by_email: o.by, flow: FLOW, round: ROUND,
      note: `${o.auto ? "⏱ נשלח אוטומטית · " : ""}${sent.length === 1 ? (sent[0] === "email" ? "📧" : "💬") : "📧💬"} ${RN}שלב ${stage} נשלח (${how}${plan.alone ? ` · ${plan.alone === "email" ? "מייל" : "SMS"} בלבד לפי בחירה` : ""}${plan.warnings.some((w: string) => w.includes("מתג הראשי")) ? " · ערוץ כבוי במתג הראשי" : ""}) · מועד אחרון ${plan.due}${failed.length ? " · ⚠ נכשל: " + failed.join(", ") : ""}` });
  } else {
    await sb.from("cms_events").insert({ phone: c.phone, status: plan.flowStatus || c.email_status, by_email: o.by, flow: FLOW, round: ROUND, note: `⚠ ${RN}שלב ${stage}: השליחה נכשלה (${failed.join(", ")})` });
  }
  return { ok: sent.length > 0, errors: sent.length ? [] : ["השליחה נכשלה, ראו ביומן ההודעות"], warnings: plan.warnings,
           stage, sent, failed, statusAfter: plan.statusAfter, due: plan.due, flow: FLOW };
}

// ---------- 🟢 WhatsApp (Cloud API): send one stage to one customer, same steps as sendStage ----------
export async function sendWaStage(sb: SupabaseClient, c: Case, stage: number,
  o: { log: Case[]; now: Date; auto: boolean; by: string | null; ignoreQuiet?: boolean; only?: "wa"; manual?: boolean }) {
  // o.manual (💬 manual mode): the clicker already sent Yair's text from the business phone; we only LOG it (no Meta call)
  if (o.manual && (!R.WA_MANUAL || o.auto || !o.by)) return { ok: false, errors: ["רישום ידני רק בלחיצה של נציג, במצב ידני"], warnings: [], stage, sent: [], failed: [] };
  if (!sendingOn && !o.manual) return { ok: false, errors: ["השליחה כבויה בשרת (CMS_SENDING לא מופעל). שום הודעה לא יוצאת."], warnings: [], stage, sent: [], failed: [] };
  const plan = R.plan(c, stage, { log: o.log, now: o.now, ignoreQuiet: !!o.ignoreQuiet && testMode, only: o.only, flow: "wa", off: await switchesOff(sb) });
  if (plan.channels.wa && !o.manual && !waReady()) plan.errors.push("הוואטסאפ עוד לא מחובר (חסרים WA_TOKEN / WA_PHONE_ID)");
  if (plan.channels.wa && !o.manual && !allowed(c.phone)) plan.errors.push("מצב בדיקה: הטלפון לא ברשימת הבדיקה (CMS_TEST_TO)");
  if (o.manual && !plan.errors.length) {                        // 💬 daily cap (all clickers together), Israel day
    const { data: tw } = await sb.from("cms_messages").select("at").eq("channel", "wa").neq("status", "failed").gte("at", new Date(Date.now() - 36 * 3600e3).toISOString());
    const ilDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(d), today = ilDay(o.now);
    if ((tw || []).filter((m: { at: string }) => ilDay(new Date(m.at)) === today).length >= R.WA_DAY_CAP)
      plan.errors.push(`הגענו למכסה היומית של ${R.WA_DAY_CAP} הודעות וואטסאפ. ממשיכים מחר`);
  }
  if (plan.errors.length) return { ok: false, errors: plan.errors, warnings: plan.warnings, stage, sent: [], failed: [] };
  const w = plan.msg.wa;
  // 1. claim: the unique index refuses a second copy of this stage
  const { data: ins, error } = await sb.from("cms_messages").insert({ phone: c.phone, stage, channel: "wa", to: c.phone, subject: o.manual ? "📲 ידני" : w.template,
    body: o.manual ? w.manual : w.text, due: plan.due, auto: o.auto, by_email: o.by, ...(o.manual ? { status: "sent" } : {}) }).select("id").single();
  if (error) return { ok: false, errors: [error.code === "23505" ? `שלב ${stage} כבר נשלח בוואטסאפ (או נשלח ממש עכשיו)` : "שגיאת שרת: " + error.message], warnings: [], stage, sent: [], failed: [] };
  // 2. send
  let ok = false, why = "";
  if (o.manual) ok = true;
  else try {
    const id = await sendWa(c.phone, stage, w);                 // "sent" until Meta's delivery report (cms-wa-hook)
    await sb.from("cms_messages").update({ status: "sent", provider_id: id, updated_at: new Date().toISOString() }).eq("id", ins.id);
    ok = true;
  } catch (e) {
    why = String((e as Error).message || e).slice(0, 300);
    await sb.from("cms_messages").update({ status: "failed", error: why, updated_at: new Date().toISOString() }).eq("id", ins.id);
  }
  // 3. status + history (WhatsApp flow only)
  const now = new Date().toISOString();
  if (ok && !o.only) {
    const { data: cur } = await sb.from("cms_cases").select("wa_touched_at").eq("phone", c.phone).maybeSingle();
    await sb.from("cms_cases").upsert({ phone: c.phone, wa_status: plan.statusAfter, wa_touched_at: (cur as Case | null)?.wa_touched_at || now, wa_last_at: now, updated_at: now });
  } else if (ok) await sb.from("cms_cases").update({ wa_last_at: now, updated_at: now }).eq("phone", c.phone);
  if (ok) await markClicker(sb, c.phone, o.by);
  await sb.from("cms_events").insert({ phone: c.phone, status: ok && !o.only ? plan.statusAfter : plan.flowStatus, by_email: o.by, flow: "wa",
    note: ok ? `${o.auto ? "⏱ נשלח אוטומטית · " : ""}💬 ${o.only ? "🔁 " : ""}שלב ${stage} נשלח בוואטסאפ${o.manual ? " (ידני, מהטלפון)" : ""} · מועד אחרון ${plan.due}` : `⚠ שלב ${stage}: הוואטסאפ נכשל (${why})` });
  return { ok, errors: ok ? [] : [why], warnings: plan.warnings, stage, sent: ok ? ["wa"] : [], failed: ok ? [] : ["wa"],
           statusAfter: ok ? plan.statusAfter : plan.flowStatus, due: plan.due, flow: "wa" };
}
