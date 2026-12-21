// Vercel serverless function — POST /api/nexi-confirm
// Ritorno da Nexi sulla pagina "grazie": body { nexi: { codTrans, esito, importo, divisa, data, orario, codAut, mac }, ticket }.
// Controlla la firma di Nexi e il ticket firmato dal server (stesso codTrans e stesso importo), poi manda
// email al cliente e al titolare + DDT, come per Stripe e PayPal. Gli importi non arrivano mai dal browser.
const { paidSession, firstTime } = require('./_nexi');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') { res.status(405).json({ error: 'Method not allowed' }); return; }
  try {
    const b = req.body || {};
    const r = paidSession(b.nexi || {}, b.ticket);
    if (r.error) { res.status(400).json({ error: r.error }); return; }
    const { processPaidOrder, orderRef } = require('./stripe-webhook');
    const ref = orderRef(r.session);
    if (await firstTime(r.session.id)) {
      await processPaidOrder(r.session, r.lines);
    } else {
      console.log('Nexi: ordine già elaborato', r.session.id);
    }
    res.status(200).json({ ok: true, ref });
  } catch (err) {
    console.error('nexi-confirm', err);
    res.status(500).json({ error: 'Conferma non riuscita' });
  }
};
