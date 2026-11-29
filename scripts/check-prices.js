#!/usr/bin/env node
// Controllo prezzi PRIMA di caricare su GitHub:  node scripts/check-prices.js
//
// Confronta, prodotto per prodotto, il prezzo che il catalogo MOSTRA (PRODUCTS e funzioni
// compute…Price in app.js) con quello che il checkout INCASSA (priceItem in
// api/create-checkout-session.js, listino api/_pricing-data.js). Prova tutte le fasce, le consegne
// e una serie di configurazioni per i prodotti a formula. Esce con codice 1 se trova differenze.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

// Il checkout carica Stripe e Vercel Blob: per il controllo bastano dei segnaposto.
const realLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'stripe') return function Stripe() { return {}; };
  if (req === '@vercel/blob') return {};
  return realLoad.call(this, req, ...rest);
};
const { priceItem } = require(path.join(ROOT, 'api', 'create-checkout-session.js'));
const { PRICING } = require(path.join(ROOT, 'api', '_pricing-data'));
Module._load = realLoad;

// app.js: si eseguono solo le dichiarazioni di primo livello (const / function), non l'interfaccia.
function loadApp() {
  const src = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
  const ctx = vm.createContext({ Math, Object, Array, String, Number, parseInt, parseFloat, isNaN, JSON, Date, Intl, Set, Map, console: { log() {}, warn() {}, error() {} } });
  const re = /(^|\n)(const [A-Za-z_$][\w$]* *=|function [\w$]+ *\()/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[1].length;
    const isFn = src.startsWith('function', start);
    let i = start, depth = 0, str = null, body = false;
    for (; i < src.length; i++) {
      const c = src[i];
      if (str) { if (c === '\\') { i++; continue; } if (c === str) str = null; continue; }
      if (c === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); i = e < 0 ? src.length : e; if (depth === 0 && body && !isFn) break; continue; }
      if (c === '"' || c === "'" || c === '`') { str = c; continue; }
      if ('{[('.includes(c)) { depth++; body = true; continue; }
      if ('}])'.includes(c)) { depth--; if (depth === 0 && isFn && c === '}') { i++; break; } continue; }
      if (depth === 0 && c === ';') { i++; break; }
      if (depth === 0 && c === '\n' && body && !isFn) break;
    }
    try { vm.runInContext(src.slice(start, i).replace(/^const /, 'var '), ctx, { timeout: 500 }); } catch (e) { /* dipende dal browser */ }
    re.lastIndex = i;
  }
  return ctx;
}

const app = loadApp();
if (!Array.isArray(app.PRODUCTS)) { console.error('Impossibile leggere PRODUCTS da app.js'); process.exit(2); }

const problems = [];
const skipped = [];
let compared = 0;
const cents = (eur) => Math.round(eur * 100);
const server = (product, it) => priceItem(product, it).unitAmountCents;
function cmp(p, what, clientEur, it) {
  let srv;
  try { srv = server(PRICING[p.id], it); } catch (e) { problems.push(`${p.id} ${p.nome}: ${what} — il checkout rifiuta l'ordine (${e.message})`); return; }
  compared++;
  if (Math.abs(cents(clientEur) - srv) > 1) problems.push(`${p.id} ${p.nome}: ${what} — catalogo € ${clientEur.toFixed(2)} ≠ checkout € ${(srv / 100).toFixed(2)}`);
}
// Valori di prova tra min e max (inclusi), arrotondati a 1 decimale come fa il checkout.
const range = (a, b, n) => [...new Set(Array.from({ length: n }, (_, k) => Math.round((a + (b - a) * k / Math.max(1, n - 1)) * 10) / 10))];
// Quantità: solo numeri interi.
const rangeInt = (a, b, n) => [...new Set(range(a, b, n).map((x) => Math.round(x)))];
const idx = (arr) => (Array.isArray(arr) ? arr.map((_, i) => i) : [0]);

