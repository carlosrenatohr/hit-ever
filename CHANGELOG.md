# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- **Fecha de emisión en la zona horaria de la agencia**: el `issueDate` por defecto
  se derivaba con `new Date().toISOString()`, que en el Worker (UTC) devuelve el día
  siguiente después de las 18:00 en Nicaragua (UTC−6). Las facturas creadas de noche
  quedaban fechadas al día siguiente y caían en el cierre del mes equivocado (caso
  real: las de la tarde del 30-nov aparecían como 1-dec). Ahora el día se resuelve en
  la zona IANA de la agencia (`agencies.timezone`, por defecto `America/Managua`); una
  fecha explícita del panel sigue ganando y el endpoint valida `YYYY-MM-DD`.
- **Reparación de fechas históricas**: la migración de reparación devuelve al día local
  las facturas de panel creadas después de las 18:00 (misma firma verificada en prod);
  no toca número ni año fiscal. Suite #1 queda excluida hasta confirmar si su fecha fue
  elegida a mano.
- **Editar o cerrar facturas con «otros cargos» (500)**: PostgREST rechaza un POST
  masivo cuyos objetos no tienen exactamente las mismas columnas
  (`400 PGRST102 "All object keys must match"`). Las líneas de flete y las de «otro
  cargo» no compartían forma, así que toda factura mixta explotaba — y al editar lo
  hacía *después* de borrar las líneas existentes. Ahora todas las filas se construyen
  con `lineRow()` (mismo set de claves) y `insertLineItems` valida la forma antes de
  enviar. La inserción de líneas entró al guard de rollback de la creación (individual,
  guiada y bulk): si falla, la factura se revierte en vez de quedar como borrador sin
  líneas (caso de las facturas 6029, 6030 y 6032).
- **La vista de factura expone la tarifa que fijó el precio** (`rateCardId`,
  `pricingSource` por línea): el panel conserva la tarjeta original al editar un
  borrador en vez de recalcular con la tarifa por defecto actual del cliente.
- **Facturación bloqueada (400 de InsForge)**: las lecturas de paquetes usaban
  `effective_weight_lb as weight_lb`, sintaxis SQL que PostgREST rechaza. Ahora usan
  el alias correcto `weight_lb:effective_weight_lb`; afectaba la creación de facturas
  (individual, guiada y bulk) y la lista de guías de un cliente.
- **Tarifa del cliente en facturas individuales**: el POST acepta `clientId` y lo
  resuelve dentro de la organización. Sin id, el nombre libre se compara con
  `clientMatchKey` antes de crear un cliente, así una referencia
  «HAZMAT MARIA JOSE» no abre un cliente duplicado sin tarifa por defecto (que caía
  al catálogo general). El bulk reutiliza el cliente que ya resolvió el preview.
- **Facturas parciales (incidente 2026-10-24)**: el bulk de facturación dejaba facturas
  vivas a medias al explotar el límite de 50 subrequests (POSTs por paquete, `8+5N`).
  Reparación idempotente de vínculos (`20261026214605`), presupuesto de subrequests
  constante (≈14, lote por tabla), guard `links == packages`, `rollbackPartialInvoice`
  con código de soporte `F-XXXXXXXX` (422 `INVOICE_CREATION_REVERTED`) y flag
  `integrityWarning` + banner ámbar en el panel. Mensajes de validación del staff en
  español. Ver `docs/billing-invoice-integrity.md`.

### Changed
- **Peso efectivo** (`20261026230000`): `packages.weight_override_lb` + GENERATED
  `effective_weight_lb`; el peso editado a mano ya no lo pisa el scrape. Billing, track
  público y stats de peso consumen el efectivo.
- **Match de clientes**: referencias↔clientes comparadas insensibles a mayúsculas,
  acentos y tags HAZMAT (`clientMatchKey`); la clave de dedupe
  `billing_clients.name_normalized` no cambia.

## [1.71.0] — 2026-09-29

### Added
- `docs/scaling-and-hosting.md` §**Cloudflare Queues**: recomendación escrita de trabajo diferido (diferida, no implementada — decisión 2026-09-29): señales para activarla, diseño (un proveedor por mensaje, productores = ticks de cron, retries + DLQ, verdad en InsForge), límites de Free y por qué no sustituye a Upstash ni a la escalera de hosting.

### Added
- `set_package_weight(p_guia, p_weight_lb)` y `delete_package_tag(p_guia, p_label, p_value)` — migración `20260929105752_package-weight-and-tag-delete.sql`. Dos RPC guía-keyed con el molde vigente (`is_writer()` + org-scope por ADR-013 + mensajes en español + `audit_logs`) para editar el peso de un paquete y borrar etiquetas desde el panel, donde `packages`/`package_tags` solo tienen política de SELECT.
- El peso se escribe directo en `weight_lb`, **sin** columna override: el valor manual vive hasta que el próximo ingest/refresh del proveedor lo reescriba (decisión de diseño del módulo de paquetería — evita 2 columnas nuevas en todas las filas). El cambio queda como nota legible en `package_notes` ("Peso actualizado: X → Y lb") y en `audit_logs`.
- El borrado de etiquetas es idempotente (dos clics o una etiqueta ya borrada no fallan) y audita solo cuando borró filas; `package_tags` no tiene unicidad por `(package_id, label)`, así que borra todas las coincidencias y devuelve el total.

