// ============================================================================
// Storage-agnostic billing persistence port + InsForge adapter.
// ============================================================================
// Same pattern as the tracker's TrackingRepository (src/lib/repository.ts): the
// service/routes depend on this interface, never on a concrete client. Swap the DB
// = new adapter + flip the factory. The InsForge adapter uses the Worker admin key
// (RLS bypass) over the PostgREST-style REST API.

import type { CloudflareBindings } from '../../../types/index.js'
import { recordsBase, restHeaders, resolveBackend, type BackendKind } from '../../../lib/backend.js'
import type { Currency, FreightType, InvoiceStatus } from '../domain/enums.js'
import type { CatalogEntry } from '../domain/types.js'

// ─── DB row shapes (snake_case, as returned by PostgREST) ───────────────────────
interface PricingCatalogRow {
  freight_type: FreightType
  cost: number
  tier_regular: number
  tier_especial: number
  tier_vip: number
  tier_madres: number | null
  tier_dario: number
}

export interface InvoiceHeaderDbRow {
  id: string
  invoice_number: number
  fiscal_year: number
  client_id: string | null
  client_name_raw: string | null
  issue_date: string | null
  status: InvoiceStatus
  address: string | null
  special_price: boolean
  observations: string | null
  tracking_orders: string[]
  agent_id: string | null
  public_token: string | null
  paid_at: string | null
  // Stored on the header by setInvoiceTotals (the service reads them on every
  // list/receivables pass; select=* returns them whether declared or not).
  total: number
  profit: number
  paid_usd: number
  // Financial lock (bulk-invoicing-foundation migration): non-NULL once the
  // invoice is closed — lines/links freeze, payments keep flowing.
  closed_at: string | null
  closed_by: string | null
  created_at: string
  updated_at: string
}

export interface LineItemDbRow {
  id: string
  invoice_id: string
  line_no: number
  description: string | null
  freight_type: FreightType | null
  line_type: 'freight' | 'other'
  concept_id: string | null
  quantity_lbs: number | null
  unit: string
  unit_price: number
  total: number
  list_price: number | null
  freight_cost: number
  profit: number
  price_tier: string | null
  price_off_catalog: boolean
  /** Pricing provenance snapshot (v2 cards): the card/version/entry that priced
   *  this line, frozen at creation so edits never silently re-price it. */
  rate_card_id: string | null
  rate_card_version_id: string | null
  rate_card_entry_id: string | null
  pricing_source: string | null
  // Bulk-invoicing per-line snapshot: the package this freight line bills and
  // its guide/tracking text frozen at billing time (NULL on manual/import lines).
  package_id: string | null
  package_guia: string | null
  package_tracking: string | null
}

export interface PaymentDbRow {
  id: string
  invoice_id: string
  method: string | null
  bank: string | null
  currency: string | null
  amount: number | null
  amount_usd: number | null
  fx_rate: number | null
  paid_at: string | null
  raw: string | null
  quarantined: boolean
  reference: string | null
  comments: string | null
}

export interface PackageLinkDbRow {
  id: string
  invoice_id: string
  package_id: string
  source: 'auto' | 'manual'
  matched_oc: string | null
  /** True while the package is billed by this invoice; false once released (void/unlink). */
  active?: boolean
  /** PostgREST many-to-one embed of the linked package (guide + tracking). */
  packages?: { almacen_id: string; tracking_number: string | null } | null
}

/** Active invoice link + invoice status for one package (paid icon in the list). */
export interface PackageInvoiceLink {
  packageId: string
  invoiceId: string
  /** INVOICE_STATUSES value: DRAFT | ISSUED | PAID | VOID. */
  status: string
}

export interface InvoiceBundle {
  header: InvoiceHeaderDbRow
  lines: LineItemDbRow[]
  payments: PaymentDbRow[]
  packages: PackageLinkDbRow[]
}

export interface ListFilter {
  organizationId: string
  status?: InvoiceStatus
  fiscalYear?: number
  freightType?: FreightType
  clientId?: string
  search?: string
  from?: string // issue_date >=
  to?: string // issue_date <=
  page?: number
  pageSize?: number
  /** Whitelisted column key from the list header (never a raw SQL fragment). */
  sort?: string
  /** true = ascending. Ignored when `sort` is absent (newest invoice first). */
  ascending?: boolean
}

/** Header columns the invoice list can sort by. Anything else is ignored. */
const INVOICE_SORT_COLUMNS: Record<string, string> = {
  invoice_number: 'invoice_number',
  client: 'client_name_raw',
  date: 'issue_date',
  status: 'status',
  total: 'total',
}

function rowToCatalog(r: PricingCatalogRow): CatalogEntry {
  return {
    freightType: r.freight_type,
    cost: r.cost,
    tiers: { REGULAR: r.tier_regular, ESPECIAL: r.tier_especial, VIP: r.tier_vip, MADRES: r.tier_madres, DARIO: r.tier_dario },
  }
}

export type Row = Record<string, unknown>

/**
 * PostgREST bulk inserts require every object in the array to carry the SAME
 * keys; mixing shapes returns `PGRST102 "All object keys must match"` (the
 * 2026-10-28 outage: freight lines had `package_id`, "otro cargo" rows did not).
 * Bulk line inserts go through `lineRow()` so this should never trip — but a
 * local, explicit failure here beats a remote 400 that can arrive after the
 * caller already deleted the previous rows.
 */
export function assertUniformKeys(table: string, rows: Row[]): void {
  if (rows.length < 2) return
  const expected = Object.keys(rows[0]).sort().join(',')
  for (let i = 1; i < rows.length; i++) {
    const got = Object.keys(rows[i]).sort().join(',')
    if (got !== expected) {
      throw new Error(
        `InsForge POST ${table} refused locally: row 0 and row ${i} have different keys (PGRST102 would reject the batch).`,
      )
    }
  }
}

/** One org rate table with its rows (config module's rate_tables/rate_rows). */
export interface OrgRateTable {
  id: string
  name: string
  freightType: FreightType
  rows: { tier: string; price: number; cost: number | null; priceModel: string }[]
}

