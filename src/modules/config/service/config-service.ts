// ============================================================================
// ConfigService — orchestrates branding, self-managed rates and the audit log.
// ============================================================================
// Every write is tenant-scoped: the organization comes from the session (never
// the payload); a non-admin caller can only touch their own agency's rate
// tables. Writes are audited in audit_logs (ADR-011) with the same actor and
// a request_id propagated from the route.

import type { FreightType } from '../../billing/domain/enums.js'
import { storageObjectUrl, type BackendConfig } from '../../../lib/backend.js'
import type { ConfigSession } from '../middleware/auth.js'
import type { AgencyInfo, AgencyInfoPatch, AuditFilter, ChargeConcept, PaymentCatalogItem, RateCard, RateCardEntryInput, RateTable, RateRow } from '../domain/types.js'
import type { ConfigRepository } from '../repo/config-repo.js'
import type { Row } from '../repo/config-repo.js'

export class ConfigService {
  constructor(private repo: ConfigRepository) {}

  /**
   * Branding is scoped server-side: every caller sees ONLY their own agency.
   * Even admins never see another agency's brand data — the panel shell needs
   * only the logged-in user's brand, and exposing other agencies' logo presence
   * leaks tenant info. Never returns storage keys (logo_key) — the panel only
   * needs the public URL.
   */
  async getBranding(session: ConfigSession) {
    return (await this.repo.listAgencies())
      .filter((a) => a.slug === session.agency)
      .map(stripStorageKey)
  }

  /**
   * Auditable writes are two round-trips (mutation, then audit insert). If the
   * audit insert fails, the mutation is already committed — we log and still
   * succeed, so the client never retries an already-applied mutation (which
   * would trip unique constraints or double-apply). The loss is a missing
   * audit row, not a corrupt write.
   */
  private async audit(entry: Parameters<ConfigRepository['insertAudit']>[0]): Promise<void> {
    try {
      await this.repo.insertAudit(entry)
    } catch (e) {
      console.error('audit insert failed:', e instanceof Error ? e.message : e, 'requestId:', entry.requestId)
    }
  }

  /**
   * Resolve the effective organization: an admin/billing caller may ask for
   * another agency (dashboard view); anyone else is pinned to their session
   * agency. The org is never trusted blindly — it is still validated against
   * the tenant of every row it touches.
   */
  resolveOrg(session: ConfigSession, requested?: string | null): string {
    if (requested && session.role !== 'admin' && session.role !== 'billing') {
      throw new Error('not authorized for this organization')
    }
    return requested ?? session.agency
  }

  async listRates(org: string): Promise<RateTable[]> {
    return this.repo.listRateTables(org)
  }

