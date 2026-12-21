// Vercel serverless function — notifica server-to-server di Nexi ("urlpost").
// Arriva anche se il cliente chiude il browser prima di tornare sul sito: controlla la firma e avvisa il titolare
// che il pagamento è stato incassato. L'email completa dell'ordine parte quando il cliente torna sulla pagina "grazie".
const { verifyReturn } = require('./_nexi');
const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const p = Object.assign({}, req.query || {}, typeof req.body === 'object' && req.body ? req.body : {});
  const v = verifyReturn(p);
  if (!v.macValid) { res.status(400).send('Invalid signature'); return; }
  if (v.esito !== 'OK') { res.status(200).send('OK'); return; }
  try {
    const { sendEmail, OWNER_EMAIL, orderRef } = require('./stripe-webhook');
    const ref = orderRef({ id: String(p.codTrans) });
    const amount = (parseInt(p.importo, 10) / 100).toFixed(2).replace('.', ',');
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#1d1d1f"><p><strong>Pagamento Nexi ricevuto</strong></p>`
      + `<p>Ordine <strong>#${esc(ref)}</strong> · € ${esc(amount)} · transazione ${esc(p.codTrans)} · autorizzazione ${esc(p.codAut)}.</p>`
      + `<p style="color:#6e6e73">Questo è l'avviso di Nexi. L'email completa dell'ordine (con DDT e dati) arriva quando il cliente torna sulla pagina di conferma: se non arriva, l'ordine è comunque pagato, verifica la transazione nel back office Nexi.</p></div>`;
    await sendEmail({ to: OWNER_EMAIL, subject: `Pagamento Nexi ricevuto — #${ref} — € ${amount}`, html });
  } catch (e) { console.error('nexi-notify', e); }
  res.status(200).send('OK');
};
