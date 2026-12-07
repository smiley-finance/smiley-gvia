// CMS · cms-reply-send (22.11.2026)
// A clicker picked a ready reply in the dashboard and hit send. We send it BACK to the customer, threaded into the
// SAME Gmail conversation (In-Reply-To the customer's Message-ID), with the locked wording Yair wrote.
//   dashboard click:  SB.functions.invoke("cms-reply-send", { body: { reply_id } })   (logged-in clicker)
// SAFETY:
//  - the text is built HERE from the database (replies.js), never taken from the browser;
//  - only the ready reply for the reply's kind can go out (call/other have none -> refused);
//  - it NEVER changes a status, a stage or the timer. It only marks the reply handled/replied.
//  - a self-test path ({selftest:true,to}) sends two threaded emails to a chosen non-customer address, to prove
//    threading works, guarded by the server key. It touches no customer and no CMS_TEST_TO.
import { admin, agent, json, loadCase, env, sendingOn, testMode, isTestRecipient, switchesOff, REPLIES, R } from "../_shared/cms.ts";
import { sendEmail, sendEmailReply, emailReady } from "../_shared/email.ts";
import { sendWaReply, waReady } from "../_shared/wa.ts";

const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
// plain-text reply -> clean RTL HTML: escape, turn URLs into links, keep line breaks. An image (if any) rides inline via cid.
function toHtml(text: string, hasImg: boolean): string {
  const body = esc(text).replace(/https?:\/\/[^\s]+/g, u => `<a href="${u}" style="color:#4f46e5;font-weight:bold">${u}</a>`).replace(/\n/g, "<br>");
  const img = hasImg ? `<div style="margin-top:14px"><img src="cid:consent" alt="כך הוצגה ההסכמה למנוי באתר" width="260" style="display:block;border:1px solid #e4e6f0;border-radius:8px;max-width:100%"></div>` : "";
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body dir="rtl" style="margin:0;padding:20px 12px;background:#f4f5f8;direction:rtl">
<div dir="rtl" style="max-width:600px;margin:0 auto;background:#fff;border:1px solid #e4e6f0;border-radius:12px;padding:20px 22px;font-family:Arial,Helvetica,sans-serif;direction:rtl;text-align:right;font-size:15px;line-height:1.75;color:#20222e">${body}${img}</div>
</body></html>`;
}

async function imageAttachment(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error("image fetch " + r.status);
  const buf = new Uint8Array(await r.arrayBuffer());
  const ct = r.headers.get("content-type") || "image/jpeg";
  return { filename: "הסכמה-למנוי.jpg", content: buf, contentType: ct, cid: "consent" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json(req, "ok");
  if (req.method !== "POST") return json(req, { ok: false, error: "POST only" }, 405);
  const sb = admin();
  // deno-lint-ignore no-explicit-any
  const body: any = await req.json().catch(() => ({}));

  // ---------- SELF-TEST: prove threading to a chosen non-customer address (server key only) ----------
  if (body.selftest) {
    if (!env("CRON_SECRET") || req.headers.get("x-cms-cron") !== env("CRON_SECRET")) return json(req, { ok: false, error: "forbidden" }, 403);
    const to = String(body.to || "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return json(req, { ok: false, error: "bad test address" }, 400);
    if (!emailReady()) return json(req, { ok: false, error: "email not configured" }, 500);
    const subject = "בדיקת שרשור — Smiley (" + new Date().toISOString().slice(11, 19) + ")";
    const first = await sendEmail({ to, subject, text: "הודעה 1 מתוך 2 (בדיקה). התשובה אמורה להופיע מתחת להודעה הזו, באותה שיחה.", html: toHtml("הודעה 1 מתוך 2 (בדיקה). התשובה אמורה להופיע מתחת להודעה הזו, באותה שיחה.", false) });
    const second = await sendEmailReply({ to, subject, inReplyTo: first, text: "הודעה 2 מתוך 2 (בדיקה) — זו תשובה. אם היא יושבת מתחת להודעה 1 באותה שיחה, השרשור עובד.", html: toHtml("הודעה 2 מתוך 2 (בדיקה) — זו תשובה. אם היא יושבת מתחת להודעה 1 באותה שיחה, השרשור עובד.", false) });
    return json(req, { ok: true, first, second, note: "two threaded test mails sent to " + to });
  }

  // ---------- a clicker's send ----------
  const by = await agent(sb, req);
  if (!by) return json(req, { ok: false, error: "צריך להתחבר מחדש" });
  // 💬 manual mode: a clicker logs a WhatsApp message the customer wrote to the business phone (no Meta connection)
  if (body.log_wa) return waLogIncoming(sb, req, body.log_wa, by);
  if (body.mark_used) return markUsed(sb, req, body.mark_used, by);
  const id = Number(body.reply_id);
  if (!Number.isInteger(id) || id <= 0) return json(req, { ok: false, error: "reply_id לא תקין" });

  const { data: reply } = await sb.from("cms_replies").select("*").eq("id", id).maybeSingle();
  if (!reply) return json(req, { ok: false, error: "התשובה לא נמצאה" });
  if (reply.replied_at) return json(req, { ok: false, error: "כבר נשלחה תשובה לפנייה הזו" });
  if (String(reply.msg_id || "").startsWith("wa:") && body.manual === true && R.WA_MANUAL) return waReplyManual(sb, req, reply, body, by);
  if (String(reply.msg_id || "").startsWith("wa:")) return waReplySend(sb, req, reply, body, by);   // 💬 a WhatsApp reply is answered in WhatsApp
  if (!reply.from_email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(reply.from_email)) return json(req, { ok: false, error: "אין כתובת מייל תקינה לפנייה" });
  if (!reply.msg_id) return json(req, { ok: false, error: "חסר מזהה הודעה לשרשור" });
  if (!reply.phone) return json(req, { ok: false, error: "הפנייה לא שויכה ללקוח — יש לענות ב-Gmail" });

  const c = await loadCase(sb, reply.phone);
  if (!c) return json(req, { ok: false, error: "התיק לא נמצא" });

  // the text is built here, from the DB — the browser can pick WHICH locked reply (by kind), never the words.
  // A kind override lets a clicker send any of Yair's ready replies from the email drawer (not only the reply's auto-tag).
  const sendKind = (typeof body.kind === "string" && body.kind.trim()) ? body.kind.trim() : reply.kind;
  const built = REPLIES.build(c, sendKind);
  if (!built) return json(req, { ok: false, error: "אין תשובה מוכנה לסוג הזה — יש לענות ב-Gmail" });

  // same guards as every send: the email switch and the main kill-switch, and the test allowlist if on
  if (!sendingOn) return json(req, { ok: false, error: "השליחה כבויה (CMS_SENDING)" });
  const off = await switchesOff(sb);
  if (off.email) return json(req, { ok: false, error: "המייל כבוי במתג הראשי" });
  if (testMode && !isTestRecipient(reply.from_email)) return json(req, { ok: false, error: "מצב בדיקה: הכתובת אינה ברשימת הבדיקה" });
  if (!emailReady()) return json(req, { ok: false, error: "המייל לא מוגדר בשרת" });

  // ATOMIC CLAIM: mark this reply "being sent" only if nobody else already did (replied_at is null).
  // Two clickers hitting send on the same reply at once -> Postgres serializes the UPDATE, exactly one row
  // comes back, so only one of them sends. The loser gets "already replied" and no second email goes out.
  const now = new Date().toISOString();
  const { data: claimed, error: claimErr } = await sb.from("cms_replies")
    .update({ replied_at: now, replied_by: by }).eq("id", id).is("replied_at", null).select("id");
  if (claimErr) return json(req, { ok: false, error: "לא ננעל לשליחה: " + claimErr.message });
  if (!claimed || !claimed.length) return json(req, { ok: false, error: "כבר נשלחה תשובה לפנייה הזו" });

  try {
    const attachments = built.image ? [await imageAttachment(built.image)] : [];
    const refs = Array.isArray(reply.refs) ? reply.refs : undefined;
    const msgId = await sendEmailReply({
      to: reply.from_email, subject: reply.subject || "חוב פתוח", inReplyTo: reply.msg_id, refs,
      text: built.body, html: toHtml(built.body, !!built.image), attachments,
    });
    await sb.from("cms_replies").update({ reply_msg_id: msgId, handled_at: reply.handled_at || now, handled_by: reply.handled_by || by }).eq("id", id);
    // one reply answers the whole customer: clear all their OTHER still-open replies too (no need to tick each by hand)
    if (reply.phone) await sb.from("cms_replies").update({ handled_at: now, handled_by: by }).eq("phone", reply.phone).is("handled_at", null);
    await sb.from("cms_runs").insert({ kind: "reply", sent: 1, note: `✉️ תשובה (${sendKind}) נשלחה ללקוח · ${by}` });
    return json(req, { ok: true, reply_msg_id: msgId });
  } catch (e) {
    // the send failed -> release the claim so the reply can be tried again (don't leave it falsely "replied")
    await sb.from("cms_replies").update({ replied_at: null, replied_by: null }).eq("id", id);
    return json(req, { ok: false, error: "שליחה נכשלה: " + String((e as Error).message || e).slice(0, 200) });
  }
});

// 💬 answer a WhatsApp reply in WhatsApp (06.12.2026). Same locks as email: Yair's locked text for the kind (built here,
// never from the browser), main switch, atomic claim, release on failure. Meta allows a free reply only within 24 h
// of the customer's LAST WhatsApp message, so that is checked first.
// deno-lint-ignore no-explicit-any
async function waReplySend(sb: any, req: Request, reply: any, body: any, by: string) {
  const id = reply.id;
  if (!reply.phone) return json(req, { ok: false, error: "הפנייה לא שויכה ללקוח" });
  const { data: last } = await sb.from("cms_replies").select("at").eq("phone", reply.phone).like("msg_id", "wa:%").order("at", { ascending: false }).limit(1);
  const lastAt = last && last[0] ? new Date(last[0].at).getTime() : 0;
  if (Date.now() - lastAt > 24 * 3600e3) return json(req, { ok: false, error: "עברו 24 שעות מההודעה האחרונה של הלקוח בוואטסאפ: Meta לא מאפשרים תשובה חופשית" });
  const c = await loadCase(sb, reply.phone);
  if (!c) return json(req, { ok: false, error: "התיק לא נמצא" });
  const sendKind = (typeof body.kind === "string" && body.kind.trim()) ? body.kind.trim() : reply.kind;
  const built = REPLIES.build(c, sendKind, "wa");
  if (!built) return json(req, { ok: false, error: "אין תשובה מוכנה לסוג הזה" });
  if (!sendingOn) return json(req, { ok: false, error: "השליחה כבויה (CMS_SENDING)" });
  const off = await switchesOff(sb);
  if (off.wa) return json(req, { ok: false, error: "הוואטסאפ כבוי במתג הראשי" });
  if (testMode && !isTestRecipient(reply.phone)) return json(req, { ok: false, error: "מצב בדיקה: המספר אינו ברשימת הבדיקה" });
  if (!waReady()) return json(req, { ok: false, error: "הוואטסאפ לא מחובר בשרת" });
  const now = new Date().toISOString();
  const { data: claimed, error: claimErr } = await sb.from("cms_replies")
    .update({ replied_at: now, replied_by: by }).eq("id", id).is("replied_at", null).select("id");
  if (claimErr) return json(req, { ok: false, error: "לא ננעל לשליחה: " + claimErr.message });
  if (!claimed || !claimed.length) return json(req, { ok: false, error: "כבר נשלחה תשובה לפנייה הזו" });
  try {
    const msgId = await sendWaReply(reply.phone, built.body, built.image || undefined);
    await sb.from("cms_replies").update({ reply_msg_id: "wa:" + msgId, handled_at: reply.handled_at || now, handled_by: reply.handled_by || by }).eq("id", id);
    await sb.from("cms_replies").update({ handled_at: now, handled_by: by }).eq("phone", reply.phone).is("handled_at", null);
    await sb.from("cms_runs").insert({ kind: "reply", sent: 1, note: `💬 תשובה בוואטסאפ (${sendKind}) נשלחה ללקוח · ${by}` });
    return json(req, { ok: true, reply_msg_id: msgId });
  } catch (e) {
    await sb.from("cms_replies").update({ replied_at: null, replied_by: null }).eq("id", id);
    return json(req, { ok: false, error: "שליחה נכשלה: " + String((e as Error).message || e).slice(0, 200) });
  }
}

// 💬 manual mode, incoming: {phone, kind, text} typed / pasted by a clicker. Stored like a Meta webhook reply
// (msg_id "wa:m:…"), so it shows in the 💬 replies list with the same filters, ready replies and "handled" marks.
// deno-lint-ignore no-explicit-any
async function waLogIncoming(sb: any, req: Request, x: any, by: string) {
  if (!R.WA_MANUAL) return json(req, { ok: false, error: "רישום ידני רק במצב ידני" });
  const phone = String(x?.phone || "").replace(/\D/g, "");
  const text = String(x?.text || "").trim().slice(0, 500);
  const kind = typeof x?.kind === "string" && /^[a-z_]{2,20}$/.test(x.kind) ? x.kind : "other";
  if (!text) return json(req, { ok: false, error: "חסר טקסט: להדביק את מה שהלקוח כתב" });
  const { data: known } = await sb.from("coll_cases").select("phone").eq("phone", phone).maybeSingle();
  if (!known) return json(req, { ok: false, error: "הלקוח לא נמצא" });
  const { data, error } = await sb.from("cms_replies").insert({ msg_id: "wa:m:" + crypto.randomUUID(), phone, from_email: null,
    subject: "💬 וואטסאפ", snippet: text, kind, kind_by: by, at: new Date().toISOString() }).select("*").single();
  if (error) return json(req, { ok: false, error: "לא נשמר: " + error.message });
  return json(req, { ok: true, reply: data });
}

// 💬 a ready WhatsApp reply was sent to this customer by hand (or the mark is taken back). Owner, 06.12.2026: see per customer
// which ready replies were already used. One row in cms_events (flow wa, NO status: no status, stage or timer changes);
// the dashboard reads the latest row per reply kind (#kind at the end of the note) and shows ✓ to every clicker.
const USED_KINDS = ["pay", "who", "notrecv", "paid", "legal", "retsub", "sub"];
// deno-lint-ignore no-explicit-any
async function markUsed(sb: any, req: Request, x: any, by: string) {
  const phone = String(x?.phone || "").replace(/\D/g, ""), kind = String(x?.kind || "");
  if (!USED_KINDS.includes(kind)) return json(req, { ok: false, error: "סוג תשובה לא מוכר" });
  const { data: known } = await sb.from("coll_cases").select("phone").eq("phone", phone).maybeSingle();
  if (!known) return json(req, { ok: false, error: "הלקוח לא נמצא" });
  const title = String(x?.title || "").replace(/[\r\n#]/g, " ").slice(0, 80);
  const note = `${x?.on === false ? "↩ בוטל הסימון של תשובה מוכנה" : "💬 נשלחה תשובה מוכנה"}: ${title} #${kind}`;
  const { data, error } = await sb.from("cms_events").insert({ phone, status: null, note, by_email: by, flow: "wa" }).select("*").single();
  if (error) return json(req, { ok: false, error: "לא נשמר: " + error.message });
  return json(req, { ok: true, event: data });
}

// 💬 manual mode, outgoing: the clicker sent Yair's ready reply from the business phone -> mark it answered (one per reply, atomic)
// deno-lint-ignore no-explicit-any
async function waReplyManual(sb: any, req: Request, reply: any, body: any, by: string) {
  const sendKind = (typeof body.kind === "string" && body.kind.trim()) ? body.kind.trim() : reply.kind;
  const now = new Date().toISOString();
  const { data: claimed } = await sb.from("cms_replies").update({ replied_at: now, replied_by: by }).eq("id", reply.id).is("replied_at", null).select("id");
  if (!claimed || !claimed.length) return json(req, { ok: false, error: "כבר נרשמה תשובה לפנייה הזו" });
  await sb.from("cms_replies").update({ handled_at: now, handled_by: by }).eq("phone", reply.phone).is("handled_at", null);
  await sb.from("cms_runs").insert({ kind: "reply", sent: 0, note: `💬 תשובה (${sendKind}) נשלחה ידנית מהטלפון · ${by}` });
  return json(req, { ok: true });
}
