// Minimal transactional email sender via Resend (https://resend.com).
// Requires RESEND_API_KEY env var set in Vercel. Sender must be a verified domain/address
// in your Resend account (e.g. ordini@tipografia.online).

// Il mittente deve stare sul dominio verificato in Resend: una RESEND_FROM su gmail.com
// faceva rifiutare ogni invio con 403.
const VERIFIED_DOMAIN = 'tipografia.online';
const FROM = (() => {
  const raw = (process.env.RESEND_FROM || '').trim();
  const addr = (raw.match(/<([^>]+)>/) || [null, raw])[1] || '';
  if (addr.toLowerCase().endsWith('@' + VERIFIED_DOMAIN)) return raw;
  if (raw) console.warn(`RESEND_FROM "${raw}" non è su @${VERIFIED_DOMAIN}: ignorata.`);
  return `Tipografia Online <admin@${VERIFIED_DOMAIN}>`;
})();

// replyTo (facoltativo): l'indirizzo a cui va la risposta, es. il cliente del modulo contatti.
// idempotencyKey (facoltativo): stessa chiave entro 24 h = Resend non manda una seconda email.
// apiKey (facoltativo): chiave Resend diversa da RESEND_API_KEY (es. RESEND_FORMS_API_KEY per i moduli).
async function sendEmail({ to, subject, html, replyTo, idempotencyKey, apiKey }) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey || process.env.RESEND_API_KEY}`,
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: JSON.stringify({ from: FROM, to, subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!res.ok) {
    throw new Error(`Resend send failed: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

module.exports = { sendEmail };
