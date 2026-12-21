import test from 'node:test';
import assert from 'node:assert/strict';
import { deadlineFor, isDirectAward } from '../src/ingest/enrich.js';

// Diputación de Palencia registers its convenios with one named partner as "Concesión directa -
// instrumental", with the agreement's end date in textFin. Nobody can apply: never OPEN.
const convenio = {
  tipoConvocatoria: 'Concesión directa - instrumental', abierto: false, fechaFinSolicitud: null,
  textFin: '31/12/2026', fechaRecepcion: '2026-07-16',
  descripcion: 'CONVENIO DE COLABORACIÓN ENTRE LA DIPUTACIÓN DE PALENCIA Y LA UNIVERSIDAD DE VALLADOLID',
};

test('a convenio with a future end date is a direct award and stays CLOSED', () => {
  assert.equal(isDirectAward(convenio), true);
  assert.equal(deadlineFor(convenio, { today: '2026-12-21' }).status, 'CLOSED');
});

test('a LEADER group\'s call mislabelled as direct is still OPEN', () => {
  const leader = { ...convenio, descripcion: 'CONVOCATORIA DE AYUDAS LEADER 2026', organo: { nivel3: 'GRUPO DE ACCIÓN LOCAL' } };
  assert.equal(isDirectAward(leader), false);
  assert.equal(deadlineFor(leader, { today: '2026-12-21' }).status, 'OPEN');
});
