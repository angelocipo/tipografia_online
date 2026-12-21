// Vercel serverless function — POST /api/stripe-webhook
// Configure this URL in the Stripe Dashboard (Developers → Webhooks) listening for
// checkout.session.completed. On a successful payment, generates and submits the
// FatturaPA invoice to Aruba automatically.
//
// Needs the raw request body for signature verification — see vercel.json config note below.

const Stripe = require('stripe');
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
// NOTE: create-invoice is NOT required at the top level — it pulls in _fattura-xml and
// _aruba-client, and any one of those missing would crash this function on import, which is
// exactly the failure that silently killed every order confirmation. It is loaded lazily below.

// Email sending is INLINED here on purpose. It used to live in ./_email-client, and a top-level
// require of a file missing from a deployment crashes the whole function — the webhook never
// returns 200, Stripe retries forever and no confirmation is ever sent. Keeping it inline means
// this endpoint has no local dependency that can go missing. (api/_email-client.js still exists
// and is used by the endpoints that need attachments.)
// Il mittente DEVE stare su un dominio verificato in Resend. Su Vercel RESEND_FROM era
// impostata su un indirizzo gmail.com: Resend rifiutava ogni invio con 403, quindi né il
// cliente né il titolare ricevevano le email d'ordine. Se la variabile non punta al dominio
// verificato la ignoriamo.
const VERIFIED_DOMAIN = 'tipografia.online';
function safeFrom() {
  const raw = (process.env.RESEND_FROM || '').trim();
  const addr = (raw.match(/<([^>]+)>/) || [null, raw])[1] || '';
  if (addr.toLowerCase().endsWith('@' + VERIFIED_DOMAIN)) return raw;
  if (raw) console.warn(`RESEND_FROM "${raw}" non è su @${VERIFIED_DOMAIN}: ignorata.`);
  return `Tipografia Online <admin@${VERIFIED_DOMAIN}>`;
}
const RESEND_FROM = safeFrom();

async function sendEmail({ to, subject, html, attachments }) {
  const payload = { from: RESEND_FROM, to, subject, html };
  if (attachments && attachments.length) payload.attachments = attachments;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
    body: JSON.stringify(payload),
  });
  const text = await r.text();
  if (!r.ok) {
    console.error(`Resend send failed → to=${to} from=${RESEND_FROM} status=${r.status} body=${text}`);
    throw new Error(`Resend send failed: ${r.status} ${text}`);
  }
  return text;
}

const OWNER_EMAIL = process.env.OWNER_NOTIFICATION_EMAIL || 'info@tipografia.online';

function buffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Stripe signs the EXACT bytes it sent, so we need the raw body. Depending on the runtime
// the body may already have been consumed and parsed — cover every shape we might get.
async function rawBody(req) {
  if (req.rawBody) return Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(req.rawBody);
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body);
  const buf = await buffer(req);
  if (buf.length > 0) return buf;
  if (req.body && typeof req.body === 'object') {
    // Last resort: the runtime parsed and discarded the raw bytes. Re-serialising cannot
    // reproduce them byte-for-byte, so the signature check WILL fail — surface that clearly.
    throw new Error('Raw body non disponibile: il runtime ha già parsato la richiesta. La verifica firma Stripe non è possibile.');
  }
  throw new Error('Body della richiesta vuoto.');
}

// Order reference in airline-booking style: a 6-character code like "N9M5FR".
//
// Derived deterministically from the Stripe session id — no counter, no storage, and the same
// order always produces the same code (a cold start cannot repeat or reset it, which is what the
// old in-memory 00001 counter did). The alphabet omits I, O, 0 and 1 so the code can be read out
// over the phone without ambiguity.
//
// IMPORTANT: grazie.dc.html contains a character-for-character copy of this function. Change one,
// change the other, or the code on screen stops matching the code in the email.
// Math.imul is required, not a plain `*`: 32-bit values times these primes exceed 2^53, so the
// low bits get rounded away before >>>0 reads them.
const REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
function orderRef(session) {
  const src = String(session.id || '');
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < src.length; i++) {
    h1 = Math.imul(h1 ^ src.charCodeAt(i), 16777619) >>> 0;
    h2 = Math.imul(h2 + src.charCodeAt(i) * (i + 7), 2654435761) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 6; i++) {
    const mix = i < 3 ? (h1 >>> (i * 5)) : (h2 >>> ((i - 3) * 5));
    out += REF_ALPHABET[mix % 32];
  }
  // Almeno una cifra nel codice: se sono uscite solo lettere, una posizione (scelta dall'hash) diventa una cifra.
  // I codici che hanno già una cifra non cambiano.
  if (!/[0-9]/.test(out)) { const pos = h1 % 6; out = out.slice(0, pos) + '23456789'[h2 % 8] + out.slice(pos + 1); }
  return out;
}

