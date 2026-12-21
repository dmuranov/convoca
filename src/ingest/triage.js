// Which "Concesión directa" records are really public calls?
//
// BDNS files two very different things as "Concesión directa": money for one named recipient
// ("Subvención Asociación Gats de Collbató 2026", a convenio with a university) and calls that
// anyone who qualifies applies to - birth grants, school-book help, emergency aid, consumer
// vouchers, self-employment aid by order of arrival. The ingest used to skip them all, ~270 real
// calls a month (2026-12-21). A title rule can't tell them apart (most "instrumental" titles that
// look like calls still name one beneficiary), so a small model reads the BDNS record - title,
// purpose, beneficiary types, organ, document names - and answers one question. ~400 tokens in,
// a few out: about $0.0002 a record on the Batch API, versus $0.009 to summarise a grant.
//
// The verdict is stored in grant_row.direct_call (1 call / 0 named recipient); 1 lets the
// deadline rule treat the row as a normal call (deadlineFor's openCall).
import { db } from '../db.js';
import { anthropic, MODEL, usageMeter } from '../llm.js';
import { alert } from './bdns.js';
import { BATCH_POLL_MS, BATCH_TIMEOUT_MS } from './enrich.js';

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['convocatoria_publica'],
  properties: {
    convocatoria_publica: {
      type: 'boolean',
      description: 'true si cualquiera que cumpla los requisitos puede pedirla (vecinos, familias, estudiantes, autónomos, empresas, asociaciones, ayuntamientos de una provincia...). false si el dinero ya va a un beneficiario concreto con nombre (una asociación, club, persona, universidad, fundación, ayuntamiento, empresa), es un convenio, una subvención nominativa o un acuerdo con entidades ya elegidas.',
    },
  },
};

const SYSTEM = `Lees el registro de una subvención de la Base de Datos Nacional de Subvenciones (BDNS) que figura como "Concesión directa" y decides una sola cosa: ¿es una convocatoria a la que puede presentarse cualquiera que cumpla los requisitos, o es dinero para un beneficiario concreto ya decidido?
Es convocatoria pública: "Ayudas por nacimiento o adopción en el municipio de X", "Ayudas para la compra de libros de texto", "Bonos consumo 2026", "Ayudas de emergencia social", "Subvenciones para el autoempleo en Tierra de Campos", "Plan provincial de obras y servicios" (para los ayuntamientos de la provincia), premios y concursos abiertos. Un documento de solicitud ("Anexo I. Solicitud") es un indicio fuerte.
No lo es: "Subvención a la Asociación X", "Convenio con la Universidad de Y", "Subvención nominativa a la entidad Z", "Aportación al Ayuntamiento de W", "Subvención a Josep N. para el campeonato...", acuerdos marco con entidades ya elegidas, ayudas a una sola persona o entidad con nombre.
Solo es convocatoria pública si el título o las bases dicen para quién es y que pueden pedirla todos los que cumplan los requisitos (vecinos, familias, deportistas del municipio, agricultores, ayuntamientos de la provincia...). Si el título es un código o un número de expediente ("ASI AP DIN LA GOMERA 20/2026"), una frase genérica ("Subvención de interés público, social y humanitario") o no deja ver a quién va, false: un documento llamado "Texto de la convocatoria" no basta.
También false: resoluciones que conceden o reparten ayudas ya decididas ("Orden ... por la que se conceden ...", "Resolución de concesión a ...", "se otorga"), y títulos que nombran un centro, colegio, proyecto, obra o persona concretos ("Subvenció reutilització llibres NS Montserrat", "Cuartos de bombeo del sistema geotermia en Zorrotzaurre", "Ayuda emigrante Copeten", "Convocatoria instrumental Perú 2026 Género" a una ONG concreta).
En caso de duda, false.`;