/** One org rate card with its published version and AIR/MAR entries (v2 model). */
export interface OrgRateCard {
  id: string
  name: string
  priceModel: string
  currency: string
  versionId: string
  /** Flexible pricing kind (weight|fixed|volume) — undefined = pre-schema card. */
  pricingKind?: string
  isDefault?: boolean
  active?: boolean
  entries: { id: string; serviceType: FreightType; name: string; unit: string; price: number; cost: number | null }[]
}

/** Row returned by getPackagesForBulk — the subset of package fields needed to price + link. */
export interface PackageBulkRow {
  id: string
  almacen_id: string
  tracking_number: string | null
  effective_status: string
  service_type: string | null
  effective_service_type: string | null
  /** Effective weight (packages.effective_weight_lb aliased): staff override when set,
   *  else scraped — the weight the invoice bills. */
  weight_lb: number | null
  client_id: string | null
  referencia_name: string | null
  organization_id: string
  /** Flexible pricing snapshot (NULL = legacy weight billing). */
  pricing_kind: string | null
  customer_charge: number | null
  customer_rate: number | null
  customer_unit: string | null
  provider_cost: number | null
  pricing_currency: string | null
  rate_card_id: string | null
  rate_card_version_id: string | null
  rate_card_entry_id: string | null
}

/** Minimal client shape used to resolve an invoice's client + its default rate. */
export interface BillingClientRow {
  id: string
  name: string
  active: boolean
  default_rate_card_id: string | null
  default_rate_id: string | null
}

export interface ExceptionRow {
  invoiceId: string
  invoiceNumber: number
  fiscalYear: number
  client: string | null
  detail: string
}
export interface ExceptionsPayload {
  offCatalog: ExceptionRow[]
  quarantinedPayments: ExceptionRow[]
  orphanInvoices: ExceptionRow[]
  clientsToReview: { id: string; name: string }[]
}

// ─── Port ───────────────────────────────────────────────────────────────────
export interface BillingRepository {
  getCatalog(): Promise<CatalogEntry[]>
  /** Org rate tables + rows — the legacy pricing source (migrated orgs use cards). */
  getOrgRates(organizationId: string): Promise<OrgRateTable[]>
  /** Org rate cards (plan -> published version -> AIR/MAR entries) — the v2 pricing source. */
  getOrgRateCards(organizationId: string): Promise<OrgRateCard[]>
  /** The client's default rate table (billing_clients.default_rate_id), or null. */
  getClientDefaultRateTable(clientId: string): Promise<string | null>
  /** The client's default rate card (billing_clients.default_rate_card_id), or null. */
  getClientDefaultRateCard(clientId: string): Promise<string | null>
  /** Active per-client rate assignments (used to resolve the card before quoting). */
  listClientRateAssignments?(organizationId: string, clientId: string): Promise<Array<{ rateCardId: string; pricingKind: string; transportMode: string | null }>>
  /** Stamp the weight pricing snapshot on a package (post-create). */
  setPackageWeightSnapshot?(packageId: string, organizationId: string, snapshot: {
    rateCardId: string; versionId: string; entryId: string
    rate: number; charge: number; cost: number; currency: string; pricedBy: string
  }): Promise<void>
  /** The client's lifecycle state (active) by id; null if the client doesn't exist. */
  getClientLifecycle(clientId: string): Promise<boolean | null>
  /** Org-scoped client read (identity + defaults) for an explicit client pick. */
  getClientForBilling(clientId: string, organizationId: string): Promise<BillingClientRow | null>
  /** Every live client of the org — one read used to match a free-text name
   *  (accent/HAZMAT/case tolerant) before creating a duplicate row. */
  listClientsForBilling(organizationId: string): Promise<BillingClientRow[]>
  upsertClient(display: string, key: string, organizationId: string): Promise<string>
  // Import (idempotent upsert path):
  upsertInvoiceHeader(row: Row): Promise<string>
  replaceLineItems(invoiceId: string, rows: Row[]): Promise<void>
  replacePayments(invoiceId: string, rows: Row[]): Promise<void>
  /**
   * IANA business timezone of the org (null when not configured — callers fall
   * back to DEFAULT_TIME_ZONE). Optional so lightweight test doubles stay valid.
   */
  getAgencyTimezone?(organizationId: string): Promise<string | null>
  // CRUD (new invoices):
  nextInvoiceNumber(fiscalYear: number): Promise<number>
  createInvoiceHeader(row: Row): Promise<string>
  insertLineItems(invoiceId: string, rows: Row[]): Promise<void>
  insertPayment(invoiceId: string, row: Row): Promise<void>
  setInvoiceStatus(invoiceId: string, status: InvoiceStatus, patch?: Row): Promise<void>
  /** Patch header fields (issue_date, observations, totals) on an open invoice. */
  patchInvoiceHeader(invoiceId: string, organizationId: string, patch: Row): Promise<void>
  /** Archive (soft delete): stamps deleted_at/deleted_by/delete_reason. Org-scoped
   *  and guarded by deleted_at=is.null, so a double archive is a no-op at SQL level. */
  setInvoiceArchived(invoiceId: string, organizationId: string, deletedBy: string, reason: string | null): Promise<void>
  /**
   * Atomic close: patches ONLY while the invoice still matches what the caller
   * read (open + unchanged status), scoped to its organization. True = this
   * caller won the lock; false = a concurrent close/void/payment moved it
   * first — no clobbering, no resurrection of VOID.
   */
  closeInvoiceIfOpen(invoiceId: string, organizationId: string, expectedStatus: InvoiceStatus, newStatus: InvoiceStatus, closedAt: string, closedBy: string | null): Promise<boolean>
  setInvoiceTotals(invoiceId: string, totals: { total: number; profit: number; paidUsd: number }): Promise<void>
  listInvoices(filter: ListFilter): Promise<{ rows: InvoiceHeaderDbRow[]; count: number }>
  getInvoiceBundle(invoiceId: string, organizationId?: string): Promise<InvoiceBundle | null>
  getBundlesByDateRange(from: string, to: string, organizationId?: string): Promise<InvoiceBundle[]>
  setPublicToken(invoiceId: string, token: string): Promise<void>
  getPublicBundle(token: string): Promise<InvoiceBundle | null>
  // Exception queue (import + ongoing data-quality flags):
  getExceptions(organizationId?: string): Promise<ExceptionsPayload>
  // Package linking:
  getPackagesForBulk(packageIds: string[], organizationId: string): Promise<PackageBulkRow[]>
  /** A client's packages in this agency (bulk row shape), for the guided new-invoice flow. */
  getPackagesForClient(clientId: string, organizationId: string): Promise<PackageBulkRow[]>
  packageBelongsToOrg(packageId: string, organizationId: string): Promise<boolean>
  /** Whether the charge concept exists within the agency (validates client input). */
  conceptBelongsToOrg(conceptId: string, organizationId: string): Promise<boolean>
  getChargeConcept(conceptId: string, organizationId: string): Promise<{ id: string; name: string } | null>
  /** Append an entry to the invoice's linear history (created/paid/voided/linked…). */
  insertInvoiceEvent(invoiceId: string, organizationId: string, action: string, detail: string | null, actor: string | null): Promise<void>
  listInvoiceEvents(invoiceId: string, organizationId: string): Promise<{ action: string; detail: string | null; actor: string | null; createdAt: string }[]>
  /** Append a panel-sourced entry to the package's event history (e.g. invoice generated). */
  insertPackageEvent(packageId: string, description: string, occurredAt: string): Promise<void>
  findPackageIdByToken(token: string, organizationId?: string): Promise<string | null>
  linkPackage(invoiceId: string, packageId: string, source: 'auto' | 'manual', matchedOc: string | null, by: string, organizationId: string): Promise<void>
  unlinkPackage(invoiceId: string, packageId: string): Promise<void>
  /** Get agency info and currency for multi-tenant invoice branding. */
  /** Agency branding/currency for the public receipt (multi-tenant). */
  getAgencyInfo(organizationId: string): Promise<{ name: string; logoUrl: string | null; ruc: string | null; address: string | null; phone: string | null; currency: Currency; exchangeRateNioPerUsd: number | null } | null>
  /** -- Package IDs that have at least one invoice link (org-scoped, for the reports filter). -- */
  listLinkedPackageIds(organizationId: string): Promise<string[]>
  /** Release all active package links for an invoice (sets active=false, released_at/by). Used on VOID. */
  releasePackageLinksByInvoice(invoiceId: string, releasedBy: string): Promise<void>
  /** Check if a package has an active invoice link. Returns the invoice id or null. */
  getActivePackageLink(packageId: string): Promise<{ invoiceId: string } | null>
  /** Active links for many packages in ONE query (subrequest budget: 1, not N).
   *  Invariant (uniq_active_package_invoice): at most one active link per package. */
  getActivePackageLinks(packageIds: string[]): Promise<Map<string, string>>
  /** Active invoice + status per package (org-scoped). The package list needs it
   *  because RLS is default-deny on `invoices`: the panel's embed always returns null. */
  packageInvoiceLinks(organizationId: string, packageIds: string[]): Promise<PackageInvoiceLink[]>
  /** Active package ids for one invoice (integrity guard: links == packages). */
  listActiveLinkedPackageIds(invoiceId: string): Promise<string[]>
  /** Link many packages to one invoice in ONE POST (subrequest budget: 1, not N). */
  linkPackages(invoiceId: string, rows: Array<{ packageId: string; matchedOc: string | null }>, source: 'auto' | 'manual', by: string, organizationId: string): Promise<void>
  /** Emit many package timeline events in ONE POST (subrequest budget: 1, not N). */
  insertPackageEvents(rows: Array<{ packageId: string; description: string; occurredAt: string }>): Promise<void>
  /** Best-effort ops evidence on invoice creation failure (never on the happy path). */
  insertAuditLog(row: { organizationId: string; actorEmail: string | null; action: string; entityType: string; entityId: string; metadata: unknown }): Promise<void>
}

