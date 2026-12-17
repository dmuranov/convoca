import test from 'node:test';
import assert from 'node:assert/strict';
import { placeFromText, ambiguousPlaceWord } from '../src/chatSearch.js';

const where = (q) => placeFromText(q)?.label ?? null;

test('pedanías are places: Villotilla -> Villaturde (Palencia)', () => {
  const p = placeFromText('acabamos de crear un club de danzas tradicionales en Villotilla');
  assert.equal(p.label, 'Villotilla');
  assert.equal(p.name, 'Villaturde');
  assert.equal(p.province, 'Palencia');
  assert.equal(where('soy agricultor en villotilla'), 'Villotilla');
});

test('everyday words that are also towns are not places unless capitalised', () => {
  assert.equal(where('ayudas para cambiar luz en calles de mi pueblo'), null);   // not Calles (Valencia)
  assert.equal(where('ayudas para el campo'), null);                              // not Campo (Huesca)
  assert.equal(where('arreglar el tejado del centro cultural'), null);            // not El Tejado (Salamanca)
  assert.equal(where('ayudas de vivienda'), null);
  assert.equal(where('vivo en Calles'), 'Calles');
  assert.equal(ambiguousPlaceWord('calles', 'luz en calles'), true);
  assert.equal(ambiguousPlaceWord('Calles', 'vivo en Calles'), false);
  assert.equal(ambiguousPlaceWord('Villotilla', 'en villotilla'), false);
});

test('provinces and regions still work', () => {
  assert.equal(placeFromText('empresas en Huelva').province, 'Huelva');
  assert.equal(placeFromText('energía ourense').province, 'Ourense');
  assert.equal(where('becas santander doctorado'), null);
});