// Titles that already say it: no AI needed (about 40% of direct awards, 2026-12-21 sample).
export const NAMED_TITLE = /NOMINATIV|\bCONVENIS?\b|\bCONVENIOS?\b|\bCONVENI\b|ADDENDA|ADENDA|\bSUBV\.? NOM\b/i;
export const isNamedByTitle = (detail) => NAMED_TITLE.test(detail?.descripcion || '');

const fieldList = (xs) => (xs || []).map(x => x?.descripcion).filter(Boolean).join('; ');
export function triageContent(detail) {
  return [
    `Título: ${detail.descripcion || ''}`,
    detail.descripcionBasesReguladoras && detail.descripcionBasesReguladoras !== detail.descripcion
      ? `Bases reguladoras: ${detail.descripcionBasesReguladoras.slice(0, 300)}` : '',
    `Tipo: ${detail.tipoConvocatoria || ''}`,
    `Órgano: ${[detail.organo?.nivel1, detail.organo?.nivel2, detail.organo?.nivel3].filter(Boolean).join(' / ')}`,
    `Finalidad: ${detail.descripcionFinalidad || ''}`,
    `Beneficiarios: ${fieldList(detail.tiposBeneficiarios)}`,
    `Presupuesto: ${detail.presupuestoTotal ?? 'n/d'}`,
    `Plazo: ${[detail.fechaInicioSolicitud, detail.fechaFinSolicitud, detail.textInicio, detail.textFin].filter(Boolean).join(' / ') || 'n/d'}`,
    `Documentos: ${(detail.documentos || []).map(d => d.descripcion || d.nombreFic).filter(Boolean).slice(0, 6).join('; ') || 'ninguno'}`,
  ].filter(Boolean).join('\n').slice(0, 2500);
}

// items: [{ grantId, bdnsRef, detail }] -> Map grantId -> true (public call) | false.
// Rows whose request fails are left out of the map and keep direct_call NULL (retried later).
export async function triageDirectAwards(items, { save: persist = true } = {}) {
  const verdicts = new Map();
  if (!items.length) return verdicts;
  const batch = await anthropic.messages.batches.create({
    requests: items.map(i => ({
      custom_id: i.grantId,
      params: {
        model: MODEL, max_tokens: 50, system: SYSTEM, temperature: 0,
        output_config: { format: { type: 'json_schema', schema: SCHEMA } },
        messages: [{ role: 'user', content: triageContent(i.detail) }],
      },
    })),
  });
  console.log(`triage batch ${batch.id}: ${items.length} direct award(s) submitted`);
  const giveUpAt = Date.now() + BATCH_TIMEOUT_MS;
  for (;;) {
    const b = await anthropic.messages.batches.retrieve(batch.id);
    if (b.processing_status === 'ended') break;
    if (Date.now() > giveUpAt) {
      alert('triage', `batch ${batch.id} still ${b.processing_status} after ${Math.round(BATCH_TIMEOUT_MS / 60_000)}min - ${items.length} left unchecked`);
      return verdicts;
    }
    await new Promise(r => setTimeout(r, BATCH_POLL_MS));
  }
  const meter = usageMeter();
  const save = db.prepare('UPDATE grant_row SET direct_call = ? WHERE id = ?');
  for await (const r of await anthropic.messages.batches.results(batch.id)) {
    meter.add(r.result.message?.usage);
    if (r.result.type !== 'succeeded') continue;
    try {
      const open = JSON.parse(r.result.message.content.find(c => c.type === 'text')?.text || '{}').convocatoria_publica === true;
      verdicts.set(r.custom_id, open);
      if (persist) save.run(open ? 1 : 0, r.custom_id);
    } catch { /* unparseable: stays unchecked */ }
  }
  const calls = [...verdicts.values()].filter(Boolean).length;
  console.log(meter.line(`[cost] triage batch ${batch.id}`) + `; ${calls} public call(s), ${verdicts.size - calls} named recipient(s)`);
  return verdicts;
}