// ─── InsForge adapter ─────────────────────────────────────────────────────────
export class InsforgeBillingRepo implements BillingRepository {
  private base: string
  private headers: Record<string, string>

  constructor(apiUrl: string, apiKey: string, kind: BackendKind = 'insforge') {
    this.base = recordsBase(kind, apiUrl.replace(/\/+$/, ''))
    this.headers = restHeaders(kind, apiKey)
  }

  private async get<T>(table: string, query = ''): Promise<T[]> {
    const res = await fetch(`${this.base}/${table}${query ? `?${query}` : ''}`, { headers: this.headers })
    if (!res.ok) throw new Error(`InsForge GET ${table} → ${res.status}`)
    return (await res.json()) as T[]
  }

  /** GET returning both rows and the exact total count (PostgREST Content-Range). */
  private async getWithCount<T>(table: string, query: string): Promise<{ rows: T[]; count: number }> {
    const res = await fetch(`${this.base}/${table}?${query}`, {
      headers: { ...this.headers, Prefer: 'count=exact' },
    })
    if (!res.ok) throw new Error(`InsForge GET ${table} → ${res.status}`)
    const rows = (await res.json()) as T[]
    const range = res.headers.get('content-range') ?? ''
    const count = Number(range.split('/')[1]) || rows.length
    return { rows, count }
  }

  private async post<T>(table: string, rows: Row[], opts: { onConflict?: string; representation?: boolean } = {}): Promise<T[]> {
    if (rows.length === 0) return []
    const q = opts.onConflict ? `?on_conflict=${encodeURIComponent(opts.onConflict)}` : ''
    const prefer = [opts.onConflict ? 'resolution=merge-duplicates' : null, opts.representation ? 'return=representation' : 'return=minimal']
      .filter(Boolean)
      .join(',')
    const res = await fetch(`${this.base}/${table}${q}`, { method: 'POST', headers: { ...this.headers, Prefer: prefer }, body: JSON.stringify(rows) })
    if (!res.ok) {
      // Upstream detail (constraint names, table shapes) goes to Worker logs
      // only — never reflected to API clients through the thrown message.
      const detail = (await res.text()).slice(0, 500)
      console.error(`billing repo POST ${table} failed`, res.status, detail)
      throw new Error(`InsForge POST ${table} → ${res.status}`)
    }
    return opts.representation ? ((await res.json()) as T[]) : []
  }

  private async patch(table: string, query: string, patch: Row): Promise<void> {
    const res = await fetch(`${this.base}/${table}?${query}`, { method: 'PATCH', headers: { ...this.headers, Prefer: 'return=minimal' }, body: JSON.stringify(patch) })
    if (!res.ok) throw new Error(`InsForge PATCH ${table} → ${res.status}`)
  }