for (const p of app.PRODUCTS) {
  const pr = p.pricing || {};
  if (!PRICING[p.id]) { if (!['quote'].includes(pr.type) && !p.hidden) skipped.push(`${p.id} ${p.nome} (${pr.type}: non nel listino server)`); continue; }
  const before = compared;
  const f0 = (o) => ({ productId: p.id, ...o });
  switch (pr.type) {
    case 'tiersDelivery':
      pr.tiersByDelivery.forEach((tiers, d) => tiers.forEach((t, i) => cmp(p, `consegna ${d}, ${t.qty} ${pr.unit || 'copie'}`, t.price, f0({ deliveryIndex: d, tierIndex: i }))));
      break;
    case 'tiers':
      pr.tiers.forEach((t, i) => cmp(p, `${t.qty} copie`, t.price, f0({ tierIndex: i })));
      break;
    case 'size':
      pr.variants.forEach((v, i) => cmp(p, v.label || 'variante ' + i, v.price, f0({ sizeIndex: i })));
      break;
    case 'flat': case 'imageSwatch':
      cmp(p, 'prezzo', pr.price, f0({}));
      break;
    case 'businessCardStrategici':
      pr.formats.forEach((fo, fi) => fo.papers.forEach((pa, pi) => pa.deliveries.forEach((de, di) => de.prices.forEach((pc, ti) =>
        cmp(p, `${fo.label} / ${pa.label} / ${de.label} / fascia ${ti}`, pc, f0({ formula: { formatIndex: fi, paperIndex: pi, deliveryIndex: di }, tierIndex: ti }))))));
      break;
    case 'businessCardRilievo':
      pr.formats.forEach((fo, fi) => fo.papers.forEach((pa, pi) => pa.tiers.forEach((t, ti) =>
        cmp(p, `${fo.label} / ${pa.label} / ${t.qty} copie`, t.price, f0({ formula: { formatIndex: fi, paperIndex: pi }, tierIndex: ti })))));
      break;
    case 'formula':
      for (const qty of [1, 2, 3, 5, 10]) for (const strutturaIdx of idx(pr.strutturaChoices)) for (const tempi of (pr.tempiChoices || ['72H', '24H'])) {
        const f = { qty, strutturaIdx, tempi };
        cmp(p, `${qty}pz, struttura ${strutturaIdx}, ${tempi}`, app.computeFormulaPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    case 'striscioniPvc':
      for (const consegnaIdx of [0, 1]) for (const occhielliIdx of [0, 1]) for (const formatIdx of idx(pr.rates2gg)) for (const qty of [1, 5, 20]) {
        const f = { consegnaIdx, occhielliIdx, formatIdx, qty };
        cmp(p, `formato ${formatIdx}, consegna ${consegnaIdx}, occhielli ${occhielliIdx}, ${qty}pz`, app.computeStriscioniPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    case 'forexPvc':
      pr.fa.forEach((byCons, spessoreIdx) => byCons.forEach((byFmt, consegnaIdx) => byFmt.forEach((tiers, formatIdx) => [1, Math.ceil(tiers.length / 2), tiers.length].forEach((qty) => {
        const f = { spessoreIdx, stampaIdx: 0, consegnaIdx, formatIdx, qty, custom: false };
        cmp(p, `spessore ${spessoreIdx}, consegna ${consegnaIdx}, formato ${formatIdx}, ${qty}pz`, app.computeForexPrice(p, { ...f }), f0({ formula: f }));
      }))));
      break;
    case 'adesivoInterno':
      for (const larghezza of range(pr.larghezza.min, pr.larghezza.max, 3)) for (const altezza of range(pr.altezza.min, pr.altezza.max, 3)) for (const qty of rangeInt(pr.qty.min, Math.min(pr.qty.max, 100), 3)) for (const sagomaIdx of idx(pr.sagomaMultiplier)) {
        const f = { larghezza, altezza, qty, sagomaIdx };
        cmp(p, `${larghezza}×${altezza} cm, ${qty}pz, sagoma ${sagomaIdx}`, app.computeAdesivoPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    case 'adesiviPrespaziati':
      for (const base of range(pr.base.min, pr.base.max, 3)) for (const altezza of range(pr.altezza.min, pr.altezza.max, 3)) for (const copie of rangeInt(pr.copie.min, Math.min(pr.copie.max, 50), 3)) for (const lavorazioneIdx of idx(pr.lavorazioni)) {
        const f = { materialeIdx: 0, coloreIdx: 0, base, altezza, copie, lavorazioneIdx };
        cmp(p, `${base}×${altezza} cm, ${copie} copie, lavorazione ${lavorazioneIdx}`, app.computePrespaziatiPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    case 'bv24h':
      if (typeof app.computeBv24hPrice !== 'function') { skipped.push(`${p.id} ${p.nome} (bv24h)`); break; }
      for (const larghezza of range(pr.larghezza.min, pr.larghezza.max, 2)) for (const altezza of range(pr.altezza.min, pr.altezza.max, 2)) for (const qty of rangeInt(pr.qty.min, Math.min(pr.qty.max, 500), 3))
        for (const latiIdx of idx(pr.latiMultiplier)) for (const cartaIdx of idx(pr.cartaMultiplier)) for (const soggettiIdx of idx(pr.soggettiMultiplier)) {
          const f = { larghezza, altezza, qty, latiIdx, cartaIdx, soggettiIdx };
          cmp(p, `${larghezza}×${altezza} cm, ${qty}pz, lati ${latiIdx}, carta ${cartaIdx}, soggetti ${soggettiIdx}`, app.computeBv24hPrice(p, { ...f }), f0({ formula: f }));
        }
      break;
    case 'locandine250': {
      const fmts = idx(pr.formatRates);
      for (const formatIdx of fmts) for (const cartaIdx of idx(pr.cartaMultiplier)) for (const qty of rangeInt(pr.qty.min, Math.min(pr.qty.max, 50), 3)) {
        const f = { formatIdx, cartaIdx, qty };
        cmp(p, `formato ${formatIdx}, carta ${cartaIdx}, ${qty}pz`, app.computeLocandinePrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    }
    case 'scatolaGioielli':
      for (const qty of rangeInt(pr.qty.min, Math.min(pr.qty.max, 200), 4)) for (const misuraIdx of idx(pr.misuraRate)) {
        const f = { qty, misuraIdx, coloreIdx: 0 };
        cmp(p, `${qty}pz, misura ${misuraIdx}`, app.computeScatolaPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    case 'rilegature':
      for (const qty of [1, 3, 8, 20]) for (const pagCol of [0, 25, 120]) for (const pagBn of [20, 60]) for (const latiIdx of [0, 1]) for (const cartaIdx of idx(pr.cartaRate)) {
        const f = { qty, pagCol, pagBn, latiIdx, cartaIdx };
        cmp(p, `${qty} copie, ${pagCol} col + ${pagBn} b/n, lati ${latiIdx}, carta ${cartaIdx}`, app.computeRilegaturaPrice(p, { ...f }), f0({ formula: f }));
      }
      break;
    default:
      skipped.push(`${p.id} ${p.nome} (${pr.type})`);
  }
  if (compared === before && !skipped.some((s) => s.startsWith(p.id + ' '))) skipped.push(`${p.id} ${p.nome} (${pr.type}: nessun prezzo confrontabile)`);
}

console.log(`Prezzi confrontati: ${compared}`);
if (skipped.length) console.log(`Non controllati automaticamente (${skipped.length}):\n  ` + skipped.join('\n  '));
if (problems.length) {
  const uniq = [...new Set(problems)];
  console.log(`\n✗ ${uniq.length} DIFFERENZE tra catalogo e checkout. Prodotti coinvolti:`);
  const byProd = {};
  uniq.forEach((x) => { const k = x.split(':')[0]; byProd[k] = (byProd[k] || 0) + 1; });
  Object.entries(byProd).forEach(([k, n]) => console.log(`  ${k} — ${n} combinazioni`));
  console.log('Dettaglio (prime 60):');
  uniq.slice(0, 60).forEach((x) => console.log('  - ' + x));
  if (uniq.length > 60) console.log(`  … e altre ${uniq.length - 60}`);
  process.exit(1);
}
console.log('\n✓ Nessuna differenza: i prezzi del catalogo coincidono con quelli incassati.');