// NOTE: the config assignment lives at the BOTTOM of this file — assigning it before
// `module.exports = handler` would be wiped out by that reassignment.
module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).end();
    return;
  }

  let event;
  try {
    const buf = await rawBody(req);
    const sig = req.headers['stripe-signature'];
    event = stripe.webhooks.constructEvent(buf, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    // The signature check can fail for a reason that is NOT an attack: the runtime may have
    // parsed and discarded the raw bytes, so they can't be re-created byte-for-byte. In that
    // case fall back to a trust-nothing path — take only the event id from the payload and
    // re-fetch the event from Stripe's API over an authenticated call. If the id is fake the
    // fetch fails, so the data we act on always comes from Stripe itself.
    const claimedId = req.body && typeof req.body === 'object' ? req.body.id : null;
    if (!claimedId || !/^evt_/.test(claimedId)) {
      console.error('Webhook signature verification failed and no event id to re-fetch', err);
      res.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }
    try {
      event = await stripe.events.retrieve(claimedId);
      console.warn('Signature check unavailable (raw body consumed) — event re-fetched from Stripe API:', claimedId);
    } catch (refetchErr) {
      console.error('Webhook re-fetch failed for', claimedId, refetchErr);
      res.status(400).send(`Webhook Error: ${err.message}`);
      return;
    }
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    try {
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id);
      await processPaidOrder(session, lineItems.data);
    } catch (err) {
      // Don't fail the webhook response for Stripe's sake — log and handle/retry separately.
      console.error('Order processing failed for session', session.id, err);
    }
  }

  res.status(200).json({ received: true });
};

// Dati fattura (righe, totale, cliente) per l'XML FatturaPA e per il link "Crea fattura XML".
// Usata da processPaidOrder e da api/invoice-details.js (passo 2: dati fattura dopo il pagamento).
function buildFatturaData(session, lineItemsData) {
  const md = session.metadata || {};
  const isCompany = md.inv_type === 'azienda';
  // Struttura per Eventi: la caparra 50% (restituibile, fuori campo IVA art. 15 DPR 633/72) resta
  // fuori dalla fattura. Importo letto dalla descrizione creata in create-checkout-session.js.
  let depositCents = 0;
  const invLines = (lineItemsData || []).map((li) => {
    const m = / — noleggio € ([\d.]+,\d{2}) \+ caparra(?: 50%)? € ([\d.]+,\d{2}) \(restituita dopo ispezione\)/.exec(li.description || '');
    if (!m) return { d: li.description, q: 1, c: li.amount_total };
    const dep = Math.round(parseFloat(m[2].replace(/\./g, '').replace(',', '.')) * 100);
    depositCents += dep;
    return { d: li.description.replace(m[0], ' — noleggio'), q: 1, c: li.amount_total - dep };
  });
  const cd = session.customer_details || {};
  return {
    k: 'fattura', ref: orderRef(session), pay: md.payment_method === 'PayPal' ? 'PayPal' : md.payment_method === 'Bonifico' ? 'Bonifico' : md.payment_method === 'Nexi' ? 'Nexi' : 'Stripe',
    payId: md.payment_method === 'PayPal' ? (md.paypal_order || '') : md.payment_method === 'Nexi' ? (md.nexi_order || '') : '', totalCents: session.amount_total - depositCents, dep: depositCents,
    pd: new Date((session.created ? session.created * 1000 : Date.now())).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' }),
    c: { email: md.inv_email || cd.email || session.customer_email || '', type: isCompany ? 'azienda' : 'privato', name: md.inv_name || cd.name || '', company: md.inv_company || '',
      vat: md.inv_vat || '', cf: md.inv_cf || '', sdi: md.inv_sdi || '', pec: md.inv_pec || '',
      address: md.inv_address || (cd.address && cd.address.line1) || '', cap: md.inv_cap || (cd.address && cd.address.postal_code) || '',
      city: md.inv_city || (cd.address && cd.address.city) || '', province: '', country: md.inv_country || (cd.address && cd.address.country) || 'IT' },
    lines: invLines,
  };
}

