// The assistant understands the question before it searches, and checks what it found.
//
//   1. understand: a small, fast model reads the question (and the conversation) and returns
//      the place, the topic as groups of related Spanish words, who is applying, and whether it
//      is about a business. "energía ourense" -> energía/energética/renovable/autoconsumo/solar...
//      in Ourense; "clubes deportivos galicia" -> a sports club applying, in Galicia.
//   2. search: src/chatSearch.js with those word groups, in that territory, closest first.
//   3. check: the same model reads the best candidates and keeps only those that really answer
//      the question - a shellfish-bed grant is not for sports clubs, a training course is not an
//      energy grant - so "he encontrado N" counts only real matches.
// Any AI step that fails falls back to the plain keyword search, so the chat never breaks.
import { anthropic, MODEL } from './llm.js';
import { db } from './db.js';
import { searchGrants, placeFromText, ambiguousPlaceWord } from './chatSearch.js';
import { eligibilityForChat } from './grantSeo.js';

const CHECK_MAX = 40;   // candidates the check reads

const UNDERSTAND_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['municipality', 'province', 'region', 'topic_groups', 'applicant', 'business', 'activity', 'needs_place', 'needs_town'],
  properties: {
    needs_town: { type: 'boolean', description: 'true si lo que hay depende del municipio concreto: algo del ayuntamiento o de sus calles y edificios, una asociación, club, AMPA o peña de un pueblo, montar o ampliar un negocio en un pueblo, vivienda, ayudas a vecinos o familias del municipio. false si es igual en toda la provincia o comunidad: becas, premios y concursos, investigación, ayudas autonómicas o estatales a empresas o personas.' },
    needs_place: { type: 'boolean', description: 'true si la respuesta depende del lugar y en toda la conversación no se ha dicho cuál: habla de "mi pueblo", "nuestro ayuntamiento", "aquí", las calles, el centro cultural o la asociación de su pueblo, una obra municipal... false si nombra el lugar o si la ayuda no depende del sitio (becas de doctorado, ayudas estatales para todos).' },
    activity: { type: 'string', description: 'Qué quiere hacer exactamente quien pregunta, y de qué tipo es: p. ej. "cultivar y vender microgreens: producción agrícola primaria", "abrir un bar: hostelería", "comprar un ordenador para estudiar". Vacío si no se sabe.' },
    municipality: { type: 'string', description: 'Municipio o pueblo que el usuario nombra como su lugar, tal como se escribe en español. Vacío si no nombra ninguno: "mi pueblo", "las calles", "el campo", "la plaza" o "el tejado" NO son lugares aunque exista un municipio con ese nombre.' },
    province: { type: 'string', description: 'Provincia, si la nombra o se deduce sin duda del municipio. Vacío si no hay.' },
    region: { type: 'string', description: 'Comunidad autónoma, si la nombra o se deduce sin duda. Vacío si no hay.' },
    topic_groups: {
      type: 'array',
      description: 'El tema de la pregunta: un grupo por cada concepto distinto que debe cumplir la convocatoria (una convocatoria que encaje cumple TODOS los grupos). Cada grupo: 3-10 palabras o raíces en español que aparecerían en su título o resumen: el concepto y sus sinónimos concretos. Vacío si solo pregunta por "subvenciones" en un sitio, sin tema.',
      items: { type: 'array', items: { type: 'string' } },
    },
    applicant: { type: 'string', description: 'Quién pide la ayuda si se sabe: persona, familia, estudiante, autonomo, empresa, asociacion, club deportivo, ampa, ayuntamiento, entidad sin animo de lucro... Vacío si no se sabe.' },
    business: { type: 'boolean', description: 'true si quien pregunta es o quiere montar una empresa, autónomo, comercio, bar, alojamiento, explotación...' },
  },
};

