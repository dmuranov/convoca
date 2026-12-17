# Convoca — plazoabierto.es

Rural municipal funding take-up. Watches BDNS daily, translates convocatorias into
plain Spanish, matches them to villages and their entities, and records take-up +
demand signals. Spec: `../Convoca_V5_Spec.md`.

## Layout

- `server.js` — Express app: public landing + chat, invite-only auth, alcalde panel, operator console. Port 3003.
- `src/ingest/` — daily BDNS poll (07:00 Madrid, prod only) → screen → detail → bases PDF → LLM extract → deterministic date engine (`dates.js`, Ley 39/2015) → match suggestions.
- `db/schema.sql` — SQLite. `request.received_at`/`raw_text` immutable by trigger. Computed deadlines quarantined until operator confirmation (`deadline_confirmed`).
- `web/` — static frontends (landing `index.html`, `login.html`, `registro.html`, `panel/`, `operator/`).
- `scripts/seed.js` — pilot municipalities/entities + Phase 0 baseline archive import.
- `scripts/reenrich.js` — re-runs enrichment over rows already stored; use after changing the
  extraction schema. Default: only rows missing the plain-language fields. `--all` for every row.
- `scripts/backfill-regions.js` — re-derives `region`/`province`/`municipality`. Detail calls
  only, no LLM, safe to re-run. Also canonicalises province names and clears leftovers.
- `scripts/build-municipios.js` / `scripts/build-pedanias.js` — rebuild the place dictionaries
  from INE and the Registro de Entidades Locales. Re-run yearly; both write into `data/`.
- `scripts/build-gal.js` — rebuilds `data/gal.json` (LEADER GAL per municipality, Castilla
  y León). About 2,200 throttled lookups, roughly 15 minutes. Re-run per programme period.

## Scope — two audiences

The poll sweeps **all of Spain**, then splits by audience:

- **Grassroots directory (national).** Only what someone in a village can actually apply
  to. `screen()` in `poll.js` drops anything that is not *Concurrencia competitiva*, and
  nothing else — beneficiary type is not screened. Rural micro-enterprise aid counts:
  the GALs publish their LEADER calls through BDNS (see below) and those are aimed at
  autónomos and small firms, so a beneficiary-type filter silently removed the single
  most relevant source of rural funding there is. Territory, not beneficiary type, is
  what keeps the directory rural.
- **Palencia / Castilla y León (pilot).** Bypasses the screen entirely — direct awards
  and convenios included, because "who already got what" is the intelligence the
  Diputación is buying.

Screening runs on the BDNS **detail** record (plain HTTP) *before* any LLM call, and the
detail is then handed to `enrichGrant` so it is fetched once. This matters: ~66% of BDNS
is *Concesión directa* — money already assigned to a named beneficiary, with nothing to
apply for. Measured on a live 50-row sample: **808/week in the window → ~210/week
enriched**, i.e. ~910/month rather than ~3,400.

Skipped rows are stored with a `skip_reason` and never reconsidered — dedupe on
`bdns_ref` means each reference costs at most one detail call, ever.

### LEADER / Grupos de Acción Local

No separate scraper is needed for LEADER: the GALs publish their own convocatorias into
BDNS, filed under `nivel1 = 'OTROS'` with the GAL itself as `nivel2` (`ARADUEY-CAMPOS —
ASOCIACIÓN INTERMUNICIPAL ... TIERRA DE CAMPOS PALENTINA`). The daily nationwide sweep
already picks them up and `regiones` carries proper NUTS codes, so territory resolves
normally. `OTROS` is a mixed bag — universities and foundations file there too — so these
rows are not specially cased anywhere; they flow through as ordinary convocatorias.

**Which GAL is mine?** BDNS cannot answer that: it names the GAL and its province, never
its villages, and comarcas do not follow provinces (Villotilla, in Palencia, belongs to
Páramos y Valles, not to Araduey-Campos, which is also in Palencia and also publishes in
BDNS). `scripts/build-gal.js` therefore walks the Junta de Castilla y León's official
municipality→GAL lookup once per municipality and writes `data/gal.json`, keyed by INE
code, with each GAL's phone, email, web and address. The chat reads it through
`src/gal.js` and names the GAL for the visitor's municipality (a pedanía resolves through
its parent). Re-run the script when the programme period changes.

