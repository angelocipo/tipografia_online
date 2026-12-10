// Vercel serverless function — POST /api/contact
// Modulo Contattateci: manda la richiesta al titolare via Resend (stesso sistema delle email ordini),
// con "Rispondi a" impostato sull'email del cliente. Sostituisce Formspree.
// Env: RESEND_API_KEY (già presente), opzionale OWNER_NOTIFICATION_EMAIL,
// opzionale RESEND_FORMS_API_KEY (chiave Resend separata: il modulo non può consumare la quota delle email d'ordine).
//
// Limiti anti-abuso (endpoint anonimo che manda email):
// - max 5 invii ogni 10 minuti per IP, max 40 all'ora in totale (per istanza della funzione);
// - stesso nome+email+messaggio ripetuto = una sola email (chiave di idempotenza Resend, 24 h);
// - richieste senza il timer della pagina (bot che chiamano l'API direttamente) scartate in silenzio.
// I limiti sono in memoria: rallentano gli abusi ma non sono un blocco assoluto. Per un limite garantito
// aggiungere una regola "Rate Limit" nel Firewall di Vercel su /api/contact.
const crypto = require('crypto');
const { sendEmail } = require('./_email-client');

const OWNER = process.env.OWNER_NOTIFICATION_EMAIL || 'info@tipografia.online';
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const line = (v, n) => clip(String(v ?? '').replace(/[\r\n\t]+/g, ' '), n);   // campi che finiscono nell'oggetto: una riga sola
const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const hits = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return false; }
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) { for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k); }
  return true;
}
function clientIp(req) {
  const h = (req && req.headers) || {};
  return String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || '').trim() || 'unknown';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const b = req.body || {};
    console.log('contact: richiesta ricevuta', { email: clip(b.email, 160), elapsed: b.elapsed });
    // Anti-spam: i bot inviano il modulo appena caricata la pagina, una persona impiega almeno qualche secondo.
    // (Il campo nascosto di prima veniva riempito dall'autocompilazione del browser e scartava messaggi veri.)
    // Il modulo manda sempre "elapsed": se manca è un bot che chiama l'API direttamente.
    const elapsed = Number(b.elapsed);
    if (!(elapsed >= 2500)) { console.warn('contact: scartato, timer pagina', b.elapsed); res.status(200).json({ ok: true }); return; }
    const ip = clientIp(req);
    if (!allow('ip:' + ip, 5, 10 * 60 * 1000) || !allow('all', 40, 60 * 60 * 1000)) {
      console.warn('contact: limite superato, IP', ip);
      res.status(429).json({ error: 'Troppi messaggi inviati. Riprova tra qualche minuto o scrivici su WhatsApp.' });
      return;
    }
    const name = line(b.name, 120), email = line(b.email, 160), phone = line(b.phone, 40);
    const product = line(b.product, 200), message = clip(b.message, 5000);
    if (!name || !message) { res.status(400).json({ error: 'Compila nome, email e messaggio.' }); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { res.status(400).json({ error: 'Inserisci un indirizzo email valido.' }); return; }
    const subject = (product ? `Richiesta preventivo — ${product}` : 'Richiesta informazioni') + ` — ${name}`;
    const rows = [['Nome', name], ['Email', email], ['Telefono', phone], ['Prodotto / servizio', product]]
      .filter(([, v]) => v)
      .map(([k, v]) => `<tr><td style="padding:7px 0;border-bottom:1px solid #dfe4e9;font:600 12px/1.4 Helvetica,Arial,sans-serif;text-transform:uppercase;letter-spacing:.06em;color:#6b7378;width:170px;">${k}</td><td style="padding:7px 0;border-bottom:1px solid #dfe4e9;">${esc(v)}</td></tr>`).join('');
    const html = `<!doctype html><html><body style="margin:0;background:#f2f2f3;font:400 15px/1.5 Helvetica,Arial,sans-serif;color:#1d1f20;">
<div style="max-width:600px;margin:0 auto;padding:24px 16px;"><div style="background:#fff;border:1px solid #dfe4e9;padding:24px 28px;">
<div style="font:600 11px/1 Helvetica,Arial,sans-serif;letter-spacing:.16em;text-transform:uppercase;color:#46433f;">Modulo contatti · tipografia.online</div>
<h1 style="font-size:22px;margin:10px 0 16px;">${esc(subject)}</h1>
<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${rows}</table>
<div style="margin-top:18px;white-space:pre-wrap;">${esc(message)}</div>
<div style="margin-top:18px;font-size:13px;color:#6b7378;">Premi «Rispondi» per scrivere direttamente a ${esc(email)}.</div>
</div></div></body></html>`;
    const idempotencyKey = 'contact-' + crypto.createHash('sha256').update(JSON.stringify([name, email.toLowerCase(), phone, product, message])).digest('hex').slice(0, 32);
    try {
      await sendEmail({ to: OWNER, subject, html, replyTo: email, idempotencyKey, apiKey: process.env.RESEND_FORMS_API_KEY });
    } catch (e) {
      // 409: stesso messaggio già inviato nelle ultime 24 h (doppio clic, reinvio) — la prima email è già arrivata.
      if (/\b409\b/.test(String(e && e.message))) { console.log('contact: doppione ignorato da', email); res.status(200).json({ ok: true }); return; }
      throw e;
    }
    console.log('contact: richiesta inviata a', OWNER, 'da', email);
    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('contact', err);
    res.status(500).json({ error: 'Invio non riuscito, riprova o scrivici su WhatsApp.' });
  }
};
