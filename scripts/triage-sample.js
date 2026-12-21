// Spot-check src/ingest/triage.js; saves nothing.
//   node scripts/triage-sample.js [n]            random sample of recent skipped direct awards
//   node scripts/triage-sample.js 948555 943665  these BDNS references
import 'dotenv/config';
import { db } from '../src/db.js';
import { bdnsGet } from '../src/ingest/bdns.js';
import { triageDirectAwards } from '../src/ingest/triage.js';

const args = process.argv.slice(2);
const refs = args.length > 1 || (args[0] && args[0].length > 4) ? args : null;
const rows = refs ? refs.map(r => ({ id: r, bdns_ref: r }))
  : db.prepare(`SELECT id, bdns_ref FROM grant_row
      WHERE skip_reason LIKE 'no competitiva (Concesión directa%' AND created_at >= date('now','-30 days')
        AND title NOT LIKE '%NOMINATIV%' AND upper(title) NOT LIKE '%CONVENI%'
      ORDER BY random() LIMIT ?`).all(Number(args[0] || 60));
const items = [];
for (const r of rows) {
  try { items.push({ grantId: r.id, bdnsRef: r.bdns_ref, detail: await bdnsGet('/convocatorias', { numConv: r.bdns_ref }) }); } catch {}
  await new Promise(res => setTimeout(res, 250));
}
const v = await triageDirectAwards(items, { save: false });
for (const i of items) console.log(v.get(i.grantId) === true ? 'CALL ' : v.has(i.grantId) ? 'named' : '  ?  ',
  i.bdnsRef, (i.detail.tipoConvocatoria || '').replace('Concesión directa - ', '').padEnd(12), (i.detail.descripcion || '').replace(/\s+/g, ' ').slice(0, 100));
process.exit(0);