// Email al cliente e al titolare + DDT + (se attiva) fattura Aruba. Usata dal webhook Stripe e da
// api/paypal-capture.js. `session` = { id, metadata, amount_total (centesimi), customer_email?,
// customer_details? }; `lineItemsData` = [{ description, quantity, amount_total (centesimi) }],
// prodotto per primo, spedizione dopo.
async function processPaidOrder(session, lineItemsData) {
  {
    {
      const lineItems = { data: lineItemsData };
      const total = session.amount_total / 100;
      const md = session.metadata || {};
      // Struttura per Eventi: blocca le date pagate (montaggio → smontaggio). Non blocca mai l'email.
      if (md.ev_dates) {
        try { const b = require('./_bookings'); await b.addBooked(b.daysFromMetadata(md.ev_dates)); }
        catch (e) { console.error('Blocco date prenotazione fallito', md.ev_dates, e); }
      }
      const isCompany = md.inv_type === 'azienda';
      const order = {
        number: orderRef(session),
        date: new Date(),
        total,
        customer: {
          name: isCompany ? (md.inv_company || md.inv_name) : (md.inv_name || session.customer_details?.name || 'Cliente'),
          isCompany,
          vatNumber: md.inv_vat || undefined,
          fiscalCode: md.inv_cf || undefined,
          pec: md.inv_pec || undefined,
          address: md.inv_address || session.customer_details?.address?.line1 || '',
          cap: md.inv_cap || session.customer_details?.address?.postal_code || '',
          city: md.inv_city || session.customer_details?.address?.city || '',
          province: '',
          country: md.inv_country || session.customer_details?.address?.country || 'IT',
          // No SDI code = "consumatore finale", invoice made available via portal instead of pushed by SDI.
          sdiCode: md.inv_sdi || '0000000',
        },
        lines: lineItems.data.map((li, i) => ({
          description: li.description,
          quantity: li.quantity,
          unitPrice: li.amount_total / 100 / li.quantity,
          vatRate: 22, // adjust if any product carries a different aliquota
          // Le righe prodotto vengono prima, nello stesso ordine delle liste in metadata
          // (separate da virgola); l'eventuale riga spedizione è l'ultima e non ha EAN.
          ean: (String(md.product_ean || '').split(',')[i] || ''),
          sku: (String(md.product_id || '').split(',')[i] || ''),
        })),
      };
      const buyerEmail = md.inv_email || session.customer_details?.email || session.customer_email;
      // Link firmato per creare a mano il file FatturaPA XML da caricare su Aruba (solo email titolare).
      let fatturaLink = '', fatturaData = null;
      try {
        const { signTicket } = require('./_paypal');
        fatturaData = buildFatturaData(session, lineItems.data);
        fatturaLink = 'https://tipografia.online/api/fattura-xml?t=' + signTicket(fatturaData);
      } catch (e) {
        console.error('Fattura link failed for session', session.id, e);
      }
      console.log('Order', order.number, 'session', session.id, 'buyerEmail:', buyerEmail || 'NONE', '— owner:', OWNER_EMAIL);
      // DDT in PDF allegato alle email. Caricato in modo lazy e dentro un try: se il file manca
      // o la generazione fallisce, le email partono comunque senza allegato.
      let attachments = [];
      try {
        const { buildDdtPdf } = require('./_ddt-pdf');
        attachments = [{ filename: `DDT-${order.number}.pdf`, content: buildDdtPdf(order, md, session, md.lang).toString('base64') }];
      } catch (ddtErr) {
        console.error('DDT generation failed for session', session.id, ddtErr);
      }
      // ZTL di Roma: solo per le consegne fatte da noi. Avviso nell'email del titolare; mai bloccante (max 8 s).
      let ztlHtml = '';
      try {
        const stops = [];
        if (md.shipping_zone === 'roma_centro' || md.shipping_zone === 'roma_resto') {
          stops.push(md.ship_same === '0'
            ? { label: 'Consegna', address: md.ship_address, cap: md.ship_cap, city: md.ship_city, times: [] }
            : { label: 'Consegna', address: order.customer.address, cap: order.customer.cap, city: order.customer.city, times: [] });
        }
        const toIso = (d, m, y) => `${y}-${m}-${d}`;
        for (const li of lineItems.data) {
          const m = / — Roma, montaggio (\d\d)\/(\d\d)\/(\d{4}) ore (\d\d:\d\d), smontaggio (\d\d)\/(\d\d)\/(\d{4}) ore (\d\d:\d\d), (.+?) — /.exec(li.description || '');
          if (m) stops.push({ label: 'Struttura per Eventi', address: m[9], cap: '', city: 'Roma', times: [
            { label: 'Montaggio', date: toIso(m[1], m[2], m[3]), time: m[4] }, { label: 'Smontaggio', date: toIso(m[5], m[6], m[7]), time: m[8] }] });
        }
        if (stops.length) {
          const { checkZtl } = require('./_ztl');
          const res = await Promise.race([checkZtl(stops), new Promise((r) => setTimeout(() => r(null), 8000))]);
          if (res && res.length) ztlHtml = ztlBlockHtml(res);
          else if (res === null) console.warn('Controllo ZTL scaduto per', order.number);
        }
      } catch (ztlErr) {
        console.error('Controllo ZTL fallito per session', session.id, ztlErr);
      }
      // XML FatturaPA (senza numero: lo assegna Aruba, data = giorno del pagamento) allegato SOLO
      // all'email del titolare. Lazy + try: se fallisce, l'email parte comunque.
      let xmlAttachments = [], xmlWarnings = [];
      try {
        if (fatturaData && md.inv_later !== '1') {
          const { buildFattura } = require('./_fattura-pa');
          const f = buildFattura({ number: '', date: fatturaData.pd, ref: fatturaData.ref, pay: fatturaData.pay, payId: fatturaData.payId,
            totalCents: fatturaData.totalCents, customer: fatturaData.c, lines: fatturaData.lines });
          xmlAttachments = [{ filename: f.filename, content: Buffer.from(f.xml, 'utf8').toString('base64') }];
          xmlWarnings = f.warnings;
          if (fatturaData.dep) xmlWarnings.unshift(`Caparra € ${(fatturaData.dep / 100).toFixed(2).replace('.', ',')} incassata ma esclusa dalla fattura (da restituire dopo ispezione)`);
          if (fatturaData.pay !== 'Stripe' && fatturaData.pay !== 'Nexi') xmlWarnings.unshift(fatturaData.pay === 'Bonifico' ? 'Ordine da pagare con bonifico: emetti la fattura solo dopo l\'accredito e correggi su Aruba la data di incasso' : `Ordine pagato con ${fatturaData.pay}, non con carta di credito`);
        }
      } catch (xmlErr) {
        console.error('Fattura XML generation failed for session', session.id, xmlErr);
      }
      // Il cliente riceve l'email nella lingua scelta sul sito (md.lang, da checkout); il titolare sempre in italiano.
      const buyerLang = md.lang === 'en' ? 'en' : 'it';
      const buyerHtml = orderEmailHtml(order, total, md, attachments.length > 0, buyerLang);
      // Copia per il titolare: sempre in italiano, con Express / Overnight in rosso e grassetto.
      const summaryHtml = orderEmailHtml(order, total, md, attachments.length > 0, 'it', true);
      const rush = rushLabel(order);
      // Each send gets its OWN try. They used to share one: if the buyer send threw, the owner
      // notification was skipped entirely and the shop never learned about the order.
      if (buyerEmail) {
        try {
          const isBon = md.payment_method === 'Bonifico';
          const subj = isBon
            ? (buyerLang === 'en' ? `Order #${order.number} received — pay by bank transfer — Tipografia Online` : `Ordine #${order.number} ricevuto — paga con bonifico — Tipografia Online`)
            : (buyerLang === 'en' ? `Order confirmation #${order.number} — Tipografia Online` : `Conferma ordine #${order.number} — Tipografia Online`);
          await sendEmail({ to: buyerEmail, subject: subj, html: buyerHtml, attachments });
          console.log('Buyer confirmation sent to', buyerEmail);
        } catch (mailErr) {
          console.error('Buyer confirmation FAILED for session', session.id, mailErr);
        }
      }
      try {
        await sendEmail({
          to: OWNER_EMAIL,
          subject: `${md.payment_method === 'Bonifico' ? 'BONIFICO DA RICEVERE — ' : ''}${rush ? rush.toUpperCase() + ' — ' : ''}Nuovo ordine #${order.number} — € ${total.toFixed(2)}`,
          html: summaryHtml.replace('</body></html>', ztlHtml + ownerBlockHtml(order, buyerEmail, session, fatturaLink, xmlAttachments.length > 0, xmlWarnings) + '</body></html>'),
          attachments: [...attachments, ...xmlAttachments],
        });
        console.log('Owner notification sent to', OWNER_EMAIL);
      } catch (mailErr) {
        console.error('Owner notification FAILED to', OWNER_EMAIL, mailErr);
      }

      // Aruba is NOT connected yet — invoices are issued by hand for now. Set ARUBA_ENABLED=1
      // in the environment to switch the automatic submission back on; until then we skip it
      // instead of failing on every order.
      if (process.env.ARUBA_ENABLED === '1') {
        try {
          const { createInvoiceForOrder } = require('./create-invoice');
          await createInvoiceForOrder(order);
        } catch (invErr) {
          console.error('Invoice creation failed for session', session.id, invErr);
        }
      } else {
        console.log('Aruba disabled — invoice for order', order.number, 'must be issued manually. Total €', total.toFixed(2));
      }

      // Shipping/sender details aren't part of the invoice — they drive the packing slip
      // and courier label. Logged here for now; wire to your fulfillment email/sheet/CRM.
      console.log('Shipping for session', session.id, md.ship_same === '0'
        ? { name: md.ship_name, phone: md.ship_phone, address: md.ship_address, city: md.ship_city, cap: md.ship_cap, notes: md.ship_notes }
        : { sameAsBilling: true, phone: md.ship_phone, ...order.customer });
      if (md.sender_use === '1') {
        console.log('Custom sender for session', session.id, { company: md.sender_company, phone: md.sender_phone, address: md.sender_address, city: md.sender_city, cap: md.sender_cap });
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Order confirmation email. Table-based and fully inline-styled: email clients
// strip <style> blocks and ignore flexbox. Colours and type follow the site's
// own system — steel accent on a light technical ground, condensed headings.
// ---------------------------------------------------------------------------

const BG = '#f2f2f3';
const INK = '#1d1f20';
const STEEL = '#5980a6';
const STEEL_DARK = '#26333f';
const RULE = '#dfe4e9';
const MUTED = '#6b7378';
const HEAD_FONT = "'Barlow Condensed','Arial Narrow',Helvetica,Arial,sans-serif";
const BODY_FONT = "Barlow,Helvetica,Arial,sans-serif";

function eur(n) {
  return '€ ' + n.toFixed(2).replace('.', ',');
}

function cornerRow() {
  return `<tr>
    <td style="padding:8px 12px;font:400 12px/1 ${BODY_FONT};color:${STEEL};">+</td>
    <td style="padding:8px 12px;font:400 12px/1 ${BODY_FONT};color:${STEEL};text-align:right;">+</td>
  </tr>`;
}

const EMAIL_TEXT = {
  it: {
    company: 'Ragione sociale', address: 'Indirizzo', phone: 'Telefono', senderKicker: 'Dati del mittente', senderTitle: 'Il pacco parte a nome tuo',
    senderNote: 'Nessun nostro riferimento comparirà sul pacco: mittente e documento di trasporto riportano questi dati.',
    files: 'File caricati', ref: 'Riferimento materiale', link: 'Link file', material: 'Materiale da stampare',
    orderRef: (n) => `Riferimento ordine <strong>#${n}</strong> — citalo in ogni comunicazione.`,
    readyKicker: 'Consegna stimata', readyNote: 'Data indicativa: può variare per motivi legati al trasporto.',
    title: 'Ordine confermato', thanks: (name) => `Grazie per il tuo ordine, ${name}.`,
    detail: 'Dettaglio', qty: 'Q.tà', amount: 'Importo', totalPaid: 'Totale pagato', vat: 'IVA inclusa',
    ddt: (n) => `In allegato trovi il documento di trasporto (DDT-${n}.pdf). `,
    next: "Riceverai a breve la fattura elettronica e le istruzioni per l'invio del materiale da stampare.",
    place: 'Roma EUR',
    bonTitle: 'Ordine ricevuto', bonTotal: 'Totale da pagare', bonKicker: 'Pagamento con bonifico bancario',
    bonHolder: 'Intestatario', bonBank: 'Banca', bonCausale: 'Causale', bonAmount: 'Importo',
    bonNote: "La lavorazione inizia quando riceviamo l'accredito: i tempi di consegna partono da quel giorno. Con il bonifico istantaneo è quasi immediato, con quello ordinario servono 1–2 giorni lavorativi. Indica sempre la causale.",
    bonOwner: "BONIFICO DA RICEVERE — l'ordine NON è ancora pagato: stampa solo dopo aver verificato l'accredito.",
  },
  en: {
    company: 'Company name', address: 'Address', phone: 'Phone', senderKicker: 'Sender details', senderTitle: 'The parcel ships under your name',
    senderNote: 'None of our details will appear on the parcel: the sender and the delivery note show these details.',
    files: 'Uploaded files', ref: 'Material reference', link: 'File link', material: 'Print material',
    orderRef: (n) => `Order reference <strong>#${n}</strong> — please quote it in every message.`,
    readyKicker: 'Estimated delivery', readyNote: 'Indicative date: it may vary for shipping-related reasons.',
    title: 'Order confirmed', thanks: (name) => `Thank you for your order, ${name}.`,
    detail: 'Item', qty: 'Qty', amount: 'Amount', totalPaid: 'Total paid', vat: 'VAT included',
    ddt: (n) => `The delivery note (DDT-${n}.pdf) is attached. `,
    next: 'You will shortly receive the electronic invoice and instructions for sending your print material.',
    place: 'Rome EUR',
    bonTitle: 'Order received', bonTotal: 'Total to pay', bonKicker: 'Payment by bank transfer',
    bonHolder: 'Account holder', bonBank: 'Bank', bonCausale: 'Payment reference', bonAmount: 'Amount',
    bonNote: 'We start production once the transfer reaches our account, and delivery times count from that day. An instant transfer arrives almost immediately, a standard one takes 1–2 working days. Always include the payment reference.',
    bonOwner: 'BONIFICO DA RICEVERE',
  },
};

// Express / Overnight in the order lines (delivery labels like "Express 2 gg", "Overnight 1 g").
const RUSH_RE = /\b(Express|Overnight)\b/gi;
function rushLabel(order) {
  const txt = (order.lines || []).map((l) => l.description || '').join(' ');
  if (/\bOvernight\b/i.test(txt)) return 'Overnight';
  if (/\bExpress\b/i.test(txt)) return 'Express';
  return '';
}

function orderEmailHtml(order, total, md, hasDdt, lang, forOwner) {
  md = md || {};
  const T = EMAIL_TEXT[lang === 'en' ? 'en' : 'it'];
  const RUSH_STYLE = 'color:#d00000;font-weight:700;';
  const rush = forOwner ? rushLabel(order) : '';
  const rushBanner = rush
    ? `<tr><td style="padding:18px 32px 0;"><div style="border:2px solid #d00000;padding:12px 16px;font:700 22px/1.2 ${HEAD_FONT};letter-spacing:.04em;text-transform:uppercase;${RUSH_STYLE}">${rush}</div></td></tr>`
    : '';
  const rows = order.lines.map((l) => {
    const desc = forOwner ? String(l.description).replace(RUSH_RE, (m) => `<strong style="${RUSH_STYLE}">${m}</strong>`) : l.description;
    const lineTotal = l.unitPrice * l.quantity;
    const eanLine = l.ean
      ? `<div style="padding-top:4px;font:400 12px/1.4 ${BODY_FONT};color:${MUTED};letter-spacing:.04em;">EAN ${l.ean}</div>`
      : '';
    return `<tr>
      <td style="padding:14px 0;border-bottom:1px solid ${RULE};font:400 15px/1.45 ${BODY_FONT};color:${INK};">${desc}${eanLine}</td>
      <td style="padding:14px 0 14px 16px;border-bottom:1px solid ${RULE};font:400 15px/1.45 ${BODY_FONT};color:${MUTED};text-align:right;white-space:nowrap;">${l.quantity}×</td>
      <td style="padding:14px 0 14px 16px;border-bottom:1px solid ${RULE};font:400 15px/1.45 ${BODY_FONT};color:${INK};text-align:right;white-space:nowrap;">${eur(lineTotal)}</td>
    </tr>`;
  }).join('');

  // "Dati del mittente" — the customer's own company on the parcel instead of ours.
  // Collected in checkout.dc.html; until now it only reached the server log, never the email.
  const senderRows = md.sender_use === '1' ? [
    [T.company, md.sender_company || '—'],
    [T.address, [md.sender_address, md.sender_cap, md.sender_city].filter(Boolean).join(', ') || '—'],
    [T.phone, md.sender_phone || '—'],
  ] : [];
  const senderBlock = senderRows.length
    ? `<tr><td style="padding:26px 32px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:2px solid ${STEEL};border-collapse:separate;">
          <tr><td style="padding:14px 16px 4px;">
            <div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.16em;text-transform:uppercase;color:${STEEL};">${T.senderKicker}</div>
            <div style="font:600 20px/1.2 ${HEAD_FONT};color:${INK};padding-top:6px;">${T.senderTitle}</div>
          </td></tr>
          <tr><td style="padding:8px 16px 16px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
              ${senderRows.map(([k, v]) => `<tr>
                <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:600 12px/1.4 ${BODY_FONT};letter-spacing:.06em;text-transform:uppercase;color:${MUTED};width:140px;">${k}</td>
                <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:400 14px/1.4 ${BODY_FONT};color:${INK};">${v}</td>
              </tr>`).join('')}
            </table>
            <div style="padding-top:10px;font:400 13px/1.6 ${BODY_FONT};color:${MUTED};">${T.senderNote}</div>
          </td></tr>
        </table>
      </td></tr>`
    : '';

  // Material to print — files uploaded at checkout (sent as attachments by
  // /api/send-design-files) and/or a link the customer pasted.
  const designRows = [];
  if (md.design_files) designRows.push(`${T.files}: <strong style="color:${INK};">${md.design_files}</strong>`);
  if (md.design_ref) designRows.push(`${T.ref}: <strong style="color:${INK};">${md.design_ref}</strong>`);
  if (md.design_link) designRows.push(`${T.link}: <a href="${md.design_link}" style="color:${STEEL};">${md.design_link}</a>`);
  const designBlock = designRows.length
    ? `<tr><td style="padding:22px 32px 0;">
        <div style="border:1px solid ${RULE};padding:14px 16px;font:400 13px/1.7 ${BODY_FONT};color:${MUTED};">
          <div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.14em;text-transform:uppercase;color:${STEEL};padding-bottom:8px;">${T.material}</div>
          ${designRows.join('<br>')}
          <div style="padding-top:8px;color:${INK};">${T.orderRef(order.number)}</div>
        </div>
      </td></tr>`
    : '';

  // Consegna stimata (metadati ready_est / ready_est_en da create-checkout-session).
  const readyTxt = lang === 'en' ? (md.ready_est_en || md.ready_est) : md.ready_est;
  const readyBlock = readyTxt
    ? `<tr><td style="padding:22px 32px 0;">
        <div style="border:1px solid ${RULE};padding:14px 16px;">
          <div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.14em;text-transform:uppercase;color:${STEEL};padding-bottom:8px;">${T.readyKicker}</div>
          <div style="font:600 18px/1.3 ${BODY_FONT};color:${INK};">${readyTxt}</div>
          <div style="padding-top:6px;font:700 12.5px/1.5 ${BODY_FONT};color:#b42318;">${T.readyNote}${md.payment_method === 'Bonifico' ? (lang === 'en' ? ' Calculated as if paid today: it moves by the days the transfer takes to arrive.' : ' Calcolata come se il pagamento arrivasse oggi: slitta dei giorni che impiega il bonifico.') : ''}</div>
        </div>
      </td></tr>`
    : '';

  // Bonifico: coordinate bancarie per il cliente, avviso rosso per il titolare.
  const isBon = md.payment_method === 'Bonifico';
  const ibanFmt = String(md.bon_iban || '').replace(/(.{4})/g, '$1 ').trim();
  const bonRows = isBon ? [
    [T.bonHolder, md.bon_holder || ''], ['IBAN', `<strong style="letter-spacing:.04em;">${ibanFmt}</strong>`],
    ...(md.bon_bank ? [[T.bonBank, md.bon_bank]] : []),
    [T.bonCausale, `<strong>${lang === 'en' ? 'Order' : 'Ordine'} ${order.number}</strong>`], [T.bonAmount, `<strong>${eur(total)}</strong>`],
  ] : [];
  const bonBlock = !isBon ? '' : forOwner
    ? `<tr><td style="padding:18px 32px 0;"><div style="border:2px solid #d00000;padding:12px 16px;font:700 16px/1.35 ${BODY_FONT};color:#d00000;">${T.bonOwner}</div></td></tr>`
    : `<tr><td style="padding:22px 32px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:2px solid ${STEEL};border-collapse:separate;">
          <tr><td style="padding:14px 16px 4px;"><div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.16em;text-transform:uppercase;color:${STEEL};">${T.bonKicker}</div></td></tr>
          <tr><td style="padding:8px 16px 16px;">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
              ${bonRows.map(([k, v]) => `<tr>
                <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:600 12px/1.4 ${BODY_FONT};letter-spacing:.06em;text-transform:uppercase;color:${MUTED};width:140px;">${k}</td>
                <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:400 15px/1.4 ${BODY_FONT};color:${INK};">${v}</td>
              </tr>`).join('')}
            </table>
            <div style="padding-top:10px;font:400 13px/1.6 ${BODY_FONT};color:${MUTED};">${T.bonNote}</div>
          </td></tr>
        </table>
      </td></tr>`;

  return `<!DOCTYPE html>
<html lang="${lang === 'en' ? 'en' : 'it'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:${BG};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BG};padding:32px 16px;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:#ffffff;border:1px solid ${RULE};">

      <tr><td style="background:${STEEL_DARK};padding:26px 32px;">
        <div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.18em;text-transform:uppercase;color:${STEEL};">Tipografia Online</div>
        <div style="font:600 34px/1.05 ${HEAD_FONT};letter-spacing:.01em;color:#ffffff;padding-top:8px;">${isBon ? T.bonTitle : T.title}</div>
      </td></tr>

      <tr><td style="padding:0 32px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cornerRow()}</table>
      </td></tr>

      <tr><td style="padding:8px 32px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
          <td style="font:400 16px/1.5 ${BODY_FONT};color:${INK};">${T.thanks(order.customer.name)}</td>
          <td style="text-align:right;vertical-align:top;white-space:nowrap;">
            <span style="display:inline-block;border:1px solid ${RULE};padding:5px 10px;font:600 13px/1 ${BODY_FONT};letter-spacing:.08em;color:${STEEL};">#${order.number}</span>
          </td>
        </tr></table>
      </td></tr>
      ${rushBanner}
      ${bonBlock}

      <tr><td style="padding:26px 32px 0;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">
          <tr>
            <td style="padding-bottom:8px;border-bottom:2px solid ${INK};font:600 11px/1 ${BODY_FONT};letter-spacing:.14em;text-transform:uppercase;color:${MUTED};">${T.detail}</td>
            <td style="padding-bottom:8px;border-bottom:2px solid ${INK};font:600 11px/1 ${BODY_FONT};letter-spacing:.14em;text-transform:uppercase;color:${MUTED};text-align:right;">${T.qty}</td>
            <td style="padding-bottom:8px;border-bottom:2px solid ${INK};font:600 11px/1 ${BODY_FONT};letter-spacing:.14em;text-transform:uppercase;color:${MUTED};text-align:right;">${T.amount}</td>
          </tr>
          ${rows}
          <tr>
            <td colspan="2" style="padding:18px 0 0;font:600 13px/1 ${BODY_FONT};letter-spacing:.1em;text-transform:uppercase;color:${MUTED};">${isBon ? T.bonTotal : T.totalPaid}</td>
            <td style="padding:18px 0 0;font:600 30px/1 ${HEAD_FONT};color:${INK};text-align:right;white-space:nowrap;">${eur(total)}</td>
          </tr>
          <tr><td colspan="3" style="padding-top:4px;font:400 12px/1.4 ${BODY_FONT};color:${MUTED};text-align:right;">${T.vat}</td></tr>
        </table>
      </td></tr>

      ${readyBlock}
      ${senderBlock}
      ${designBlock}
      <tr><td style="padding:28px 32px 0;">
        <div style="border-top:1px solid ${RULE};padding-top:18px;font:400 14px/1.6 ${BODY_FONT};color:${MUTED};">
          ${hasDdt ? T.ddt(order.number) : ''}${T.next}
        </div>
      </td></tr>

      <tr><td style="padding:0 32px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${cornerRow()}</table>
      </td></tr>

      <tr><td style="padding:0 32px 28px;">
        <div style="font:400 12px/1.6 ${BODY_FONT};color:${MUTED};">
          Tipografia Online · ${T.place} · <a href="https://tipografia.online" style="color:${STEEL};text-decoration:none;">tipografia.online</a>
        </div>
      </td></tr>

    </table>
  </td></tr>
</table>
</body></html>`;
}

// Avviso ZTL per il titolare: zona, orari dei varchi e, per la Struttura, se sono attivi a montaggio/smontaggio.
function ztlBlockHtml(stops) {
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const itD = (d) => d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4);
  const items = stops.map((s) => {
    const head = `<strong>${esc(s.label)}:</strong> ${esc([s.address, s.cap, s.city].filter(Boolean).join(', '))}`;
    if (s.uncertain) return `<p style="margin:0 0 10px;">${head}<br>Indirizzo non trovato sulla mappa, ma il CAP ${esc(s.cap)} comprende vie in ZTL: <strong>verifica a mano</strong>.</p>`;
    const zones = s.zones.map((z) => {
      const checks = z.checks.map((c) => `${esc(c.label)} ${itD(c.date)} ore ${esc(c.time)}: ${c.active ? '<strong style="color:#8a2f27;">varco ATTIVO</strong>' : 'varco spento'}`).join(' · ');
      return `• <strong>${esc(z.name)}</strong> — attiva ${esc(z.hours)}${checks ? '<br>&nbsp;&nbsp;' + checks : ''}`;
    }).join('<br>');
    return `<p style="margin:0 0 10px;">${head}<br>${zones}</p>`;
  }).join('');
  return `<div style="max-width:600px;margin:16px auto 0;padding:16px 18px;border:2px solid #c0392b;background:#fdf1ef;font:400 14px/1.5 ${BODY_FONT};color:${INK};">
    <div style="font:700 13px/1.3 ${BODY_FONT};letter-spacing:.06em;text-transform:uppercase;color:#8a2f27;margin-bottom:8px;">Consegna in ZTL — Roma</div>
    ${items}
    <p style="margin:6px 0 0;font-size:12.5px;color:${MUTED};">Con il furgone serve il permesso ZTL Merci, oppure consegna con il varco spento. Gli alberghi possono autorizzare solo targhe di ospiti che pernottano, non consegne. Orari: romamobilita.it (aggiornati al 28/07/2026).</p>
  </div>`;
}

function ownerBlockHtml(order, buyerEmail, session, fatturaLink, hasXml, xmlWarnings) {
  const md = session.metadata || {};
  const later = md.inv_later === '1';
  const rowsData = [
    ['Cliente', order.customer.name],
    ...(later ? [['Dati fattura', '<b>In attesa</b>: il cliente li inserisce dopo il pagamento (passo 2). Riceverai l\'email «Dati fattura ordine #' + order.number + '» con l\'XML.']] : []),
    ['Email', buyerEmail || '—'],
    ...(later ? [] : [['Tipo', order.customer.isCompany ? 'Azienda' : 'Privato'],
    ['P. IVA / CF', order.customer.vatNumber || order.customer.fiscalCode || '—'],
    ['Indirizzo', [order.customer.address, order.customer.cap, order.customer.city].filter(Boolean).join(', ') || '—']]),
    ['Spedizione', md.shipping_zone === 'ritiro' ? 'RITIRO IN SEDE (gratuito)' : md.ship_same === '0'
      ? [md.ship_name, md.ship_address, md.ship_cap, md.ship_city, md.shipping_zone === 'ue' ? md.ship_country : ''].filter(Boolean).join(', ')
      : 'Come fatturazione' + (md.shipping_zone === 'ue' && md.ship_country ? ' — ' + md.ship_country : '')],
    ['Cellulare consegna', md.ship_phone || '—'],
    ['Lingua cliente', md.lang === 'en' ? 'Inglese' : 'Italiano'],
    ['Pagamento', md.payment_method === 'PayPal' ? `PayPal (ordine ${md.paypal_order || '—'})` : md.payment_method === 'Bonifico' ? 'BONIFICO — da verificare sul conto prima di stampare' : md.payment_method === 'Nexi' ? `Carta (Nexi) — transazione ${md.nexi_order || '—'}, autorizzazione ${md.nexi_auth || '—'}` : 'Carta (Stripe)'],
  ];
  if (hasXml) {
    const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const warn = (xmlWarnings || []).length
      ? `<br><span style="color:#8a2f27;">Da controllare prima di caricare su Aruba:</span><br>${xmlWarnings.map((w) => '• ' + esc(w)).join('<br>')}`
      : '';
    rowsData.push(['Fattura Aruba', `XML allegato (senza numero, lingua copia cortesia: Inglese)${warn}${fatturaLink ? `<br><a href="${fatturaLink}" style="color:${STEEL};font-weight:600;">Correggi dati e rigenera XML</a>` : ''}`]);
  } else if (fatturaLink && !later) {
    rowsData.push(['Fattura Aruba', `<a href="${fatturaLink}" style="color:${STEEL};font-weight:600;">Crea fattura XML</a>`]);
  }
  if (md.product_ean || md.product_id) {
    rowsData.push(['EAN / Cod. prodotto', [md.product_ean, md.product_id].filter(Boolean).join(' · ')]);
  }
  if (md.sender_use === '1') {
    rowsData.push(['Mittente sul pacco', [md.sender_company, md.sender_address, md.sender_cap, md.sender_city].filter(Boolean).join(', ') || '—']);
  }
  if (md.design_files) {
    rowsData.push(['File design', `${md.design_files}${md.design_ref ? ' — rif. ' + md.design_ref : ''} (ricevuti come allegati in email separata)`]);
  }
  if (md.design_link) {
    rowsData.push(['Link file', `<a href="${md.design_link}" style="color:${STEEL};">${md.design_link}</a>`]);
  }
  const rows = rowsData.map(([k, v]) => `<tr>
    <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:600 12px/1.4 ${BODY_FONT};letter-spacing:.06em;text-transform:uppercase;color:${MUTED};width:150px;">${k}</td>
    <td style="padding:7px 0;border-bottom:1px solid ${RULE};font:400 14px/1.4 ${BODY_FONT};color:${INK};">${v}</td>
  </tr>`).join('');

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BG};padding:0 16px 32px;">
  <tr><td align="center">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:#ffffff;border:1px solid ${RULE};">
      <tr><td style="padding:22px 32px 6px;">
        <div style="font:600 11px/1 ${BODY_FONT};letter-spacing:.16em;text-transform:uppercase;color:${STEEL};">Dati per l'evasione</div>
      </td></tr>
      <tr><td style="padding:8px 32px 26px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;">${rows}</table>
      </td></tr>
    </table>
  </td></tr>
</table>`;
}

// Raw body is required for Stripe signature verification. Must be assigned AFTER the
// handler above, otherwise `module.exports = handler` discards it.
module.exports.config = { api: { bodyParser: false } };
module.exports.processPaidOrder = processPaidOrder;
module.exports.orderRef = orderRef;
module.exports.buildFatturaData = buildFatturaData;
module.exports.sendEmail = sendEmail;
module.exports.OWNER_EMAIL = OWNER_EMAIL;