Coverage is **Castilla y León only**. For any other comunidad the chat is told it has no
GAL data and must not guess, because the model will confidently name a plausible but wrong
one. Adding a region means adding a fetcher to `build-gal.js` that fills the same
`municipios` map and listing the comunidad in `ccaa`. Municipalities inside no GAL (e.g.
Palencia capital) are recorded as empty, and the chat tells those visitors LEADER does not
apply to them.

Two caveats worth knowing. The rows typed *Concesión directa - instrumental* are the
regional government handing a GAL its LEADER budget, not something anyone applies to;
they are skipped like any other direct award, but they do name which GAL runs which
comarca. And `levelFromNivel1` files `OTROS` as `autonomico`, which is wrong for a GAL
(it runs one comarca) — harmless today, because territory comes from the NUTS codes and
nothing displays `granting_level`, and not worth a fragile name-matching fix: several
real GALs (`PROYNERSO`, `ADISAC LA VOZ`, `DUERO ESGUEVA`) have no identifying word in
their name at all.

Extraction model is `CONVOCA_MODEL` (default `claude-opus-5`). At ~910/month that is
roughly $110/month; `claude-haiku-4-5` is about a fifth of that.

## Plain-language layer

BDNS titles are legal boilerplate ("Orden de 14 de agosto de 2026, de la Consejería de…"), so the
LLM extract also writes, per convocatoria:

- `plain_title` — a <80-char headline in plain Spanish; the card leads with it and keeps the
  official wording as small print. `title` always retains the untouched BDNS text.
- `plain_explainer` — JSON `{para_que, quien_puede, que_cubre, que_no_cubre, como_se_pide}`,
  rendered behind the card's *"Explícamelo fácil"* toggle.

Both are subject to the deadline rule below: the extraction prompt forbids dates in every field.

## Territory & the "¿de dónde eres?" search

`organo.nivel2` is the granting **body's** name, not a territory — local calls arrive as
"VILLAQUILAMBRE" or "MANCOMUNIDAD DE LA MERINDAD DE DURANGO". The territory comes from the
detail record's `regiones` NUTS codes, mapped in `ingest/regions.js`.

`data/municipios.json` is the INE municipality dictionary (8,132 rows), built by
`scripts/build-municipios.js` straight from INE's published `diccionario<YY>.xlsx`. Rebuild
it when INE publishes a new year — municipalities merge and get renamed. `ingest/regions.js`
owns the province/comunidad vocabulary for both sides, so grants and municipalities cannot
drift apart.

A place resolves to four tiers, and a grant shows only if it matches one:

| tier | source | shown to |
|---|---|---|
| `Toda España` | state-level or multi-region | everyone |
| comunidad | NUTS2 in `regiones` | that comunidad |
| province | NUTS3 in `regiones` | that province |
| municipality | ayuntamiento named in `granting_body` | that town only |

Two traps this exists to avoid. BDNS spells provinces differently from INE — "A Coruña" vs
"Coruña, A", "Valencia / València" vs "Valencia/València" — and names islands at NUTS3
("Menorca") though Spain has no island provinces; `canonicalProvince()` maps all of them.
And ~60% of screened grants come from an ayuntamiento, open to that town alone; without
`municipality` a village in Palencia was offered Medina del Campo's money.

`data/pedanias.json` covers the rest of rural Spain: 3,674 *entidades locales menores* —
the pedanías and juntas vecinales that are **not** municipalities and so are absent from
INE's dictionary (Villotilla is a pedanía of Villaturde). Built by
`scripts/build-pedanias.js` from the Registro de Entidades Locales. A pedanía inherits its
municipality's tiers, including that ayuntamiento's own grants, which its residents can
genuinely apply for.

The REL export is a legacy OLE2/BIFF8 `.xls` — every other format the endpoint accepts
falls back to a 214-page PDF — so the script parses the compound file and BIFF records
itself rather than adding a spreadsheet dependency. The fiddly part, handled and worth not
breaking: a shared string can straddle a `CONTINUE` record boundary, and each continuation
restarts with its own "is this UTF-16" flag byte.

