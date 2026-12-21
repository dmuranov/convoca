// One-off repair: close every open/announced grant that BDNS lists as a direct award to a named
// partner (a "convenio" or "acuerdo marco").
//
// Direct awards ("Concesión directa", e.g. the Diputación de Palencia's convenios with one named
// university, association or town) have nobody to apply: the ingest closes them since 80757e0
// (2026-10-08), but rows prepared before that kept the status they had, and scripts/fix-end-dates.js
// only revisited rows without an end date - these have one (the convenio's end, "31/12/2026").
// Found 2026-12-21: "subvenciones para el ayuntamiento de Villotilla" was offered a Universidad de
// Valladolid chair, an anti-bullying association's grant and a maths olympiad as open calls.
//
//   node scripts/close-direct-awards.js --dry-run
//   node scripts/close-direct-awards.js
import 'dotenv/config';
import { db } from '../src/db.js';
import { bdnsGet } from '../src/ingest/bdns.js';
import { isDirectAward } from '../src/ingest/enrich.js';
import { pingIndexNow } from '../src/indexnow.js';
import { grantPath, BASE_URL } from '../src/seoUtils.js';

const DRY = process.argv.includes('--dry-run');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const NAMED_PARTNER = /\bCONVENIOS?\b|ACUERDO MARCO|NOMINATIV/i;

const rows = db.prepare(`SELECT id, bdns_ref, status, published, plain_title, title
  FROM grant_row WHERE status IN ('OPEN','ANNOUNCED') AND skip_reason IS NULL AND direct_call IS NOT 1 ORDER BY created_at`).all();
console.log(`${rows.length} open/announced grants to check against BDNS`);

const close = db.prepare(`UPDATE grant_row SET status = 'CLOSED', closed_at = COALESCE(closed_at, ?) WHERE id = ?`);
let closed = 0, failed = 0;
const ping = [];
for (const [i, r] of rows.entries()) {
  try {
    const detail = await bdnsGet('/convocatorias', { numConv: r.bdns_ref });
    // Only agreements with a named partner. BDNS also files real calls as "Concesión directa -
    // canónica/instrumental" (ICE R&D "convocatoria", self-employment aid in Tierra de Campos by
    // order of arrival, wine-sector investment): those stay open.
    if (isDirectAward(detail) && NAMED_PARTNER.test(detail.descripcion || '')) {
      closed++;
      console.log(`  ${r.bdns_ref} ${r.status}->CLOSED${r.published ? ' (published)' : ''} ${detail.tipoConvocatoria} | ${(r.plain_title || r.title).slice(0, 90)}`);
      if (!DRY) close.run(new Date().toISOString(), r.id);
      if (r.published) ping.push(BASE_URL + grantPath(r));
    }
  } catch (e) { failed++; console.warn(`  ${r.bdns_ref}: ${e.message}`); }
  if ((i + 1) % 200 === 0) console.log(`  ... ${i + 1}/${rows.length}`);
  await sleep(250);
}
if (!DRY && ping.length) await pingIndexNow(ping);
console.log(`${DRY ? '[dry run] ' : ''}done: ${closed} direct awards closed (${ping.length} published); ${failed} failed`);
process.exit(0);