## [1.70.13] — 2026-09-29

### Changed
- Package identity is now per tenant: `unique (organization_id, almacen_id)` replaces `unique (provider_id, almacen_id)` (migration `20260929051106_package-unique-per-tenant.sql`, ADR-013). The same guía in two tenants is allowed and never surfaced to users; within a tenant a manual create merges idempotently (and restores a soft-deleted row), while ingestion never merges a guía owned by a *different* provider — it skips it and audits `package.ingest_skipped` (+1 read per upsert batch).
- `create_package` no longer blocks cross-tenant guías (`cross_org_conflict`) nor warns about cross-tenant tracking duplicates (removed with step 5, including `package.create.tracking_duplicate`); its validation errors are now user-facing Spanish copy.
- Guía-keyed write RPCs (`set_manual_status`, `add_package_tag`, `add_package_note`, `set_package_client`, `set_package_service`, `delete_package`) resolve the guía **within the session tenant** (SECURITY DEFINER without an org filter would allow cross-tenant writes once guías repeat) and return Spanish messages.

### Security
- `set_package_client` / `set_package_service` re-guarded with `is_writer()` — the `viewer` role could call them directly (same class as the `20260711130000` fix for the original three RPCs).

### Added
- `GET /track/:id` accepts `?org=<slug>` (fallback: Worker var `PUBLIC_TRACK_ORG`, then `hit`) so the public track reads exactly one tenant; malformed org → `422 INVALID_ORG`.

## [1.70.12] — 2026-09-26

### Fixed
- Customer autocomplete restored (global Clientes search + create-package picker): the accent-insensitive search shipped in 1.70.11 used LIKE bracket classes (`[aá]`), which do not match in this cluster (verified: `'a' ilike '[a]'` = f on PG 15.18/en_US.utf8), silently returning zero rows. Now the search filters a generated `name_unaccent` column (`unaccent(name)`) with an accent-folded plain query — accent-insensitive and functional. Migration `20260926104843_customer-search-unaccent.sql`.

## [1.70.11] — 2026-09-26

### Added
- Invoice archiving as a soft delete (`POST /invoices/:id/archive`): stamps `deleted_at`/`deleted_by`/`delete_reason` and hides the invoice from every operational read (list, detail, mutations, reports, public receipt); releases its active package links so the packages become re-invoiceable again; logs the invoice + per-package audit events. Migration `20260926090950_invoice-soft-delete.sql` (additive, partial index) — archived invoices 404 on every other mutation; restore is future work.

### Fixed
- Customer name search and label filters now match ignoring accents (worker-side normalization).

## [1.70.10] — 2026-09-24

### Changed
- Row separators in the receipt PDF are better balanced: 9pt under the last text of a row (less dead white at the end of each guia) and 17pt before the next row's title (more air — the divider no longer crowds the following guia).

## [1.70.9] — 2026-09-24

