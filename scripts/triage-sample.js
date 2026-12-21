// Spot-check src/ingest/triage.js on a random sample of skipped direct awards; saves nothing.
//   node scripts/triage-sample.js [n]
import 'dotenv/config';
import { db } from '../src/db.js';
import { bdnsGet } from '../src/ingest/bdns.js';
import { triageDirectAwards } from '../src/ingest/triage.js';

const N = Number(process.argv[2] || 60);
const rows = db.prepare(`SELECT id, bdns_ref, title FROM grant_row
  WHERE skip_reason LIKE 'no competitiva (Concesión directa%' AND created_at >= date('now','-30 days')
    AND title NOT LIKE '%NOMINATIV%' AND upper(title) NOT LIKE '%CONVENI%'
  ORDER BY random() LIMIT ?`).all(N);
const items = [];
for (const r of rows) {
  try { items.push({ grantId: r.id, bdnsRef: r.bdns_ref, detail: await bdnsGet('/convocatorias', { numConv: r.bdns_ref }) }); } catch {}
  await new Promise(res => setTimeout(res, 250));
}
const v = await triageDirectAwards(items, { save: false });
for (const i of items) console.log(v.get(i.grantId) === true ? 'CALL ' : v.has(i.grantId) ? 'named' : '  ?  ',
  i.bdnsRef, (i.detail.tipoConvocatoria || '').replace('Concesión directa - ', '').padEnd(12), (i.detail.descripcion || '').replace(/\s+/g, ' ').slice(0, 100));
process.exit(0);