const UNDERSTAND_SYSTEM = `Lees la pregunta de alguien que busca subvenciones o ayudas públicas en España y la conviertes en una búsqueda.
Si la pregunta continúa la conversación ("¿y en Soria?", "¿y para empresas?"), usa la conversación previa para completar lo que falte.
Para el tema, piensa en cómo se titulan de verdad las convocatorias: "energía" -> energía, energética, eficiencia energética, renovable, autoconsumo, fotovoltaica, solar, placas, aislamiento, climatización; "clubes deportivos" -> deporte, deportivo, deportiva, club, federado, competición, equipaciones, instalaciones deportivas.
Un grupo por concepto, y cada grupo concreto: "ordenador para estudiantes" son DOS grupos, [ordenador, portatil, informatico, tablet, dispositivo, equipo informatico] y [estudiante, alumno, escolar, universitario]. Nunca metas palabras demasiado generales (educacion, formacion, social, cultura, ayuda, apoyo, programa) en el grupo de un concepto más concreto: harían que encaje cualquier cosa.
Los nombres propios de programas, entidades o patrocinadores son un grupo propio y se conservan siempre: "becas santander doctorado" -> [santander] y [doctorado, doctorando, predoctoral, tesis doctoral]; también Erasmus, LEADER, Next Generation, etc.
No pongas en el tema palabras del lugar ni palabras genéricas como ayuda, subvención, convocatoria, beca (salvo que sea lo que distingue), gobierno, junta o ayuntamiento.`;

const CHECK_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['relevant'],
  properties: { relevant: { type: 'array', items: { type: 'integer' }, description: 'Números [n] de las convocatorias que responden de verdad a la pregunta.' } },
};
const CHECK_SYSTEM = `Recibes una pregunta y una lista numerada de convocatorias abiertas. Devuelve SOLO los números de las que tratan de verdad de lo que se pregunta.
REGLA PRIORITARIA, por encima de todas las demás: si "No cubre" o "No cubre (texto literal de las bases)" de una convocatoria excluye la actividad de quien pregunta, descártala SIEMPRE, aunque todo lo demás encaje. Ejemplo: "no se subvencionan proyectos de producción agrícola primaria" excluye a quien quiere cultivar microgreens, hortalizas, frutas o setas (eso es producción agrícola primaria); no excluiría a quien solo los transforma o los vende.
- Juzga por el TEMA de la convocatoria (su título y resumen): tiene que ser aquello que se busca. Una convocatoria que solo menciona de pasada una palabra de la pregunta no cuenta.
- El territorio ya está filtrado: no descartes ninguna por el lugar.
- El campo "Quién puede pedirla" sale de una extracción automática y puede estar mal: si el tema no encaja, descártala aunque ese campo incluya a quien pregunta; si el tema encaja, inclúyela aunque no sepas si quien pregunta cumple todos los requisitos.
- Si la pregunta es de alguien con un negocio o que quiere montarlo, cuenta también toda convocatoria que le ayudaría a montarlo, ampliarlo o mantenerlo en ese territorio (locales, creación de empresas, LEADER, contratación, digitalización...), aunque no nombre su tipo de negocio.
- Si el campo "No cubre" excluye la actividad de quien pregunta, descártala aunque el tema encaje (p. ej. "no se subvenciona la producción agrícola primaria" excluye a quien quiere cultivar microgreens, hortalizas o frutas; sí podría servirle si quiere transformarlos o venderlos).
- En caso de duda razonable sobre el tema, inclúyela; descarta solo lo que claramente trata de otra cosa.
- Si ninguna encaja, devuelve una lista vacía.`;

async function askJson(system, content, schema, maxTokens = 800) {
  const r = await anthropic.messages.create({
    // temperature 0: the same question must get the same reading and the same answer.
    model: MODEL, max_tokens: maxTokens, system, temperature: 0,
    output_config: { format: { type: 'json_schema', schema } },
    messages: [{ role: 'user', content }],
  });
  return JSON.parse(r.content.find(b => b.type === 'text')?.text || '{}');
}

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const CITY_MEANT = /\b(capital|ciudad|la urbe)\b/;
// Starts every "where are you from?" reply; understandAndSearch reads the next message as its answer.
export const ASK_PLACE_PREFIX = '¿De qué pueblo eres?';

