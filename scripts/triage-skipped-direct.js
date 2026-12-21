// One-off catch-up for src/ingest/triage.js: the "Concesión directa" records the poll skipped
// before triage existed (~17k, 2026-12-21). Each is re-read from BDNS; only those still open go
// to triage, and only the public calls among them to the normal summary (then the hourly
// auto-publish puts them on the site).
//
// "Still open": a stated end date today or later, or - with no end date - registered in the last
// RECENT_DAYS days. An undated record from September is far more likely over than open, and an
// open-looking page for it would be worse than no page.
//
//   node scripts/triage-skipped-direct.js --dry-run     # counts only, no AI
//   node scripts/triage-skipped-direct.js
import 'dotenv/config';
import { db } from '../src/db.js';
import { bdnsGet } from '../src/ingest/bdns.js';
import { enrichBatch, endDateFromDetail } from '../src/ingest/enrich.js';
import { closedReason, openDirectCalls } from '../src/ingest/poll.js';
import { todayInSpain } from '../src/seoUtils.js';

const DRY = process.argv.includes('--dry-run');
const RECENT_DAYS = Number(process.env.TRIAGE_RECENT_DAYS || 60);
const CHUNK = 1000;
const NAMED = /\bCONVENIOS?\b|NOMINATIV|ADDENDA|ADENDA/i;   // no AI needed for these
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const today = todayInSpain();
const recentFrom = new Date(Date.now() - RECENT_DAYS * 86400000).toISOString().slice(0, 10);

const rows = db.prepare(`SELECT id, bdns_ref, title FROM grant_row
  WHERE skip_reason LIKE 'no competitiva (Concesión directa%' AND direct_call IS NULL ORDER BY created_at DESC`).all();
console.log(`${rows.length} skipped direct awards not yet triaged`);

const markNamed = db.prepare('UPDATE grant_row SET direct_call = 0 WHERE id = ?');
const items = [];
let named = 0, closed = 0, stale = 0, failed = 0;
for (const [n, r] of rows.entries()) {
  if (NAMED.test(r.title || '')) { named++; if (!DRY) markNamed.run(r.id); continue; }
  try {
    const detail = await bdnsGet('/convocatorias', { numConv: r.bdns_ref });
    if (closedReason(detail, today)) closed++;
    else if (!endDateFromDetail(detail) && (detail.fechaRecepcion || '') < recentFrom) stale++;
    else items.push({ id: r.id, ref: r.bdns_ref, detail });
  } catch (e) { failed++; }
  if ((n + 1) % 500 === 0) console.log(`  ... ${n + 1}/${rows.length}: ${items.length} to triage`);
  await sleep(250);
}
console.log(`named by title ${named}, closed ${closed}, undated and older than ${RECENT_DAYS}d ${stale}, BDNS failed ${failed}; ${items.length} to triage`);
if (DRY) { console.log(`[dry run] triage would cost about $${(items.length * 0.0002).toFixed(2)}`); process.exit(0); }

let enriched = 0;
for (let i = 0; i < items.length; i += CHUNK) {
  const calls = await openDirectCalls(items.slice(i, i + CHUNK));
  const r = await enrichBatch(calls);
  enriched += r.enriched;
}
console.log(`done: ${enriched} public calls summarised (published by the hourly auto-publish)`);
process.exit(0);