  async createRate(org: string, name: string, freightType: FreightType, session: ConfigSession, requestId: string): Promise<RateTable> {
    const table = await this.repo.createRateTable(org, name, freightType, session.userId)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_table.create',
      entityType: 'rate_table',
      entityId: table.id,
      requestId,
      metadata: { name, freight_type: freightType },
    })
    return table
  }

  async renameRate(org: string, id: string, name: string, session: ConfigSession, requestId: string): Promise<RateTable> {
    const table = await this.requireRateInOrg(org, id)
    await this.repo.updateRateTable(id, { name })
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_table.update',
      entityType: 'rate_table',
      entityId: id,
      requestId,
      metadata: { before: { name: table.name }, after: { name } },
    })
    return { ...table, name, updatedAt: new Date().toISOString() }
  }

  async deleteRate(org: string, id: string, session: ConfigSession, requestId: string): Promise<void> {
    await this.requireRateInOrg(org, id)
    await this.repo.deleteRateTable(id)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_table.delete',
      entityType: 'rate_table',
      entityId: id,
      requestId,
      metadata: {},
    })
  }

  async replaceRows(org: string, id: string, rows: RateRow[], session: ConfigSession, requestId: string): Promise<RateTable> {
    await this.requireRateInOrg(org, id)
    await this.repo.replaceRateRows(id, rows)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_rows.replace',
      entityType: 'rate_table',
      entityId: id,
      requestId,
      metadata: { tiers: rows.map((r) => r.tier), count: rows.length },
    })
    return (await this.repo.getRateTable(id)) ?? (await this.requireRateInOrg(org, id))
  }

  async assignClientDefault(org: string, clientId: string, rateTableId: string | null, session: ConfigSession, requestId: string): Promise<void> {
    if (rateTableId) {
      await this.requireRateInOrg(org, rateTableId)
    }
    await this.repo.setClientDefaultRate(clientId, rateTableId)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'client.default_rate.set',
      entityType: 'billing_client',
      entityId: clientId,
      requestId,
      metadata: { rate_table_id: rateTableId },
    })
  }

  async overridePackageRate(org: string, guia: string, rateTableId: string | null, session: ConfigSession, requestId: string): Promise<string> {
    const packageId = await this.repo.findPackageIdByToken(guia)
    if (!packageId) throw new Error('package not found')
    if (rateTableId) {
      await this.requireRateInOrg(org, rateTableId)
    }
    // `by` stores the actor id, never the email — the column is readable by
    // viewer through the panel's own select on packages (PII).
    await this.repo.setPackageRateOverride(packageId, rateTableId, session.userId)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'package.rate_override.set',
      entityType: 'package',
      entityId: packageId,
      requestId,
      metadata: { guia, rate_table_id: rateTableId },
    })
    return packageId
  }

  async listAudit(org: string, filter: AuditFilter) {
    return this.repo.listAudit(org, filter)
  }

  // ─── Rate cards v2 (plan -> version -> entries) ─────────────────────────────

  async listRateCards(org: string): Promise<RateCard[]> {
    return this.repo.listRateCards(org)
  }

  async createRateCard(org: string, name: string, priceModel: string, entries: RateCardEntryInput[], session: ConfigSession, requestId: string, isDefault = false): Promise<RateCard> {
    assertSimplePair(entries)
    // Fixed services are a flexible-pricing capability: gated server-side on the
    // agency flag. Weight stays universally available; volume stays under
    // construction (422 PRICE_MODEL_UNDER_CONSTRUCTION).
    if (priceModel === 'fixed') {
      await this.assertFlexiblePricing(org)
    } else if (priceModel !== 'weight') {
      throw new Error(`Price model "${priceModel}" is under construction.`)
    }
    // A new tariff is saved complete: an empty or zero table would bill $0 for
    // every package of its kind, so it is never created (the panel initializes
    // the four amounts at 0 and blocks the save until they are positive).
    if (entries.some((e) => !(e.price > 0) || !(e.cost > 0))) {
      throw new Error('La tabla de tarifas necesita precio y costo de Aéreo y Marítimo mayores a 0: la tabla está en cero.')
    }
    const card = await this.repo.createRateCard({ organizationId: org, name, priceModel, currency: 'USD', entries, by: session.userId, isDefault })
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_card.create',
      entityType: 'rate_card',
      entityId: card.id,
      requestId,
      metadata: { name, price_model: priceModel, is_default: isDefault, entries: entries.map((e) => ({ service_type: e.serviceType, name: e.name })) },
    })
    return card
  }

  /**
   * Mark one card as the org default for its pricing kind. The unique partial
   * index (organization_id, pricing_kind) makes two defaults impossible at the
   * DB level; the service also validates ownership and kind consistency.
   */
  async setRateCardDefault(org: string, id: string, session: ConfigSession, requestId: string): Promise<RateCard> {
    const card = await this.requireRateCardInOrg(org, id)
    if (card.pricingKind !== 'weight') await this.assertFlexiblePricing(org)
    if (!card.active) throw new Error('rate card not found')
    this.assertCardHasPrices(card.currentVersion.entries)
    await this.repo.setDefaultRateCard(org, id, card.pricingKind)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_card.default.set',
      entityType: 'rate_card',
      entityId: id,
      requestId,
      metadata: { pricing_kind: card.pricingKind, name: card.name },
    })
    return (await this.repo.getRateCard(id))!
  }

  async renameRateCard(org: string, id: string, name: string, session: ConfigSession, requestId: string): Promise<RateCard> {
    const card = await this.requireRateCardInOrg(org, id)
    await this.repo.updateRateCard(id, { name })
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_card.update',
      entityType: 'rate_card',
      entityId: id,
      requestId,
      metadata: { before: { name: card.name }, after: { name } },
    })
    return (await this.repo.getRateCard(id))!
  }

  async deleteRateCard(org: string, id: string, session: ConfigSession, requestId: string): Promise<void> {
    await this.requireRateCardInOrg(org, id)
    await this.repo.deleteRateCard(id)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_card.delete',
      entityType: 'rate_card',
      entityId: id,
      requestId,
      metadata: {},
    })
  }

  async replaceCardEntries(org: string, id: string, entries: RateCardEntryInput[], session: ConfigSession, requestId: string): Promise<RateCard> {
    const card = await this.requireRateCardInOrg(org, id)
    assertSimplePair(entries)
    // Zero is never a valid tariff: a non-default card can still be assigned to a
    // client, so a zeroed price would bill $0 there too.
    this.assertCardHasPrices(entries)
    await this.repo.replaceCardEntries(id, entries)
    await this.audit({
      organizationId: org,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'rate_card.entries.replace',
      entityType: 'rate_card',
      entityId: id,
      requestId,
      metadata: { entries: entries.map((e) => ({ service_type: e.serviceType, name: e.name, price: e.price, cost: e.cost })) },
    })
    return (await this.repo.getRateCard(id))!
  }

  /** Tenant check: the card must exist AND belong to the caller's org. */
  private async requireRateCardInOrg(org: string, id: string): Promise<RateCard> {
    const card = await this.repo.getRateCard(id)
    if (!card) throw new Error('rate card not found')
    if (card.organizationId !== org) {
      throw new Error('not authorized for this organization')
    }
    return card
  }

  // ─── Agency info (Config > Información) ──────────────────────────────────────

  /** Like branding, the profile is self-scoped: even admins only read their own. */
  async getInfo(session: ConfigSession): Promise<AgencyInfo> {
    const info = await this.repo.getAgencyInfo(session.agency)
    if (!info) throw new Error('agency not found')
    return info
  }

  async updateInfo(session: ConfigSession, patch: AgencyInfoPatch, requestId: string): Promise<AgencyInfo> {
    const before = await this.repo.getAgencyInfo(session.agency)
    if (!before) throw new Error('agency not found')
    const row: Row = {}
    // Agency name may change once per month. First change always allowed;
    // subsequent changes within 30 days of the last one are rejected.
    if (patch.name !== undefined) {
      const name = patch.name.trim()
      if (name && name !== before.name) {
        const last = before.nameLastUpdated ? new Date(before.nameLastUpdated).getTime() : null
        if (last != null && Date.now() - last < 30 * 24 * 3600 * 1000) {
          throw new Error('agency name can only be changed once per month')
        }
        row.name = name
        row.name_last_updated = new Date().toISOString()
      }
    }
    if (patch.ruc !== undefined) row.ruc = patch.ruc?.trim() || null
    if (patch.address !== undefined) row.address = patch.address?.trim() || null
    if (patch.phone !== undefined) row.phone = patch.phone?.trim() || null
    if (patch.currency !== undefined) row.currency = patch.currency
    if (patch.exchangeRateNioPerUsd !== undefined) {
      row.exchange_rate_nio_per_usd = patch.exchangeRateNioPerUsd
      row.exchange_rate_source = 'manual'
      row.exchange_rate_updated_at = new Date().toISOString()
    }
    await this.repo.updateAgency(session.agency, row)
    await this.audit({
      organizationId: session.agency,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'agency.info.update',
      entityType: 'agency',
      entityId: session.agency,
      requestId,
      metadata: {
        before: {
          name: before.name,
          ruc: before.ruc,
          address: before.address,
          phone: before.phone,
          currency: before.currency,
          exchangeRateNioPerUsd: before.exchangeRateNioPerUsd,
        },
        after: {
          name: row.name ?? before.name,
          ruc: row.ruc ?? before.ruc,
          address: row.address ?? before.address,
          phone: row.phone ?? before.phone,
          currency: row.currency ?? before.currency,
          exchangeRateNioPerUsd: row.exchange_rate_nio_per_usd ?? before.exchangeRateNioPerUsd,
        },
      },
    })
    return this.repo.getAgencyInfo(session.agency) as Promise<AgencyInfo>
  }

  // ─── Feature flags (flexible pricing pilot) ──────────────────────────────────

  /**
   * Whether flexible pricing is switched on for the caller's agency. Always
   * resolved from the SESSION agency — never from a query param — so the flag
   * cannot be spoofed by the client. The flag is a kill-switch; the security
   * boundary is RLS + this server-side gate.
   */
  async isFlexiblePricingEnabled(organizationId: string): Promise<boolean> {
    return this.repo.getFlexiblePricingFlag(organizationId)
  }

  /** Gate for every flexible-pricing route: throws unless the agency is opted in. */
  async assertFlexiblePricing(organizationId: string): Promise<void> {
    if (!(await this.isFlexiblePricingEnabled(organizationId))) {
      throw new Error('Flexible pricing is not enabled for this agency.')
    }
  }

  /**
   * Default tariff sanity: every service entry must carry a price > 0. A card
   * created empty (the normal "create then fill" flow) is fine as a draft, but
   * making it the default would price its packages at $0 without any warning.
   */
  private assertCardHasPrices(entries: Array<{ price: number; cost: number }>): void {
    if (entries.length === 0 || entries.some((e) => !(e.price > 0) || !(e.cost > 0))) {
      throw new Error('La tabla de tarifas necesita precio y costo de Aéreo y Marítimo mayores a 0: la tabla está en cero.')
    }
  }

  // ─── Payment catalogs (Config > Pagos) ───────────────────────────────────────

  async listPaymentCatalogs(org: string): Promise<{ methods: PaymentCatalogItem[]; banks: PaymentCatalogItem[] }> {
    const [methods, banks] = await Promise.all([this.repo.listPaymentMethods(org), this.repo.listPaymentBanks(org)])
    return { methods, banks }
  }

  async createPaymentMethod(org: string, name: string, session: ConfigSession, requestId: string): Promise<PaymentCatalogItem> {
    const created = await this.repo.createPaymentMethod(org, name)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_method.create', entityType: 'payment_method', entityId: created.id, requestId, metadata: { name } })
    return created
  }

  async updatePaymentMethod(org: string, id: string, patch: { name?: string; active?: boolean }, session: ConfigSession, requestId: string): Promise<void> {
    await this.repo.updatePaymentMethod(org, id, patch)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_method.update', entityType: 'payment_method', entityId: id, requestId, metadata: patch })
  }

  async deletePaymentMethod(org: string, id: string, session: ConfigSession, requestId: string): Promise<void> {
    await this.repo.deletePaymentMethod(org, id)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_method.delete', entityType: 'payment_method', entityId: id, requestId, metadata: {} })
  }

  async createPaymentBank(org: string, name: string, session: ConfigSession, requestId: string): Promise<PaymentCatalogItem> {
    const created = await this.repo.createPaymentBank(org, name)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_bank.create', entityType: 'payment_bank', entityId: created.id, requestId, metadata: { name } })
    return created
  }

  async updatePaymentBank(org: string, id: string, patch: { name?: string; active?: boolean }, session: ConfigSession, requestId: string): Promise<void> {
    await this.repo.updatePaymentBank(org, id, patch)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_bank.update', entityType: 'payment_bank', entityId: id, requestId, metadata: patch })
  }

  async deletePaymentBank(org: string, id: string, session: ConfigSession, requestId: string): Promise<void> {
    await this.repo.deletePaymentBank(org, id)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'payment_bank.delete', entityType: 'payment_bank', entityId: id, requestId, metadata: {} })
  }

  // ─── Charge concepts (Config > Conceptos) ────────────────────────────────────

  async listChargeConcepts(org: string): Promise<ChargeConcept[]> {
    return this.repo.listChargeConcepts(org)
  }

  async createChargeConcept(org: string, name: string, suggestedPrice: number | null, session: ConfigSession, requestId: string): Promise<ChargeConcept> {
    const created = await this.repo.createChargeConcept(org, name, suggestedPrice)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'charge_concept.create', entityType: 'charge_concept', entityId: created.id, requestId, metadata: { name, suggestedPrice } })
    return created
  }

  async updateChargeConcept(org: string, id: string, patch: { name?: string; active?: boolean; suggestedPrice?: number | null }, session: ConfigSession, requestId: string): Promise<void> {
    await this.repo.updateChargeConcept(org, id, patch)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'charge_concept.update', entityType: 'charge_concept', entityId: id, requestId, metadata: patch })
  }

  async deleteChargeConcept(org: string, id: string, session: ConfigSession, requestId: string): Promise<void> {
    if (await this.repo.isConceptInUse(id)) {
      throw new Error('charge concept is in use and cannot be deleted')
    }
    await this.repo.deleteChargeConcept(org, id)
    await this.audit({ organizationId: org, actorId: session.userId, actorEmail: session.email, actorType: 'user', action: 'charge_concept.delete', entityType: 'charge_concept', entityId: id, requestId, metadata: {} })
  }

  /**
   * Update an agency's logo. The client sends only the storage object key; the
   * public URL is derived server-side from the configured backend so branding
   * can never point at an arbitrary host. Tenant-scoped: only admin may touch
   * another agency; billing/staff are pinned to their own. 404 if the agency
   * (or the key's bucket prefix) does not exist.
   */
  async updateBranding(
    session: ConfigSession,
    slug: string,
    logoKey: string | null,
    requestId: string,
    backend: BackendConfig,
  ) {
    if (session.role !== 'admin' && slug !== session.agency) {
      throw new Error('not authorized for this organization')
    }
    const agencies = await this.repo.listAgencies()
    if (!agencies.some((a) => a.slug === slug)) {
      throw new Error('agency not found')
    }
    const logoUrl = logoKey === null ? null : storageObjectUrl(backend.kind, backend.url, logoKey)
    await this.repo.updateAgency(slug, { logo_url: logoUrl, logo_key: logoKey })
    await this.audit({
      organizationId: slug,
      actorId: session.userId,
      actorEmail: session.email,
      actorType: 'user',
      action: 'branding.update',
      entityType: 'agency',
      entityId: slug,
      requestId,
      metadata: { logo_key: logoKey },
    })
    return { slug, logoUrl }
  }

  /** Tenant check: the table must exist AND belong to the caller's org. */
  private async requireRateInOrg(org: string, id: string): Promise<RateTable> {
    const table = await this.repo.getRateTable(id)
    if (!table) throw new Error('rate table not found')
    if (table.organizationId !== org) {
      throw new Error('not authorized for this organization')
    }
    return table
  }
}


function stripStorageKey(a: { slug: string; name: string; logoUrl: string | null; logoKey: string | null; updatedAt: string }) {
  return { slug: a.slug, name: a.name, logoUrl: a.logoUrl, updatedAt: a.updatedAt }
}

// ─── Rate card validation helpers ────────────────────────────────────────────

/** simple_pair: exactly two entries, one AIR and one MAR, with valid money fields. */
function assertSimplePair(entries: RateCardEntryInput[]): void {
  if (!Array.isArray(entries) || entries.length !== 2) {
    throw new Error('a rate card needs exactly two prices: one Aéreo and one Marítimo')
  }
  const services = new Set(entries.map((e) => e.serviceType))
  if (!services.has('AIR') || !services.has('MAR')) {
    throw new Error('a rate card needs one Aéreo and one Marítimo price')
  }
  for (const e of entries) {
    if (!e.name || !e.name.trim()) throw new Error('price name is required')
    if (typeof e.price !== 'number' || !Number.isFinite(e.price) || e.price < 0) throw new Error('price must be a nonnegative number')
    if (typeof e.cost !== 'number' || !Number.isFinite(e.cost) || e.cost < 0) throw new Error('cost must be a nonnegative number')
  }
}
