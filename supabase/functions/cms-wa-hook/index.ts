// CMS · cms-wa-hook: Meta's WhatsApp webhook (06.12.2026). Set in Meta: App → WhatsApp → Configuration →
//   Callback URL = https://<project>.supabase.co/functions/v1/cms-wa-hook · Verify token = secret WA_VERIFY_TOKEN · subscribe "messages".
// GET  = Meta's one-time check (hub.challenge).
// POST = signed with the app secret (X-Hub-Signature-256). Handles:
//   1. delivery reports  -> cms_messages.status (sent / delivered / failed), found by provider_id
//   2. customer replies  -> cms_replies (📥 תשובות page), sorted by the same keyword rules as email replies
//   3. a drop in the number's quality (phone_number_quality_update) -> RED turns the 🟢 switch OFF by itself
import "../_shared/inbox.js";
import { admin, env } from "../_shared/cms.ts";
import { waSignatureOk, waError } from "../_shared/wa.ts";

// deno-lint-ignore no-explicit-any
const IN = (globalThis as any).CMS_INBOX;
const MAP: Record<string, string> = { sent: "sent", delivered: "delivered", read: "delivered", failed: "failed" };
const ok = () => new Response("ok", { status: 200 });

Deno.serve(async (req) => {
  const u = new URL(req.url);
  if (req.method === "GET") {
    const vt = env("WA_VERIFY_TOKEN");
    if (vt && u.searchParams.get("hub.mode") === "subscribe" && u.searchParams.get("hub.verify_token") === vt)
      return new Response(u.searchParams.get("hub.challenge") || "", { status: 200 });
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  const raw = await req.text();                                  // the signature is over the raw bytes
  if (!(await waSignatureOk(raw, req.headers.get("x-hub-signature-256")))) return new Response("bad signature", { status: 401 });
  // deno-lint-ignore no-explicit-any
  let ev: any; try { ev = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  const sb = admin();
  for (const entry of ev.entry || []) for (const ch of entry.changes || []) {
    const v = ch.value || {};
    // 1. delivery reports
    for (const s of v.statuses || []) {
      const status = MAP[s.status]; if (!s.id || !status) continue;
      const { data: row } = await sb.from("cms_messages").select("id,phone,stage,status").eq("provider_id", String(s.id)).eq("channel", "wa").maybeSingle();
      if (!row) continue;
      if (row.status === "delivered" || (row.status === "failed" && status !== "delivered") || row.status === status) continue;   // never move back
      const e = (s.errors || [])[0];
      await sb.from("cms_messages").update({ status, error: status === "failed" ? waError(e?.code, e?.title) : null, updated_at: new Date().toISOString() }).eq("id", row.id);
      if (status === "failed") {
        const { data: cur } = await sb.from("cms_cases").select("wa_status").eq("phone", row.phone).maybeSingle();
        await sb.from("cms_events").insert({ phone: row.phone, status: cur?.wa_status || null, flow: "wa", note: `⚠ הוואטסאפ של שלב ${row.stage} לא נמסר: ${waError(e?.code, e?.title)}` });
      }
    }
    // 2. customer replies (text only is kept, max 500 characters; media is noted, not stored)
    for (const m of v.messages || []) {
      const phone = String(m.from || "").replace(/\D/g, "");
      const text = m.type === "text" ? String(m.text?.body || "") : m.type === "button" ? String(m.button?.text || "") : `[${m.type}]`;
      const { data: known } = await sb.from("coll_cases").select("phone").eq("phone", phone).maybeSingle();
      await sb.from("cms_replies").upsert({ msg_id: "wa:" + m.id, phone: known ? phone : null, from_email: null, subject: "💬 וואטסאפ",
        snippet: text.slice(0, 500), kind: IN ? IN.classify(text) : "other", at: new Date(Number(m.timestamp) * 1000 || Date.now()).toISOString() },
        { onConflict: "msg_id", ignoreDuplicates: true });
    }
    // 3. quality guard: Meta lowered the number's quality to RED (or flagged it) -> stop WhatsApp sending
    if (ch.field === "phone_number_quality_update" && /RED|FLAGGED/i.test(String(v.current_limit || v.event || ""))) {
      await sb.from("cms_switches").update({ is_on: false, by_email: "Meta · איכות נמוכה", updated_at: new Date().toISOString() }).eq("channel", "wa");
      await sb.from("cms_runs").insert({ kind: "switch", sent: 0, note: `🟢 וואטסאפ כובה אוטומטית: Meta הורידו את איכות המספר (${v.event || v.current_limit})` });
    }
  }
  return ok();
});
