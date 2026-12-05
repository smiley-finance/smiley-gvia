// CMS · 🟢 WhatsApp through Meta's official WhatsApp Cloud API (06.12.2026).
// Secrets (Supabase → Edge Functions → Secrets, never in the page):
//   WA_TOKEN       = permanent System User token (whatsapp_business_messaging + whatsapp_business_management)
//   WA_PHONE_ID    = the WhatsApp phone number ID (WhatsApp Manager → API Setup)
//   WA_APP_SECRET  = the Meta app's secret (App settings → Basic), checks the webhook signature
//   WA_VERIFY_TOKEN = any long random word, typed again in Meta when the webhook is set up
//   WA_TPL_1..4    = optional: template names if Meta's differ from templates.js WA_TEMPLATES
//   WA_LANG        = optional: template language code (default "he")
// Delivery reports and customer replies come to the function cms-wa-hook.

const env = (k: string) => Deno.env.get(k) ?? "";
const GRAPH = "https://graph.facebook.com/v21.0";
export const waReady = () => !!env("WA_TOKEN") && !!env("WA_PHONE_ID");

// Meta's error codes, in words the agent understands
const ERR: Record<string, string> = {
  "131026": "המספר לא בוואטסאפ / לא יכול לקבל הודעות",
  "131047": "עברו 24 שעות מאז שהלקוח כתב: אפשר לשלוח רק תבנית מאושרת",
  "131049": "Meta עצרו את ההודעה כדי לשמור על איכות (יותר מדי הודעות שיווקיות ללקוח הזה)",
  "131050": "הלקוח ביקש לא לקבל הודעות מהעסק",
  "131056": "יותר מדי הודעות לאותו לקוח בזמן קצר",
  "132000": "מספר הערכים בתבנית לא תואם לתבנית ב-Meta",
  "132001": "התבנית לא קיימת או לא אושרה ב-Meta (שם / שפה)",
  "132015": "התבנית מושהית ב-Meta (איכות נמוכה)",
  "132016": "התבנית בוטלה ב-Meta",
  "130429": "הגעתם למגבלת הקצב של Meta, יישלח בריצה הבאה",
  "131048": "Meta הגבילו את המספר (spam rate limit)",
  "368": "המספר / החשבון נחסם זמנית על ידי Meta",
  "190": "הטוקן של Meta פג או שגוי (WA_TOKEN)",
};
export const waError = (code: string | number, fallback?: string) => ERR[String(code)] || fallback || `שגיאת Meta ${code}`;

// Sends one approved template. Returns Meta's message id (kept in cms_messages.provider_id; cms-wa-hook finds the row by it).
export async function sendWa(phone972: string, stage: number, w: { template: string; lang: string; params: string[] }): Promise<string> {
  const name = env(`WA_TPL_${stage}`) || w.template;
  const r = await fetch(`${GRAPH}/${env("WA_PHONE_ID")}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env("WA_TOKEN")}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", to: String(phone972).replace(/\D/g, ""), type: "template",
      template: { name, language: { code: env("WA_LANG") || w.lang || "he" },
        components: [{ type: "body", parameters: w.params.map(text => ({ type: "text", text })) }] },
    }),
  });
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => ({}));
  const id = j?.messages?.[0]?.id;
  if (!r.ok || !id) {
    const e = j?.error || {};
    throw new Error("וואטסאפ: " + waError(e.code, e.error_user_msg || e.message || String(r.status)));
  }
  return String(id);
}

// A free reply inside the 24-hour window Meta opens when the customer writes (no template needed).
// Used only by cms-reply-send for Yair's locked ready replies. Optional image first (Meta fetches the public URL).
export async function sendWaReply(phone972: string, text: string, image?: string): Promise<string> {
  const post = async (msg: Record<string, unknown>) => {
    const r = await fetch(`${GRAPH}/${env("WA_PHONE_ID")}/messages`, {
      method: "POST", headers: { Authorization: `Bearer ${env("WA_TOKEN")}`, "Content-Type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to: String(phone972).replace(/\D/g, ""), ...msg }),
    });
    // deno-lint-ignore no-explicit-any
    const j: any = await r.json().catch(() => ({}));
    const id = j?.messages?.[0]?.id;
    if (!r.ok || !id) { const e = j?.error || {}; throw new Error("וואטסאפ: " + waError(e.code, e.error_user_msg || e.message || String(r.status))); }
    return String(id);
  };
  if (image) await post({ type: "image", image: { link: image } });
  return post({ type: "text", text: { body: text, preview_url: true } });
}

// for the connections check: is the token valid, and what is the number's quality / limit? Sends nothing.
export async function waCheck(): Promise<{ ok: boolean; detail: string; quality?: string }> {
  if (!waReady()) return { ok: false, detail: "לא מחובר (חסרים WA_TOKEN / WA_PHONE_ID)" };
  const r = await fetch(`${GRAPH}/${env("WA_PHONE_ID")}?fields=display_phone_number,verified_name,quality_rating,messaging_limit_tier`,
    { headers: { Authorization: `Bearer ${env("WA_TOKEN")}` } });
  // deno-lint-ignore no-explicit-any
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, detail: waError(j?.error?.code, j?.error?.message) };
  return { ok: true, quality: j.quality_rating, detail: `${j.verified_name || ""} ${j.display_phone_number || ""} · איכות ${j.quality_rating || "?"} · מגבלה ${j.messaging_limit_tier || "?"}` };
}

// Meta signs every webhook call: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(raw body, app secret)
export async function waSignatureOk(raw: string, header: string | null): Promise<boolean> {
  const secret = env("WA_APP_SECRET");
  if (!secret || !header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  const want = Array.from(mac).map(b => b.toString(16).padStart(2, "0")).join(""), got = header.slice(7).toLowerCase();
  if (want.length !== got.length) return false;
  let diff = 0; for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}
