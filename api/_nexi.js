// Helper Nexi XPay "Pagamento semplice" (Alias + chiave MAC), come su italianprintingcompany.com.
// Env su Vercel: NEXI_ALIAS, NEXI_MAC_KEY. Facoltativa: NEXI_TEST=1 per l'ambiente di prova int-ecommerce.
// Il pagamento si avvia con un form POST firmato verso Nexi; al ritorno Nexi firma l'esito con la stessa chiave MAC.
const crypto = require('crypto');

const nexiReady = () => !!(process.env.NEXI_ALIAS && process.env.NEXI_MAC_KEY);
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

// Codice transazione: lettere e numeri, max 30 caratteri, unico per ogni pagamento.
function newCodTrans() {
  return 'TP' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(4).toString('hex').toUpperCase();
}

// { action, fields } da inviare con un form POST (charset ISO-8859-1) dalla pagina del checkout.
function paymentForm({ codTrans, amountCents, returnUrl, backUrl, notifyUrl, email, lang }) {
  const importo = String(amountCents), divisa = 'EUR';
  const fields = {
    alias: process.env.NEXI_ALIAS, importo, divisa, codTrans,
    url: returnUrl, url_back: backUrl, urlpost: notifyUrl,
    languageId: lang === 'en' ? 'ENG' : 'ITA',
    mac: sha1('codTrans=' + codTrans + 'divisa=' + divisa + 'importo=' + importo + process.env.NEXI_MAC_KEY),
  };
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fields.mail = String(email).slice(0, 150);
  const action = process.env.NEXI_TEST === '1'
    ? 'https://int-ecommerce.nexi.it/ecomm/ecomm/DispatcherServlet'
    : 'https://ecommerce.nexi.it/ecomm/ecomm/DispatcherServlet';
  return { action, fields };
}

// Esito restituito da Nexi (ritorno sul sito o notifica urlpost): controlla la firma MAC.
// p = { codTrans, esito, importo, divisa, data, orario, codAut, mac }
function verifyReturn(p) {
  const key = process.env.NEXI_MAC_KEY;
  if (!key) return { macValid: false, ok: false, error: 'Nexi non configurato' };
  const s = (k) => String(p && p[k] != null ? p[k] : '');
  if (!s('mac') || !s('codTrans')) return { macValid: false, ok: false, error: 'Parametri Nexi mancanti' };
  const expect = sha1('codTrans=' + s('codTrans') + 'esito=' + s('esito') + 'importo=' + s('importo') + 'divisa=' + s('divisa')
    + 'data=' + s('data') + 'orario=' + s('orario') + 'codAut=' + s('codAut') + key);
  const given = s('mac').toLowerCase();
  const macValid = expect.length === given.length && crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(given));
  return { macValid, ok: macValid && s('esito') === 'OK', esito: s('esito') };
}

// Pagamento Nexi riuscito + ticket firmato da create-checkout-session.js per lo stesso codTrans e lo stesso importo.
// Ritorna { session, lines } nella stessa forma usata per Stripe/PayPal, oppure { error }.
function paidSession(p, ticketStr) {
  const { readTicket } = require('./_paypal');
  const v = verifyReturn(p);
  if (!v.ok) return { error: v.macValid ? 'Pagamento non riuscito' : 'Firma Nexi non valida' };
  const t = readTicket(ticketStr);
  if (!t || !t.nexi || t.orderId !== String(p.codTrans)) return { error: 'Ordine non valido' };
  if (String(p.importo) !== String(t.totalCents) || String(p.divisa || 'EUR') !== 'EUR') return { error: 'Importo non corrispondente' };
  return {
    lines: t.lines || [],
    session: {
      id: String(p.codTrans), created: t.created || Math.floor(Date.now() / 1000), amount_total: t.totalCents,
      customer_email: (t.metadata && t.metadata.inv_email) || '',
      metadata: { ...(t.metadata || {}), payment_method: 'Nexi', nexi_order: String(p.codTrans), nexi_auth: String(p.codAut || '') },
    },
  };
}

// Evita di elaborare due volte lo stesso pagamento (email doppie), se è collegato un database Upstash/KV.
// Senza database ritorna sempre true: la pagina "grazie" ha comunque un controllo nel browser.
async function firstTime(codTrans) {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return true;
  try {
    const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SET', 'tp:nexi:done:' + codTrans, '1', 'NX', 'EX', 60 * 60 * 24 * 60]) });
    const j = await r.json();
    return j.result === 'OK';
  } catch (e) { console.error('Nexi: controllo duplicati non riuscito', e); return true; }
}

module.exports = { nexiReady, newCodTrans, paymentForm, verifyReturn, paidSession, firstTime };
