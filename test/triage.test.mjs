import test from 'node:test';
import assert from 'node:assert/strict';
import { triageContent } from '../src/ingest/triage.js';

test('triage sees title, type, beneficiaries and document names, and stays short', () => {
  const c = triageContent({
    descripcion: 'CONVOCATORIA ABIERTA DE AYUDAS POR NACIMIENTO', tipoConvocatoria: 'Concesión directa - canónica',
    organo: { nivel1: 'LOCAL', nivel2: 'DUEÑAS', nivel3: 'AYUNTAMIENTO DE DUEÑAS' },
    tiposBeneficiarios: [{ descripcion: 'PERSONAS FÍSICAS QUE NO DESARROLLAN ACTIVIDAD ECONÓMICA' }],
    documentos: [{ descripcion: 'ANEXO I. SOLICITUD' }], descripcionBasesReguladoras: 'x'.repeat(5000),
  });
  assert.match(c, /NACIMIENTO/);
  assert.match(c, /canónica/);
  assert.match(c, /PERSONAS FÍSICAS/);
  assert.match(c, /ANEXO I\. SOLICITUD/);
  assert.ok(c.length <= 2500);
});