  /** PATCH that returns the updated rows (for guarded/conditional writes). */
  private async patchReturning<T>(table: string, query: string, patch: Row): Promise<T[]> {
    const res = await fetch(`${this.base}/${table}?${query}`, { method: 'PATCH', headers: { ...this.headers, Prefer: 'return=representation' }, body: JSON.stringify(patch) })
    if (!res.ok) throw new Error(`InsForge PATCH ${table} → ${res.status}`)
    return (await res.json()) as T[]
  }

  private async del(table: string, query: string): Promise<void> {
    const res = await fetch(`${this.base}/${table}?${query}`, { method: 'DELETE', headers: { ...this.headers, Prefer: 'return=minimal' } })
    if (!res.ok) throw new Error(`InsForge DELETE ${table} → ${res.status}`)
  }

  async getCatalog(): Promise<CatalogEntry[]> {
    const rows = await this.get<PricingCatalogRow>('pricing_catalog', 'order=freight_type.asc')
    return rows.map(rowToCatalog)
  }

  async getOrgRates(organizationId: string): Promise<OrgRateTable[]> {
    type RateTableRowDb = { id: string; name: string; freight_type: string; rate_rows: { tier: string; price: number; cost: number | null; price_model: string }[] }
    const rows = await this.get<RateTableRowDb>(
      'rate_tables',
      `organization_id=eq.${encodeURIComponent(organizationId)}&select=id,name,freight_type,rate_rows(tier,price,cost,price_model)&order=name`,
    )
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      freightType: r.freight_type as FreightType,
      rows: r.rate_rows ?? [],
    }))
  }

  async getOrgRateCards(organizationId: string): Promise<OrgRateCard[]> {
    type VersionDb = {
      id: string
      version: number
      price_model: string
      currency: string
      status: string
      rate_card_entries: { id: string; service_type: string; name: string; unit: string; price: number; cost: number | null }[]
    }
    type CardDb = { id: string; name: string; structure: string; pricing_kind?: string; is_default?: boolean; active?: boolean; rate_card_versions: VersionDb[] }
    const rows = await this.get<CardDb>(
      'rate_cards',
      `organization_id=eq.${encodeURIComponent(organizationId)}&select=id,name,structure,pricing_kind,is_default,active,rate_card_versions(id,version,price_model,currency,status,rate_card_entries(id,service_type,name,unit,price,cost))`,
    )
    return rows.map((r) => {
      const versions = (r.rate_card_versions ?? []).sort((a, b) => b.version - a.version)
      const v = versions.find((x) => x.status === 'published') ?? versions[0]
      return {
        id: r.id,
        name: r.name,
        priceModel: v?.price_model ?? 'weight',
        currency: v?.currency ?? 'USD',
        versionId: v?.id ?? '',
        pricingKind: r.pricing_kind,
        isDefault: r.is_default,
        active: r.active,
        entries: (v?.rate_card_entries ?? [])
          .sort((a, b) => (a.service_type < b.service_type ? -1 : 1))
          .map((e) => ({
            id: e.id,
            serviceType: e.service_type as FreightType,
            name: e.name,
            unit: e.unit,
            price: e.price,
            cost: e.cost,
          })),
      }
    })
  }

  async getClientDefaultRateTable(clientId: string): Promise<string | null> {
    const rows = await this.get<{ default_rate_id: string | null }>('billing_clients', `id=eq.${encodeURIComponent(clientId)}&select=default_rate_id&limit=1`)
    return rows[0]?.default_rate_id ?? null
  }

  async getClientDefaultRateCard(clientId: string): Promise<string | null> {
    const rows = await this.get<{ default_rate_card_id: string | null }>('billing_clients', `id=eq.${encodeURIComponent(clientId)}&select=default_rate_card_id&limit=1`)
    return rows[0]?.default_rate_card_id ?? null
  }

  async listClientRateAssignments(organizationId: string, clientId: string): Promise<Array<{ rateCardId: string; pricingKind: string; transportMode: string | null }>> {
    const rows = await this.get<{ rate_card_id: string; pricing_kind: string; transport_mode: string | null }>(
      'client_rate_assignments',
      `organization_id=eq.${encodeURIComponent(organizationId)}&client_id=eq.${encodeURIComponent(clientId)}&active=eq.true&select=rate_card_id,pricing_kind,transport_mode`,
    )
    return rows.map((r) => ({ rateCardId: r.rate_card_id, pricingKind: r.pricing_kind, transportMode: r.transport_mode }))
  }

  async setPackageWeightSnapshot(packageId: string, organizationId: string, snapshot: {
    rateCardId: string; versionId: string; entryId: string
    rate: number; charge: number; cost: number; currency: string; pricedBy: string
  }): Promise<void> {
    // Org-scoped filter: a foreign id matches nothing. Only weight fields are
    // touched — fixed snapshots are written atomically by create_package.
    await this.patch(
      'packages',
      `id=eq.${encodeURIComponent(packageId)}&organization_id=eq.${encodeURIComponent(organizationId)}&pricing_kind=neq.fixed`,
      {
        pricing_kind: 'weight',
        rate_card_id: snapshot.rateCardId,
        rate_card_version_id: snapshot.versionId,
        rate_card_entry_id: snapshot.entryId,
        customer_price_model: 'WEIGHT',
        customer_unit: 'lb',
        customer_rate: snapshot.rate,
        customer_charge: snapshot.charge,
        provider_cost_model: 'WEIGHT',
        provider_cost_unit: 'lb',
        provider_rate: snapshot.rate > 0 ? snapshot.cost / snapshot.rate : 0,
        provider_cost: snapshot.cost,
        pricing_currency: snapshot.currency,
        priced_at: new Date().toISOString(),
        priced_by: snapshot.pricedBy,
      },
    )
  }

  async getClientLifecycle(clientId: string): Promise<boolean | null> {
    const rows = await this.get<{ active: boolean }>('billing_clients', `id=eq.${encodeURIComponent(clientId)}&select=active&limit=1`)
    return rows[0] ? rows[0].active : null
  }

  async getClientForBilling(clientId: string, organizationId: string): Promise<BillingClientRow | null> {
    const rows = await this.get<BillingClientRow>(
      'billing_clients',
      `id=eq.${encodeURIComponent(clientId)}&organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null&select=id,name,active,default_rate_card_id,default_rate_id&limit=1`,
    )
    return rows[0] ?? null
  }

  async listClientsForBilling(organizationId: string): Promise<BillingClientRow[]> {
    // One read per invoice that arrives without an explicit client id. Client
    // counts per agency stay in the hundreds; the payload is identity + defaults
    // only, and it spares the old 3-read upsert/lifecycle/rate dance.
    return this.get<BillingClientRow>(
      'billing_clients',
      `organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null&select=id,name,active,default_rate_card_id,default_rate_id&order=name.asc&limit=5000`,
    )
  }

  async upsertClient(display: string, key: string, organizationId: string): Promise<string> {
    const rows = await this.post<{ id: string }>(
      'billing_clients',
      [{ name: display, name_normalized: key, organization_id: organizationId }],
      // Composite unique (organization_id, name_normalized) — same client name in a
      // different agency must create its own row, never merge across tenants.
      { onConflict: 'organization_id,name_normalized', representation: true },
    )
    return rows[0].id
  }

  async upsertInvoiceHeader(row: Row): Promise<string> {
    const rows = await this.post<{ id: string }>('invoices', [row], { onConflict: 'organization_id,fiscal_year,invoice_number', representation: true })
    return rows[0].id
  }

  async createInvoiceHeader(row: Row): Promise<string> {
    const rows = await this.post<{ id: string }>('invoices', [row], { representation: true })
    return rows[0].id
  }

  async replaceLineItems(invoiceId: string, rows: Row[]): Promise<void> {
    await this.del('invoice_line_items', `invoice_id=eq.${encodeURIComponent(invoiceId)}`)
    await this.insertLineItems(invoiceId, rows)
  }

  async insertLineItems(invoiceId: string, rows: Row[]): Promise<void> {
    const full = rows.map((r) => ({ ...r, invoice_id: invoiceId }))
    assertUniformKeys('invoice_line_items', full)
    await this.post('invoice_line_items', full)
  }

  async replacePayments(invoiceId: string, rows: Row[]): Promise<void> {
    await this.del('invoice_payments', `invoice_id=eq.${encodeURIComponent(invoiceId)}`)
    await this.post('invoice_payments', rows.map((r) => ({ ...r, invoice_id: invoiceId })))
  }

  async insertPayment(invoiceId: string, row: Row): Promise<void> {
    await this.post('invoice_payments', [{ ...row, invoice_id: invoiceId }])
  }

  async setInvoiceStatus(invoiceId: string, status: InvoiceStatus, patch: Row = {}): Promise<void> {
    await this.patch('invoices', `id=eq.${encodeURIComponent(invoiceId)}`, { status, updated_at: new Date().toISOString(), ...patch })
  }

  async patchInvoiceHeader(invoiceId: string, organizationId: string, patch: Row): Promise<void> {
    await this.patch('invoices', `id=eq.${encodeURIComponent(invoiceId)}&organization_id=eq.${encodeURIComponent(organizationId)}`, patch)
  }

  async setInvoiceArchived(invoiceId: string, organizationId: string, deletedBy: string, reason: string | null): Promise<void> {
    await this.patch(
      'invoices',
      `id=eq.${encodeURIComponent(invoiceId)}&organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null`,
      { deleted_at: new Date().toISOString(), deleted_by: deletedBy, delete_reason: reason },
    )
  }

  async closeInvoiceIfOpen(invoiceId: string, organizationId: string, expectedStatus: InvoiceStatus, newStatus: InvoiceStatus, closedAt: string, closedBy: string | null): Promise<boolean> {
    // Compare-and-set: the filters pin the exact state the caller read
    // (open + status unchanged, in-organization). A concurrent close/void
    // matches no rows instead of being clobbered.
    const q =
      `id=eq.${encodeURIComponent(invoiceId)}&organization_id=eq.${encodeURIComponent(organizationId)}` +
      `&closed_at=is.null&status=eq.${expectedStatus}`
    const rows = await this.patchReturning<{ id: string }>('invoices', q, {
      status: newStatus,
      closed_at: closedAt,
      closed_by: closedBy,
      updated_at: new Date().toISOString(),
    })
    return rows.length > 0
  }

  async setInvoiceTotals(invoiceId: string, totals: { total: number; profit: number; paidUsd: number }): Promise<void> {
    await this.patch('invoices', `id=eq.${encodeURIComponent(invoiceId)}`, {
      total: totals.total,
      profit: totals.profit,
      paid_usd: totals.paidUsd,
      updated_at: new Date().toISOString(),
    })
  }

  async getAgencyTimezone(organizationId: string): Promise<string | null> {
    // Agencies are the tenant table; the Worker's admin key reads it directly.
    // Never block invoicing on this lookup: if the column is not deployed yet or
    // the read fails, the caller falls back to DEFAULT_TIME_ZONE.
    try {
      const rows = await this.get<{ timezone: string | null }>(
        'agencies',
        `slug=eq.${encodeURIComponent(organizationId)}&select=timezone&limit=1`,
      )
      return rows[0]?.timezone ?? null
    } catch {
      return null
    }
  }

  async nextInvoiceNumber(fiscalYear: number, organizationId?: string): Promise<number> {
    // Per-agency sequence: two agencies can each have their own #1 for a year.
    const orgFilter = organizationId ? `&organization_id=eq.${encodeURIComponent(organizationId)}` : ''
    const rows = await this.get<{ invoice_number: number }>('invoices', `fiscal_year=eq.${fiscalYear}${orgFilter}&select=invoice_number&order=invoice_number.desc&limit=1`)
    return (rows[0]?.invoice_number ?? 0) + 1
  }

  async listInvoices(filter: ListFilter): Promise<{ rows: InvoiceHeaderDbRow[]; count: number }> {
    const page = Math.max(1, filter.page ?? 1)
    const pageSize = Math.min(1000, Math.max(1, filter.pageSize ?? 25))
    const sortColumn = filter.sort ? INVOICE_SORT_COLUMNS[filter.sort] : undefined
    // Unknown/absent sort → the historical newest-invoice-first order. The
    // fiscal_year/invoice_number tiebreak keeps paging stable when the chosen
    // column has duplicates (status, client, issue_date).
    const order = sortColumn
      ? `order=${sortColumn}.${filter.ascending ? 'asc' : 'desc'},fiscal_year.desc,invoice_number.desc`
      : 'order=fiscal_year.desc,invoice_number.desc'
    const parts: string[] = ['select=*', order]
    parts.push(`organization_id=eq.${encodeURIComponent(filter.organizationId)}`)
    parts.push('deleted_at=is.null')
    if (filter.status) parts.push(`status=eq.${filter.status}`)
    if (filter.fiscalYear) parts.push(`fiscal_year=eq.${filter.fiscalYear}`)
    if (filter.clientId) parts.push(`client_id=eq.${filter.clientId}`)
    if (filter.from) parts.push(`issue_date=gte.${filter.from}`)
    if (filter.to) parts.push(`issue_date=lte.${filter.to}`)
    if (filter.search) {
      const s = filter.search.replace(/[(),*]/g, '')
      parts.push(`client_name_raw=ilike.*${encodeURIComponent(s)}*`)
    }
    // freightType lives on the line-items; resolve the matching invoice ids first.
    if (filter.freightType) {
      const lines = await this.get<{ invoice_id: string }>('invoice_line_items', `freight_type=eq.${filter.freightType}&select=invoice_id`)
      const ids = [...new Set(lines.map((l) => l.invoice_id))]
      if (ids.length === 0) return { rows: [], count: 0 }
      parts.push(`id=in.(${ids.join(',')})`)
    }
    const offset = (page - 1) * pageSize
    parts.push(`limit=${pageSize}`, `offset=${offset}`)
    return this.getWithCount<InvoiceHeaderDbRow>('invoices', parts.join('&'))
  }

  async getInvoiceBundle(invoiceId: string, organizationId?: string): Promise<InvoiceBundle | null> {
    const orgFilter = organizationId ? `&organization_id=eq.${encodeURIComponent(organizationId)}` : ''
    const headers = await this.get<InvoiceHeaderDbRow>('invoices', `id=eq.${encodeURIComponent(invoiceId)}&limit=1&deleted_at=is.null${orgFilter}`)
    const header = headers[0]
    if (!header) return null
    const [lines, payments, packages] = await Promise.all([
      this.get<LineItemDbRow>('invoice_line_items', `invoice_id=eq.${invoiceId}&order=line_no.asc`),
      this.get<PaymentDbRow>('invoice_payments', `invoice_id=eq.${invoiceId}&order=created_at.asc`),
      this.get<PackageLinkDbRow>('invoice_packages', `invoice_id=eq.${invoiceId}&select=*,packages(almacen_id,tracking_number)`),
    ])
    return { header, lines, payments, packages }
  }

  async setPublicToken(invoiceId: string, token: string): Promise<void> {
    await this.patch('invoices', `id=eq.${encodeURIComponent(invoiceId)}`, { public_token: token })
  }

  async getPublicBundle(token: string): Promise<InvoiceBundle | null> {
    const headers = await this.get<InvoiceHeaderDbRow>('invoices', `public_token=eq.${encodeURIComponent(token)}&limit=1&deleted_at=is.null`)
    const header = headers[0]
    if (!header) return null
    const [lines, packages] = await Promise.all([
      this.get<LineItemDbRow>('invoice_line_items', `invoice_id=eq.${header.id}&order=line_no.asc`),
      this.get<PackageLinkDbRow>('invoice_packages', `invoice_id=eq.${header.id}&select=*,packages(almacen_id,tracking_number)`),
    ])
    return { header, lines, payments: [], packages }
  }

  async getBundlesByDateRange(from: string, to: string, organizationId?: string): Promise<InvoiceBundle[]> {
    // Embed line-items in ONE request (PostgREST child embed) instead of N+1 per-invoice
    // queries — a full year is ~150 invoices and the Worker caps at 50 subrequests, so the
    // old fan-out blew the limit and 500'd. `limit=5000` covers any realistic range.
    type Row = InvoiceHeaderDbRow & { invoice_line_items: LineItemDbRow[] }
    const orgFilter = organizationId ? `&organization_id=eq.${encodeURIComponent(organizationId)}` : ''
    const rows = await this.get<Row>('invoices', `issue_date=gte.${from}&issue_date=lte.${to}${orgFilter}&deleted_at=is.null&select=*,invoice_line_items(*)&limit=5000`)
    return rows.map(({ invoice_line_items, ...header }) => ({
      header: header as InvoiceHeaderDbRow,
      lines: invoice_line_items ?? [],
      payments: [],
      packages: [],
    }))
  }

  async getExceptions(organizationId?: string): Promise<ExceptionsPayload> {
    type Emb = { invoice_number: number; fiscal_year: number; client_name_raw: string | null; deleted_at?: string | null }
    const orgFilter = organizationId ? `&organization_id=eq.${encodeURIComponent(organizationId)}` : ''
    // Off-catalog line prices.
    const offRows = await this.get<{ invoice_id: string; unit_price: number; freight_type: string; invoices: Emb }>(
      'invoice_line_items',
      `price_off_catalog=eq.true&select=invoice_id,unit_price,freight_type,invoices(invoice_number,fiscal_year,client_name_raw,deleted_at)${orgFilter}`,
    )
    // Quarantined payment cells.
    const qRows = await this.get<{ invoice_id: string; raw: string | null; invoices: Emb }>(
      'invoice_payments',
      `quarantined=eq.true&select=invoice_id,raw,invoices(invoice_number,fiscal_year,client_name_raw,deleted_at)${orgFilter}`,
    )
    // Invoices carrying OC tokens but with no linked package (orphans).
    const withOc = await this.get<{ id: string; invoice_number: number; fiscal_year: number; client_name_raw: string | null; tracking_orders: string[] }>(
      'invoices',
      `status=neq.VOID&deleted_at=is.null&select=id,invoice_number,fiscal_year,client_name_raw,tracking_orders&limit=2000${orgFilter}`,
    )
    const linkedRows = await this.get<{ invoice_id: string }>('invoice_packages', `select=invoice_id&limit=5000${orgFilter}`)
    const linked = new Set(linkedRows.map((r) => r.invoice_id))
    const clients = await this.get<{ id: string; name: string }>('billing_clients', `to_review=eq.true&select=id,name${orgFilter}`)

    return {
      offCatalog: offRows.filter((r) => !r.invoices?.deleted_at).map((r) => ({ invoiceId: r.invoice_id, invoiceNumber: r.invoices?.invoice_number, fiscalYear: r.invoices?.fiscal_year, client: r.invoices?.client_name_raw ?? null, detail: `${r.freight_type} @ ${r.unit_price}/lb` })),
      quarantinedPayments: qRows.filter((r) => !r.invoices?.deleted_at).map((r) => ({ invoiceId: r.invoice_id, invoiceNumber: r.invoices?.invoice_number, fiscalYear: r.invoices?.fiscal_year, client: r.invoices?.client_name_raw ?? null, detail: r.raw ?? '(vacío)' })),
      orphanInvoices: withOc
        .filter((i) => (i.tracking_orders?.length ?? 0) > 0 && !linked.has(i.id))
        .map((i) => ({ invoiceId: i.id, invoiceNumber: i.invoice_number, fiscalYear: i.fiscal_year, client: i.client_name_raw ?? null, detail: (i.tracking_orders ?? []).join(', ') })),
      clientsToReview: clients.map((c) => ({ id: c.id, name: c.name })),
    }
  }

  async getPackagesForBulk(packageIds: string[], organizationId: string): Promise<PackageBulkRow[]> {
    if (packageIds.length === 0) return []
    const ids = packageIds.map((id) => encodeURIComponent(id)).join(',')
    const q = `id=in.(${ids})&organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null&select=id,almacen_id,tracking_number,effective_status,service_type,effective_service_type,weight_lb:effective_weight_lb,client_id,referencia_name,organization_id,pricing_kind,customer_charge,customer_rate,customer_unit,provider_cost,pricing_currency,rate_card_id,rate_card_version_id,rate_card_entry_id&limit=${packageIds.length}`
    return this.get<PackageBulkRow>('packages', q)
  }

  async getPackagesForClient(clientId: string, organizationId: string): Promise<PackageBulkRow[]> {
    const q = `client_id=eq.${encodeURIComponent(clientId)}&organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null&select=id,almacen_id,tracking_number,effective_status,service_type,effective_service_type,weight_lb:effective_weight_lb,client_id,referencia_name,organization_id,pricing_kind,customer_charge,customer_rate,customer_unit,provider_cost,pricing_currency,rate_card_id,rate_card_version_id,rate_card_entry_id&limit=1000`
    return this.get<PackageBulkRow>('packages', q)
  }

  async packageBelongsToOrg(packageId: string, organizationId: string): Promise<boolean> {
    const rows = await this.get<{ id: string }>('packages', `id=eq.${encodeURIComponent(packageId)}&organization_id=eq.${encodeURIComponent(organizationId)}&deleted_at=is.null&select=id&limit=1`)
    return rows.length > 0
  }

  async conceptBelongsToOrg(conceptId: string, organizationId: string): Promise<boolean> {
    const rows = await this.get<{ id: string }>('charge_concepts', `id=eq.${encodeURIComponent(conceptId)}&organization_id=eq.${encodeURIComponent(organizationId)}&select=id&limit=1`)
    return rows.length > 0
  }

  async getChargeConcept(conceptId: string, organizationId: string): Promise<{ id: string; name: string } | null> {
    const rows = await this.get<{ id: string; name: string }>('charge_concepts', `id=eq.${encodeURIComponent(conceptId)}&organization_id=eq.${encodeURIComponent(organizationId)}&select=id,name&limit=1`)
    return rows[0] ?? null
  }

  async insertInvoiceEvent(invoiceId: string, organizationId: string, action: string, detail: string | null, actor: string | null): Promise<void> {
    await this.post('invoice_events', [{ invoice_id: invoiceId, organization_id: organizationId, action, detail, actor }])
  }

  async listInvoiceEvents(invoiceId: string, organizationId: string): Promise<{ action: string; detail: string | null; actor: string | null; createdAt: string }[]> {
    const rows = await this.get<{ action: string; detail: string | null; actor: string | null; created_at: string }>(
      'invoice_events',
      `invoice_id=eq.${encodeURIComponent(invoiceId)}&organization_id=eq.${encodeURIComponent(organizationId)}&select=action,detail,actor,created_at&order=created_at.asc&limit=200`,
    )
    return rows.map((r) => ({ action: r.action, detail: r.detail, actor: r.actor, createdAt: r.created_at }))
  }

  async insertPackageEvent(packageId: string, description: string, occurredAt: string): Promise<void> {
    await this.post('events', [{ package_id: packageId, occurred_at: occurredAt, office: null, description, status: null, source: 'panel' }])
  }

  async findPackageIdByToken(token: string, organizationId?: string): Promise<string | null> {
    // Tenant scope: a package from another agency must never match. Soft-deleted
    // packages are out of every lookup (cannot be linked/invoiced).
    const orgFilter = organizationId ? `&organization_id=eq.${encodeURIComponent(organizationId)}` : ''
    const byAlmacen = await this.get<{ id: string }>('packages', `almacen_id=eq.${encodeURIComponent(token)}${orgFilter}&deleted_at=is.null&select=id&limit=1`)
    if (byAlmacen[0]) return byAlmacen[0].id
    const byTracking = await this.get<{ id: string }>('packages', `tracking_number=eq.${encodeURIComponent(token)}${orgFilter}&deleted_at=is.null&select=id&limit=1`)
    return byTracking[0]?.id ?? null
  }

  async linkPackage(invoiceId: string, packageId: string, source: 'auto' | 'manual', matchedOc: string | null, by: string, organizationId: string): Promise<void> {
    await this.post(
      'invoice_packages',
      [{ invoice_id: invoiceId, package_id: packageId, source, matched_oc: matchedOc, created_by: by, organization_id: organizationId }],
      { onConflict: 'invoice_id,package_id' },
    )
  }

  /** Remove the freight line that billed a package (unlink keeps money in sync). */
  async deleteLineForPackage(invoiceId: string, packageId: string): Promise<void> {
    await this.del(
      'invoice_line_items',
      `invoice_id=eq.${encodeURIComponent(invoiceId)}&package_id=eq.${encodeURIComponent(packageId)}&line_type=eq.freight`,
    )
  }

  async unlinkPackage(invoiceId: string, packageId: string): Promise<void> {
    // Soft-delete: mark inactive instead of removing, so the historical link
    // is preserved and the package can be re-invoiced.
    await this.patch(
      'invoice_packages',
      `invoice_id=eq.${encodeURIComponent(invoiceId)}&package_id=eq.${encodeURIComponent(packageId)}&active=eq.true`,
      { active: false, released_at: new Date().toISOString(), released_by: 'panel:unlink' },
    )
  }

  async listLinkedPackageIds(organizationId: string): Promise<string[]> {
    // Active links only: released links mean the package was re-invoiced (or the
    // invoice voided/archived) — counting them reports "facturado" without the
    // invoice icon the panel actually reads.
    const rows = await this.get<{ package_id: string }>('invoice_packages', `organization_id=eq.${encodeURIComponent(organizationId)}&active=eq.true&select=package_id&limit=10000`)
    return [...new Set(rows.map((r) => r.package_id))]
  }

  async releasePackageLinksByInvoice(invoiceId: string, releasedBy: string): Promise<void> {
    // Release all active links for this invoice (used on VOID).
    const now = new Date().toISOString()
    await this.patch(
      'invoice_packages',
      `invoice_id=eq.${encodeURIComponent(invoiceId)}&active=eq.true`,
      { active: false, released_at: now, released_by: releasedBy },
    )
  }

  async getActivePackageLink(packageId: string): Promise<{ invoiceId: string } | null> {
    const rows = await this.get<{ invoice_id: string }>(
      'invoice_packages',
      `package_id=eq.${encodeURIComponent(packageId)}&active=eq.true&select=invoice_id&limit=1`,
    )
    return rows[0] ? { invoiceId: rows[0].invoice_id } : null
  }

  async getActivePackageLinks(packageIds: string[]): Promise<Map<string, string>> {
    // uniq_active_package_invoice guarantees ≤1 active link per package, so the
    // map is package_id → the single active invoice.
    const map = new Map<string, string>()
    if (packageIds.length === 0) return map
    const ids = packageIds.map((id) => encodeURIComponent(id)).join(',')
    const rows = await this.get<{ package_id: string; invoice_id: string }>(
      'invoice_packages',
      `package_id=in.(${ids})&active=eq.true&select=package_id,invoice_id&limit=${packageIds.length}`,
    )
    for (const r of rows) map.set(r.package_id, r.invoice_id)
    return map
  }

  async packageInvoiceLinks(organizationId: string, packageIds: string[]): Promise<PackageInvoiceLink[]> {
    if (packageIds.length === 0) return []
    const ids = packageIds.map((id) => encodeURIComponent(id)).join(',')
    const rows = await this.get<{
      package_id: string
      invoice_id: string
      invoices?: { status?: string } | { status?: string }[] | null
    }>(
      'invoice_packages',
      `organization_id=eq.${encodeURIComponent(organizationId)}&package_id=in.(${ids})&active=eq.true` +
        `&select=package_id,invoice_id,invoices(status)&limit=${packageIds.length}`,
    )
    return rows.map((r) => {
      // A to-one embed can arrive as an object or a one-item array.
      const inv = Array.isArray(r.invoices) ? r.invoices[0] : r.invoices
      return { packageId: r.package_id, invoiceId: r.invoice_id, status: inv?.status ?? 'UNKNOWN' }
    })
  }

  async listActiveLinkedPackageIds(invoiceId: string): Promise<string[]> {
    const rows = await this.get<{ package_id: string }>(
      'invoice_packages',
      `invoice_id=eq.${encodeURIComponent(invoiceId)}&active=eq.true&select=package_id&limit=1000`,
    )
    return rows.map((r) => r.package_id)
  }

  async linkPackages(invoiceId: string, rows: Array<{ packageId: string; matchedOc: string | null }>, source: 'auto' | 'manual', by: string, organizationId: string): Promise<void> {
    if (rows.length === 0) return
    await this.post(
      'invoice_packages',
      rows.map((r) => ({ invoice_id: invoiceId, package_id: r.packageId, source, matched_oc: r.matchedOc, created_by: by, organization_id: organizationId })),
      { onConflict: 'invoice_id,package_id' },
    )
  }

  async insertPackageEvents(rows: Array<{ packageId: string; description: string; occurredAt: string }>): Promise<void> {
    if (rows.length === 0) return
    await this.post(
      'events',
      rows.map((r) => ({ package_id: r.packageId, occurred_at: r.occurredAt, office: null, description: r.description, status: null, source: 'panel' })),
    )
  }

  async insertAuditLog(row: { organizationId: string; actorEmail: string | null; action: string; entityType: string; entityId: string; metadata: unknown }): Promise<void> {
    await this.post('audit_logs', [{
      organization_id: row.organizationId,
      actor_id: null,
      actor_email: row.actorEmail,
      actor_type: 'system',
      action: row.action,
      entity_type: row.entityType,
      entity_id: row.entityId,
      metadata: row.metadata,
    }])
  }

  async getAgencyInfo(organizationId: string): Promise<{ name: string; logoUrl: string | null; ruc: string | null; address: string | null; phone: string | null; currency: Currency; exchangeRateNioPerUsd: number | null } | null> {
    const rows = await this.get<{ name: string; logo_url: string | null; ruc: string | null; address: string | null; phone: string | null; currency: Currency; exchange_rate_nio_per_usd: number | null }>(
      'agencies',
      `slug=eq.${encodeURIComponent(organizationId)}&select=name,logo_url,ruc,address,phone,currency,exchange_rate_nio_per_usd&limit=1`,
    )
    return rows[0]
      ? {
          name: rows[0].name,
          logoUrl: rows[0].logo_url,
          ruc: rows[0].ruc,
          address: rows[0].address,
          phone: rows[0].phone,
          currency: rows[0].currency,
          exchangeRateNioPerUsd: rows[0].exchange_rate_nio_per_usd,
        }
      : null
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────
export function getBillingRepo(env: CloudflareBindings): BillingRepository {
  const backend = resolveBackend(env)
  if (!backend) {
    throw new Error('Billing requires a DB backend (DB_API_URL or INSFORGE_API_URL).')
  }
  return new InsforgeBillingRepo(backend.url, backend.key, backend.kind)
}