### Fixed
- Row separators in the receipt PDF sit in guaranteed air: 12pt below the last text baseline of each row and 10pt before the next row — no more overlap from the 2nd row on, even with wrapped cells.
- The tracking number renders without the redundant \`Tracking \` prefix (PDF and HTML receipt).

## [1.70.8] — 2026-09-24

### Fixed
- The invoice number no longer touches the \`Factura No.\` label (label-to-number gap widened from 13pt to 26pt; date pushed down accordingly).

## [1.70.7] — 2026-09-23

### Changed
- **Receipt PDF layout now mirrors the panel print template (InvoicePrint)**: Poppins embedded (latin subset) for 400/500/600/700/800, logo vertically centered against the brand block, generous spacing under the "Factura No." label, bordered header, a bottom border per line row, and lines around the Subtotal/Total block. WhatsApp and print views are now visually identical.
- **HTML receipt view loads Poppins** (Google Fonts) and shares the same short es-NI date as the print — matching the PDF.
- **Common characters only** across PDF/HTML/filenames: `≈`, `—`, `·`, `N.º` replaced by `C$…`, `-`, ``, `Factura No.` (Poppins latin subset covers the range shown).

## [1.70.6] — 2026-09-23

### Fixed
- **Logo in receipts finally works**: the storage gateway redirects to a signed CDN that 403s requests without a User-Agent — and Workers fetch sends none. The logo fetcher now walks redirects manually with a UA header (verified in workerd locally: 200, PNG).
- The secondary currency line shows just the symbol+amount (\`C$3,700.00\`), no \`≈\`, no rate.

## [1.70.5] — 2026-09-23

### Changed
- The WhatsApp PDF downloads as \`Factura #7 — <Agencia>.pdf\` (same wording as the receipt page title in the print/save flow) instead of the ambiguous \`factura-7.pdf\` — RFC 5987 UTF-8 filename.

## [1.70.4] — 2026-09-23

### Fixed
- Receipt PDF and HTML routes send \`Cache-Control: no-store\` — per-token content must never be served from a browser/WhatsApp/edge cache. The panel also sends a fresh \`?ts=\` on the WhatsApp link so each share is a new URL.

## [1.70.3] — 2026-09-23

### Added
- The receipt PDF and HTML receipt show only the equivalent amount in the other currency (`≈ C$3,700.00`), without the exchange rate.

### Fixed
- The WebP logo decoder now receives a `Uint8Array` (jsquash's embind binding rejects raw `ArrayBuffer`), and logo failures log `receipt-logo:*` warnings for observability — the deployed logo path is no longer silent.

## [1.70.2] — 2026-09-23

### Added
- The on-the-fly receipt PDF now embeds the agency logo (object-contain, like the HTML receipt). Logos are stored as WebP, so the worker decodes them to PNG on the fly (jsquash wasm, ~138 KB binding); PNG/JPEG logos embed natively.

## [1.70.1] — 2026-09-23

### Added
- `GET /billing/r/:token/pdf` — the public receipt rendered on the fly as a PDF (pdf-lib) and downloaded as an attachment; nothing is persisted. New route only: the existing HTML preview (`/billing/r/:token`) is untouched. The WhatsApp share link now points here so the recipient gets the PDF directly.

## [1.0.1] — 2026-09-23

### Added
- Public invoice receipt shows the grand total in the secondary currency (USD↔córdobas) at the agency's exchange rate, below the prominent main-currency total — mirrors the printed invoice shared via WhatsApp. `getAgencyInfo` reads `exchange_rate_nio_per_usd`.

## [1.0.0] — 2026-07-10

First stable release of the HIT Cargo tracking worker — a Cloudflare Worker (Hono) that scrapes
Cargotrack (Everest + Global Connection), stores HIT's shipments in InsForge, and serves a public,
PII-free tracking API. In production, serving real data to the website and the internal panel.

### Added — Public tracking API
- `GET /track/:id` — reads from our database (not a live scrape). Primary lookup by waybill /
  warehouse number (guía); falls back to the carrier tracking number.
- **Minimal public payload** — status (4-step pipeline), events, service type, weight, pieces,
  dates and offices. Never exposes mailbox (casillero), customer name, declared value or photo.
- **Per-IP rate limiting** (Upstash) against enumeration/abuse; `422` for malformed ids; `404` for
  ids not in our database (bounded surface, since the DB only holds HIT's packages).
- **CORS** allow-list: `hit-cargo.com` / `www`, plus the landing's Cloudflare Pages production and
  preview origins, and local dev.

### Added — Scraper & parser (Cargotrack, Everest + Global Connection)
- Fetch-based login → session cookie (cached in Upstash) → Warehouse list walk → detail parse.
  No headless browser. Follows Cargotrack's login redirect chain and paginates by row offset.
- Regex parser with real HTML fixtures and tests. Responses decoded as **Windows-1252** (Classic
  ASP), fixing mojibake on accented characters.
- Row-color → status mapping (official legend). Detail status read from the summary row's
  `ntextrowbg<color>` class — the authoritative source — instead of a free-text scan.

### Added — Ingestion (multi-provider)
- Repository interface (`TrackingRepository`) so persistence is storage-agnostic; InsForge
  (PostgREST) implementation + an in-memory one for tests. Schema: `packages`, `events`,
  `package_provider_notes`, with RLS and an `effective_status` (manual override wins) generated
  column, plus a `status_rank` column for the panel's default ordering.
- Chunked backfill and a routine cron staggered per provider and per job type to stay under the
  Worker's 50-subrequest limit.
- **Open-package refresh** — revisits not-yet-delivered packages by id, independent of where they
  have scrolled in the list, so late provider notes (e.g. a `RETIRADO`) aren't missed.
- **Email trigger** hook (Cloudflare Email Routing) for near-real-time refresh of a single package.
- Strict mailbox (casillero) ownership filter for Everest's shared account; accept-all for Global
  Connection. Global Connection's `RETIRADO` note is mirrored to a "delivered" manual status.
- Uploaded package photos captured to `photo_ref`.
- Admin endpoints (Bearer-authed): backfill/ingest, force-refresh one or open packages, and
  tags / notes / manual-status by waybill.

### Fixed — data quality
- **`service_type`** parsed from the `shipping_instructions` option code (A/O/T), not only full
  words, and read from the reliable field first — a `??` precedence bug had been silently
  discarding the good value on both providers.
- **Detail status** taken from the summary-row color instead of a whole-document text scan, which
  had matched the disabled `Hold` form field and stamped every detail-refreshed package as
  `excepcion`; also mapped the previously-unknown `On Hand` / `In Country` states. A corrective
  sweep recomputed all affected packages.
- Provider notes de-duplicated; their upsert made non-fatal so it never fails a chunk.
- Accept Global Connection's root login landing; per-provider cron stagger; `/admin/ingest` day cap
  raised to 250 for deep backfills.

### Security
- Credentials and admin secret in Cloudflare Secrets (never in the repo or DB). Public endpoint is
  read-only and PII-free; write/admin and the email hook are authenticated.