Typeahead matches return `label` (what the villager typed and recognises) and `name` (the
municipality it resolves to, used to match ayuntamiento grants). They differ for pedanías;
for a province `name` is null, so town-only money never leaks to someone who merely named
their province.

## Publishing

Nothing reaches the public directory without an operator. The poller only enriches; rows
land `published = 0`. At Spain-wide volume (~200/week past the screen) reviewing one card
at a time is not realistic, so the operator console has **"publicar todas las listadas"** →
`POST /api/op/grants/publish-batch` (max 500 ids per call, only rows that were actually
extracted and are not CLOSED). Publishing stays reversible per grant.

## Links

BDNS has **no per-convocatoria application URL**. `sedeElectronica` is the organism's generic
portal root and `urlBasesReguladoras` is the framework rules — often years older than the call
(a 2018 BOCYL, a 2014 ordenanza). Neither may be the "ver convocatoria" target. The card's
primary button therefore always points at the BDNS page for that reference (`source_url`), with
those two kept as secondary links labelled for what they actually are.

## Contact form

`POST /api/contact` stores into `contact_message`; the operator console reads it. It is
deliberately not the `request` table — that models a known pilot village (`municipality_id
NOT NULL`, immutable `raw_text`) and an anonymous visitor has no municipality row. The
place the visitor picked in *"¿de dónde eres?"* rides along, so a pedanía like Villotilla
arrives already resolved to Villaturde / Palencia / Castilla y León.

There is **no mail transport in this project and no MX record on the domain** — the
`mailto:` this form replaced went nowhere, and `alert()` only writes to `ingest_alert`.
`src/notify.js` therefore always writes an alert (the console renders unresolved ones at
the top of the page) and additionally POSTs to `NOTIFY_WEBHOOK_URL` when one is set. ntfy
and Telegram both work with no domain, no MX and no fee; see `.env.example`. A failed push
never throws — the message is already stored and the visitor is owed a 200.

Three defences, cheapest first:

- **Honeypot** — `empresa`, positioned off-screen rather than `display:none` (some bots
  skip the latter). Tripping it returns a normal `{ok:true}` and stores nothing;
  telling the bot it failed is how it learns to stop filling the field.
- **Per-IP daily cap** (`CONTACT_DAILY_CAP`, default 3), counted off the stored rows, so
  it survives a restart and needs no new table.
- **Length caps** on every field before anything reaches the DB.

Messages are free text written by anonymous visitors and rendered into `innerHTML` in the
console, so `loadContact()` escapes them — nothing else on that page needs it.

Retention is `CONTACT_RETENTION_DAYS` (default 365), stated under the form and enforced by
the 04:30 prune in `server.js`. Change one and change the other: a retention line nobody
implements is worse than no line.

## Hard rules

- **No LLM ever computes a deadline.** API date, deterministic engine, or manual — nothing else. Engine-computed dates publish immediately but are marked estimated (*) with a disclaimer on every surface until the operator confirms them (then they show as firm).
- Public chat only cites **published OPEN** grants and only repeats stored deadlines verbatim (including the estimated marker + disclaimer when present).
- `data/holidays.json` must be re-verified against the BOE/BOCYL calendars each December.
- Enrichment is re-runnable: it replaces the grant's `grant_eligibility` row rather than inserting,
  otherwise every LEFT JOIN behind the public list duplicates the grant.
- No cookie-based analytics. Microsoft Clarity was removed on 2026-11-27: it set analytics
  cookies and recorded sessions with no consent banner, while /privacidad says the site uses
  no analytics cookies. Visits are counted with Cloudflare Web Analytics (no cookies, no IP).
  Adding any cookie-setting tracker needs a consent banner and a privacy-page update first.

## Dev

```
npm install
npm run seed        # needs ../baseline_out/ (or BASELINE_JSON=...)
npm test            # date engine + plazo parser
OPERATOR_EMAIL=... OPERATOR_PASSWORD=... npm start
```

## Deploy

`./deploy.ps1` → shared Azure VM (testpilot:3001, mocount:3002, convoca:3003), PM2 app
`convoca`, Caddy block in `caddy/Caddyfile.example`. **Never** run box-wide pm2 commands.
`.env` on the VM holds `ANTHROPIC_API_KEY` etc — see `.env.example`.
