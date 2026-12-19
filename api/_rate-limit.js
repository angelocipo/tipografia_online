// Limite di richieste per gli endpoint anonimi che mandano email (es. ordine con bonifico).
// Con Upstash Redis / Vercel KV collegato (KV_REST_API_URL + KV_REST_API_TOKEN oppure
// UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN, le stesse di _bookings.js) il conteggio è
// condiviso fra tutte le istanze. Senza quelle variabili si conta in memoria, per singola istanza:
// meglio di niente, ma un attaccante paziente può superarlo (aggiungi il database per un limite vero).

const mem = new Map();
const kvUrl = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '';
const kvToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';

async function kvIncr(key, ttlSec) {
  const r = await fetch(kvUrl().replace(/\/$/, '') + '/pipeline', {
    method: 'POST',
    headers: { Authorization: `Bearer ${kvToken()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([['INCR', key], ['EXPIRE', key, String(ttlSec), 'NX']]),
  });
  const j = await r.json();
  if (!r.ok || !Array.isArray(j) || j[0].error) throw new Error('KV rate limit: ' + r.status);
  return Number(j[0].result);
}

function memIncr(key, ttlSec) {
  const now = Date.now();
  const e = mem.get(key);
  if (!e || e.until <= now) { mem.set(key, { n: 1, until: now + ttlSec * 1000 }); return 1; }
  e.n += 1;
  return e.n;
}

// rules: [{ key, max, ttlSec }] → true se tutte sotto il limite (ogni chiamata conta).
async function allow(rules) {
  let ok = true;
  for (const r of rules) {
    const k = 'tp:rl:' + r.key;
    let n;
    if (kvUrl() && kvToken()) {
      try { n = await kvIncr(k, r.ttlSec); } catch (e) { console.error(e.message); n = memIncr(k, r.ttlSec); }
    } else {
      n = memIncr(k, r.ttlSec);
    }
    if (n > r.max) ok = false;
  }
  return ok;
}

function clientIp(req) {
  const h = (req && req.headers) || {};
  return String(h['x-real-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || '').trim() || 'unknown';
}

module.exports = { allow, clientIp };