// The understood place, resolved against our own dictionaries (never trusted as free text).
function placeFromUnderstanding(u, message) {
  if (u.municipality && ambiguousPlaceWord(u.municipality, message)) return null;   // "luz en calles"
  if (u.municipality) {
    // "Soy de Palencia", "en Teruel": a capital that shares its province's name is read as the
    // province unless the city is meant ("Palencia capital", "la ciudad de Teruel"); otherwise a
    // village of the province was told about the capital's council and the capital's LEADER group.
    const asProvince = placeFromText(u.municipality);
    if (asProvince?.fromProvince && !CITY_MEANT.test(fold(message))) return asProvince;
    const p = placeFromText(`en ${u.municipality}${u.province ? ` ${u.province}` : ''}`);
    if (p?.name) return p;
  }
  if (u.province) { const p = placeFromText(u.province); if (p) return p; }
  if (u.region) { const p = placeFromText(u.region); if (p) return p; }
  return null;
}

// The exclusion clauses straight from the bases. The AI summary's "no cubre" can miss them: ADRI
// Páramos y Valles' bases exclude "las operaciones ... dentro del sector de la producción agrícola
// primaria" while its summary listed only tourist flats and services to third parties.
const EXCLUSION_RE = /(se excluye[n]?|quedan? excluid[oa]s?|exclu[ií]d[oa]s? de (la|estas) ayudas?|no ser[aá]n? subvencionables?|no se subvencionar[aá]n?|no podr[aá]n? (ser beneficiari|acoger)|no son subvencionables)/gi;
export function exclusionExcerpt(rawText, max = 700) {
  const t = String(rawText || '').replace(/\s+/g, ' ');
  const parts = [];
  for (const m of t.matchAll(EXCLUSION_RE)) {
    parts.push(t.slice(Math.max(0, m.index - 60), m.index + 260).trim());
    if (parts.join(' … ').length > max) break;
  }
  return parts.join(' … ').slice(0, max);
}
const rawTextOf = (ids) => ids.length ? new Map(db.prepare(
  `SELECT id, raw_text FROM grant_row WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map(r => [r.id, r.raw_text])) : new Map();

const summaryLine = (g, raw) => {
  const { who, notCovered } = eligibilityForChat(g);
  const fromBases = exclusionExcerpt(raw);
  return [
    `${g.plain_title || g.title}`,
    `   Resumen: ${(g.ai_summary || '').slice(0, 260)}`,
    `   Quién puede pedirla: ${who.slice(0, 300)} | Ámbito: ${[g.region, g.province, g.municipality].filter(Boolean).join(' / ') || 'n/d'}`,
    notCovered ? `   No cubre: ${notCovered.slice(0, 300)}` : '',
    fromBases ? `   No cubre (texto literal de las bases): ${fromBases}` : '',
  ].filter(Boolean).join('\n');
};

// -> same shape as searchGrants(): { place, business, fallback, terms, total, grants, ai }
export async function understandAndSearch(message, past = [], { place: pickedPlace = null, section = null } = {}) {
  // The reply to "¿De qué pueblo eres?" is just a place ("Villotilla"): search the question it answers.
  const lastBot = [...past].reverse().find(m => m.role === 'assistant');
  const lastUser = [...past].reverse().find(m => m.role === 'user');
  const answeringPlace = !!(lastBot?.content.startsWith(ASK_PLACE_PREFIX) && lastUser);
  if (answeringPlace) message = `${lastUser.content} (en ${message})`;
  let u = null;
  try {
    const convo = past.slice(-6).map(m => `${m.role === 'user' ? 'Usuario' : 'Asistente'}: ${m.content.slice(0, 400)}`).join('\n');
    u = await askJson(UNDERSTAND_SYSTEM, `${convo ? `Conversación previa:\n${convo}\n\n` : ''}Pregunta: ${message}`, UNDERSTAND_SCHEMA);
  } catch (e) {
    console.warn('chatAI: understand failed:', e.message);
  }
  // A place named in the question ("¿y en Soria?") beats the one saved in the picker; the
  // model's reading of the question is trusted before the plain-text scan, which can mistake
  // a word for a town ("el campo").
  let place = (u && placeFromUnderstanding(u, message)) || pickedPlace || placeFromText(message)
    || [...past].reverse().filter(m => m.role === 'user').map(m => placeFromText(m.content)).find(Boolean) || null;
  // Only a province, and the answer depends on the town (a council, a village association, a
  // business in a village...): ask which town instead of answering for the capital. Asked once:
  // if the answer to "¿de qué pueblo?" is the province's name again, it is the capital city -
  // as it is when the question says so ("Palencia capital", "la ciudad de Teruel").
  if (place?.fromProvince && (answeringPlace || CITY_MEANT.test(fold(message)))) {
    if (place.name) place = { ...place, fromProvince: false, label: place.name };
  } else if (place?.fromProvince && u?.needs_town) {
    return { place: null, askPlace: true, askProvince: place.label, total: 0, grants: [], terms: [], ai: true };
  }
  // "ayudas para cambiar la luz de las calles de mi pueblo" with no place anywhere: ask where
  // first instead of answering for all of Spain (which listed Bilbao, Getafe...).
  const local = /\bmi (pueblo|municipio|ayuntamiento|localidad|barrio|aldea|pedan[ií]a|concello)\b|\bnuestro (pueblo|ayuntamiento|municipio)\b|\baqu[ií]\b/i.test(message);
  if (!place && ((u && u.needs_place) || (!u && local))) {
    return { place: null, askPlace: true, total: 0, grants: [], terms: [], ai: !!u };
  }
  if (!u) return { ...searchGrants(message, { place, section }), ai: false };

  const groups = (u.topic_groups || []).filter(g => Array.isArray(g) && g.length);
  const business = !!u.business || section === 'negocios';
  const found = searchGrants(message, { place, section, groups, business });
  // No topic and not a business question ("subvenciones en Granada"): everything in the area is
  // the answer, closest first. A business question with no topic is still checked below.
  if (!groups.length && !business) return { ...found, applicant: u.applicant || null, ai: true };

  // Candidates: the topic matches, best first; for a business question also the area's other
  // business grants (a local-premises or rural-business grant helps a new bar without naming bars).
  let candidates = found.fallback ? [] : found.grants.slice(0, CHECK_MAX);
  if (business && candidates.length < CHECK_MAX) {
    const seen = new Set(candidates.map(g => g.id));
    const area = searchGrants(message, { place, section, groups: [], business: true }).grants.filter(g => !seen.has(g.id));
    candidates = [...candidates, ...area].slice(0, CHECK_MAX);
  }
  // Nothing open: what was paid for this here recently (same topic, same area), as history.
  const history = () => {
    if (!groups.length) return [];
    const p = searchGrants(message, { place, section, groups, business, past: true });
    return p.fallback ? [] : p.grants.slice(0, 6);
  };
  if (!candidates.length) return { ...found, total: 0, grants: [], past: history(), applicant: u.applicant || null, ai: true };

  // Check the candidates; keep only the real matches.
  try {
    const raws = rawTextOf(candidates.map(g => g.id));
    const list = candidates.map((g, i) => `[${i + 1}] ${summaryLine(g, raws.get(g.id))}`).join('\n\n');
    const who = u.applicant ? ` (quien pregunta: ${u.applicant})` : '';
    const concepts = groups.map(g => g.slice(0, 4).join('/')).join(' + ') || 'cualquier ayuda útil para su negocio';
    const { relevant = [] } = await askJson(CHECK_SYSTEM,
      `Pregunta: ${message}${who}${u.activity ? `\nActividad de quien pregunta: ${u.activity}` : ''}\nConceptos buscados: ${concepts}${business ? '\nQuien pregunta tiene o quiere montar un negocio.' : ''}\n\nConvocatorias:\n${list}`, CHECK_SCHEMA, 400);
    const keep = [...new Set(relevant)].filter(n => n >= 1 && n <= candidates.length).sort((a, b) => a - b);
    const grants = keep.map(n => candidates[n - 1]);
    return { ...found, grants, total: grants.length, past: grants.length ? [] : history(), fallback: null, checked: candidates.length, applicant: u.applicant || null, activity: u.activity || null, ai: true };
  } catch (e) {
    console.warn('chatAI: check failed:', e.message);
    return { ...found, applicant: u.applicant || null, ai: true };
  }
}
