// ============================================================================
// Billing router — mounted at /api/billing in src/index.ts.
// ============================================================================
// Every route is gated by billingAuth(...). Stage 0 ships only /health (proves the
// auth path end-to-end). Catalog/quote (Stage 1), invoices CRUD + payments +
// close-month (Stage 3) are added under this same router.

import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { Res } from '../../../lib/response.js'
import { CatalogService } from '../catalog/catalog.js'
import { margin, round2 } from '../domain/calc.js'
import { CURRENCIES, FREIGHT_TYPES, INVOICE_STATUSES } from '../domain/enums.js'
import { billingAuth, billingAuthAny, type BillingEnv } from '../middleware/auth.js'
import { getBillingRepo } from '../repo/billing-repo.js'
import { getConfigRepo } from '../../config/repo/config-repo.js'
import { getCustomerRepo } from '../../customer/repo/customer-repo.js'
import { BillingService } from '../service/billing-service.js'
import { resolvePackageCard, buildFixedPackageSnapshot } from '../pricing/pricing.js'
import { BillingError } from '../domain/errors.js'

/** Map a service error to an HTTP status by its message (messages are Spanish). */
function fail(c: Parameters<typeof Res.err>[0], e: unknown) {
  // Typed errors first: their code + status are the contract; the regex below
  // only serves legacy throws (rewording one would otherwise drop it to a 500).
  if (e instanceof BillingError) return Res.err(c, e.code, e.message, e.status)
  const msg = e instanceof Error ? e.message : 'Error inesperado.'
  if (/ya está facturado/i.test(msg)) return Res.err(c, 'PACKAGE_ALREADY_INVOICED', msg, 409)
  if (/no existe en tu agencia|no encontrada/i.test(msg)) return Res.err(c, 'NOT_FOUND', msg, 404)
  if (/anulada|al menos una|no está disponible|ya está cerrada|ya fue cerrada|cierra la factura|vínculos de paquetes están congelados|no está[n]? facturable[s]?|pertenece a otro cliente|pertenecen a clientes distintos|mezclar paquetes|no tiene cliente asignado|no tienen cliente asignado|no hay paquetes|demasiados|varios clientes|edición está bloqueada|no se puede editar|desactivado|cargos adicionales|no tiene peso|no tiene tipo de servicio/i.test(msg)) return Res.err(c, 'INVALID_REQUEST', msg, 422)
  return Res.err(c, 'BILLING_ERROR', msg, 500)
}

const billing = new Hono<BillingEnv>()

/** GET /api/billing/linked-packages — org-scoped package IDs with at least one invoice link.
 *  Registered before the global billingAuth gate so the viewer role (reports:read only) can
 *  reach it; invoices:read also opens it because the Reports filter is used by admins too. */
billing.get('/linked-packages', billingAuthAny(['reports:read', 'invoices:read']), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  return Res.ok(c, { ids: await svc.linkedPackageIds(c.get('billingSession').agency) })
})

/** GET /api/billing/invoice-links?ids=a,b,c — active invoice + status per package.
 *  Same gate as linked-packages: the package list draws the paid icon from here and
 *  the reports filter reads it too. Requiring only reports:read left admins (who
 *  have invoices:read but not reports:read) with 403 and an orange icon forever. */
billing.get('/invoice-links', billingAuthAny(['reports:read', 'invoices:read']), async (c) => {
  // IDs land inside an `in.(...)` PostgREST filter: accept UUIDs only.
  const ids = (c.req.query('ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
    .slice(0, 200)
  const svc = new BillingService(getBillingRepo(c.env))
  return Res.ok(c, { links: ids.length ? await svc.packageInvoiceLinks(c.get('billingSession').agency, ids) : [] })
})

// Read access gates the whole surface; write routes additionally re-check
// 'invoices:write' at the route level (Stage 3).
billing.use('*', billingAuth('invoices:read'))

/**
 * GET /api/billing/health
 * Authenticated liveness check. Returns 200 only for an active staff member with
 * billing read access; 401 for anon/invalid token, 403 for a non-billing role.
 * Echoes the caller's role/name so the panel can confirm the session wired up.
 */
billing.get('/health', (c) => {
  const s = c.get('billingSession')
  return Res.ok(c, {
    module: 'billing',
    status: 'operational',
    version: '0.1.0',
    user: { role: s.role, name: s.name, email: s.email },
    timestamp: new Date().toISOString(),
  })
})

/**
 * GET /api/billing/catalog
 * The full pricing catalog (AIR/MAR + tiers + cost). Feeds the panel's tier dropdown
 * and lets the UI show the live rate. `null` madres price = tier not offered.
 */
billing.get('/catalog', async (c) => {
  const svc = new CatalogService(getBillingRepo(c.env))
  return Res.ok(c, await svc.entries())
})

/**
 * GET /api/billing/quote?freightType=AIR&tier=REGULAR&lbs=3.2
 * Org-aware price for a would-be line: the session agency's rate tables (client
 * default first, legacy catalog fallback), then total / freight cost / profit /
 * margin. 404 if no source prices that tier for the freight.
 */
billing.get(
  '/quote',
  zValidator(
    'query',
    z.object({
      freightType: z.enum(FREIGHT_TYPES),
      tier: z.string().min(1),
      lbs: z.coerce.number().positive(),
    }),
    (result, c) => {
      if (!result.success) return Res.err(c, 'INVALID_QUERY', 'freightType, tier and a positive lbs are required.', 422)
    },
  ),
  async (c) => {
    const { freightType, tier, lbs } = c.req.valid('query')
    const svc = new CatalogService(getBillingRepo(c.env))
    const q = await svc.quoteOrg(c.get('billingSession').agency, freightType, tier, lbs)
    if (!q) return Res.err(c, 'TIER_NOT_OFFERED', `Tier ${tier} is not offered for ${freightType}.`, 404)
    return Res.ok(c, { ...q, margin: margin(q.total, q.profit) })
  },
)

/**
 * GET /api/billing/pricing-preview — what the create-package form shows.
 * Resolves the rate card with the SAME order as create_package (explicit pick →
 * client assignment → org default) for the requested pricing kind:
 *   * fixed  → the flat per-guía snapshot (quantity is always 1).
 *   * weight → the resolved price per lb times the weight being created.
 * Provider cost / profit are included ONLY for admin|billing — staff and
 * viewers never see internal costs (plan requirement).
 */
billing.get(
  '/pricing-preview',
  zValidator(
    'query',
    z.object({
      serviceType: z.string().min(1),
      pricingKind: z.enum(['weight', 'fixed']).optional(),
      clientId: z.string().min(1).optional(),
      rateCardId: z.string().min(1).optional(),
      pieces: z.coerce.number().int().positive().optional(),
      weightLb: z.coerce.number().nonnegative().optional(),
    }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_QUERY', 'serviceType is required; pricingKind/clientId/rateCardId/pieces/weightLb optional.', 422)
    },
  ),
  async (c) => {
    const session = c.get('billingSession')
    const org = session.agency
    const { serviceType, pricingKind, clientId, rateCardId, pieces, weightLb } = c.req.valid('query')
    const kind = pricingKind ?? 'fixed'
    const mode = serviceType === 'aereo' ? 'AIR' : serviceType === 'maritimo' ? 'MAR' : null
    if (!mode) return Res.err(c, 'INVALID_QUERY', 'serviceType must be aereo or maritimo.', 422)
    // Weight pricing needs the weight itself: without it the preview would be a
    // meaningless $0 and the operator would create the package blind.
    if (kind === 'weight' && !(weightLb != null && weightLb > 0)) {
      return Res.err(c, 'INVALID_QUERY', 'El peso (lb) es obligatorio para calcular el cobro por peso.', 422)
    }

    const configRepo = getConfigRepo(c.env)
    const customerRepo = getCustomerRepo(c.env)
    const flag = await configRepo.getFlexiblePricingFlag(org)
    if (!flag) return Res.err(c, 'FEATURE_NOT_ENABLED', 'El precio flexible no está habilitado para esta agencia.', 403)

    const cards = await configRepo.listRateCards(org)
    const asCards = cards.map((card) => ({
      id: card.id,
      name: card.name,
      priceModel: card.currentVersion.priceModel,
      currency: card.currentVersion.currency,
      versionId: card.currentVersion.id,
      pricingKind: card.pricingKind,
      isDefault: card.isDefault,
      active: card.active,
      entries: card.currentVersion.entries.map((e) => ({ id: e.id, serviceType: e.serviceType, name: e.name, unit: e.unit, price: e.price, cost: e.cost })),
    }))
    const clientAssignments = clientId
      ? (await customerRepo.listRateAssignments(org, clientId)).map((a) => ({ rateCardId: a.rateCardId, pricingKind: a.pricingKind, transportMode: a.transportMode, active: true }))
      : []
    // A client's profile default (billing_clients.default_rate_card_id) is the
    // fallback weight tariff when no explicit per-kind assignment exists. The
    // assignment list is checked first (same order as bulk preview/link).
    if (clientId && kind === 'weight') {
      const client = await customerRepo.get(clientId, org)
      const profileDefault = client?.defaultRateCardId ?? null
      if (profileDefault) {
        clientAssignments.push({ rateCardId: profileDefault, pricingKind: 'weight', transportMode: null, active: true })
      }
    }
    const card = resolvePackageCard(asCards, {
      pricingKind: kind,
      transportMode: mode,
      explicitCardId: rateCardId ?? null,
      clientAssignments,
      orgDefaultCardId: asCards.find((c) => c.isDefault && (c.pricingKind ?? 'weight') === kind)?.id ?? null,
    })
    const isFinance = session.role === 'admin' || session.role === 'billing'

    if (kind === 'fixed') {
      const snapshot = card ? buildFixedPackageSnapshot(card, mode) : null
      if (!card || !snapshot) return Res.err(c, 'NO_RATE_CONFIGURED', 'No hay servicio fijo configurado para este tipo de cobro.', 404)
      return Res.ok(c, {
        cardName: card.name,
        pricingKind: 'fixed',
        customerCharge: snapshot.customerCharge,
        customerUnit: snapshot.customerUnit,
        currency: snapshot.currency,
        // Fixed rule: one guía = one charge; pieces never multiply it.
        quantity: 1,
        ...(isFinance ? { providerCost: snapshot.providerCost, grossProfit: round2(snapshot.customerCharge - snapshot.providerCost) } : {}),
        inputs: { pieces: pieces ?? null, weightLb: weightLb ?? null },
      })
    }

    // Weight: same entry the invoice quote would use (price/cost per lb), scaled
    // by the weight being created. Never a fixed entry: resolvePackageCard
    // filtered the cards by kind already.
    const entry = card?.entries.find((e) => e.serviceType === mode && e.price != null)
    if (!card || !entry) return Res.err(c, 'NO_RATE_CONFIGURED', 'No hay tarifa por peso configurada para este tipo de cobro.', 404)
    const quantity = round2(weightLb as number)
    const customerCharge = round2(entry.price * quantity)
    const providerCost = round2((entry.cost ?? 0) * quantity)
    return Res.ok(c, {
      cardName: card.name,
      pricingKind: 'weight',
      customerRate: entry.price,
      customerCharge,
      customerUnit: entry.unit || 'lb',
      currency: card.currency,
      quantity,
      ...(isFinance ? { providerCost, grossProfit: round2(customerCharge - providerCost) } : {}),
      inputs: { pieces: pieces ?? null, weightLb: quantity },
    })
  },
)

/** POST /api/billing/packages/:id/weight-snapshot — stamp the tariff used at
 *  package creation (weight). Server resolves it; the panel only triggers it. */
billing.post('/packages/:id/weight-snapshot', billingAuth('invoices:write'), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  try {
    return Res.ok(c, await svc.stampWeightSnapshot(c.req.param('id'), c.get('billingSession').email ?? 'panel', c.get('billingSession').agency))
  } catch (e) {
    return fail(c, e)
  }
})

// ─── Invoices ─────────────────────────────────────────────────────────────────
/** GET /api/billing/invoices — filtered, paginated list (mirrors the packages list). */
billing.get(
  '/invoices',
  zValidator(
    'query',
    z.object({
      status: z.enum(INVOICE_STATUSES).optional(),
      freightType: z.enum(FREIGHT_TYPES).optional(),
      fiscalYear: z.coerce.number().int().optional(),
      clientId: z.string().optional(),
      search: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      page: z.coerce.number().int().positive().optional(),
      pageSize: z.coerce.number().int().positive().max(1000).optional(),
      // Header sorting: one whitelisted column at a time. `ascending` is a
      // string enum on purpose — z.coerce.boolean("false") is true.
      sort: z.enum(['invoice_number', 'client', 'date', 'status', 'total']).optional(),
      ascending: z.enum(['true', 'false']).optional(),
    }),
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    const query = c.req.valid('query')
    return Res.ok(c, await svc.list({
      ...query,
      ascending: query.ascending === undefined ? undefined : query.ascending === 'true',
      organizationId: c.get('billingSession').agency,
    }))
  },
)

/** GET /api/billing/invoices/:id — full invoice (header + lines + payments + packages). */
billing.get('/invoices/:id', async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  const view = await svc.get(c.req.param('id'), c.get('billingSession').agency)
  if (!view) return Res.err(c, 'NOT_FOUND', 'Invoice not found.', 404)
  return Res.ok(c, view)
})

/** GET /api/billing/invoices/:id/events — linear action history (org-scoped). */
billing.get('/invoices/:id/events', async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  return Res.ok(c, { events: await svc.events(c.req.param('id'), c.get('billingSession').agency) })
})

/**
 * GET /api/billing/clients/:clientId/unbilled-packages
 * Org-scoped list of a client's packages (eligible + ineligible with reasons)
 * for the guided new-invoice flow (select client → pick unbilled guides).
 * Requires invoices:write like the create flow it feeds.
 */
billing.get('/clients/:clientId/unbilled-packages', billingAuth('invoices:write'), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  const session = c.get('billingSession')
  const includeCosts = session.role === 'admin' || session.role === 'billing'
  const result = await svc.listUnbilledPackagesForClient(c.req.param('clientId'), session.agency, includeCosts)
  return Res.ok(c, result)
})

const LINE_SCHEMA = z.object({
  freightType: z.enum(FREIGHT_TYPES),
  tier: z.string().min(1),
  quantityLbs: z.number().positive(),
  description: z.string().nullish(),
  rateTableId: z.string().uuid().nullish(),
  packageId: z.string().uuid().nullish(),
})

const OTHER_LINE_SCHEMA = z.object({
  conceptId: z.string().uuid().nullish(),
  description: z.string().max(200).nullish(),
  amount: z.number().positive(),
})

/** Issue dates are business calendar days (YYYY-MM-DD), never free-form strings.
 *  The default is derived server-side in the agency's timezone; an explicit value
 *  (the panel's date picker) wins. */
const ISSUE_DATE_SCHEMA = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'issueDate must be a YYYY-MM-DD calendar date')

/** PATCH /api/billing/invoices/:id — edit an open DRAFT invoice (lines, observations, issueDate). */
billing.patch(
  '/invoices/:id',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({
      issueDate: ISSUE_DATE_SCHEMA.nullish(),
      observations: z.string().max(1000).nullish(),
      lines: z.array(LINE_SCHEMA).min(1).optional(),
      otherLines: z.array(OTHER_LINE_SCHEMA).max(20).optional(),
    }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'At least one field (issueDate, observations, lines, otherLines) is required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const view = await svc.updateInvoice(c.req.param('id'), c.req.valid('json'), c.get('billingSession').email ?? 'panel', c.get('billingSession').agency)
      return Res.ok(c, view)
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices — create (prices from catalog, assigns the year sequence). */
billing.post(
  '/invoices',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({
      clientName: z.string().min(1),
      // Optional explicit client: the panel sends the package's assigned client
      // so the invoice prices with that client's default rate.
      clientId: z.string().uuid().nullish(),
      issueDate: ISSUE_DATE_SCHEMA.optional(),
      address: z.string().nullish(),
      specialPrice: z.boolean().optional(),
      observations: z.string().nullish(),
      // Money state is derived from payments, never asserted at creation:
      // PARTIAL/PAID here would fabricate a closed zero-balance invoice.
      status: z.enum(['DRAFT', 'ISSUED']).optional(),
      lines: z.array(LINE_SCHEMA).min(1),
      otherLines: z.array(OTHER_LINE_SCHEMA).max(20).optional(),
      packageIds: z.array(z.string()).optional(),
    }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'clientName and at least one valid line are required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const view = await svc.createInvoice(c.req.valid('json'), c.get('billingSession').email ?? 'panel', c.get('billingSession').agency)
      return Res.ok(c, view, undefined, 201)
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices/:id/payments — record a payment, recompute status. */
billing.post(
  '/invoices/:id/payments',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({
      method: z.string().min(1).max(40),
      bank: z.string().max(40).nullish(),
      currency: z.enum(CURRENCIES),
      amount: z.number().positive(),
      fxRate: z.number().positive().nullish(),
      paidAt: z.string().optional(),
      reference: z.string().max(120).nullish(),
      comments: z.string().max(500).nullish(),
    }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'method, currency and a positive amount are required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    const agency = c.get('billingSession').agency
    const input = c.req.valid('json')
    // Dynamic catalogs: the method (and bank, when given) must be active for the
    // caller's agency. Skipped when the agency removed its whole catalog — an
    // empty catalog never bricks payments.
    try {
      const cfgRepo = getConfigRepo(c.env)
      const [methods, banks] = await Promise.all([cfgRepo.listPaymentMethods(agency), cfgRepo.listPaymentBanks(agency)])
      if (methods.length > 0 && !methods.some((m) => m.active && m.name === input.method)) {
        return Res.err(c, 'INVALID_REQUEST', `El método de pago "${input.method}" no está disponible para esta agencia.`, 422)
      }
      if (input.bank && banks.length > 0 && !banks.some((b) => b.active && b.name === input.bank)) {
        return Res.err(c, 'INVALID_REQUEST', `El banco "${input.bank}" no está disponible para esta agencia.`, 422)
      }
      return Res.ok(c, await svc.applyPayment(c.req.param('id'), input, agency, c.get('billingSession').email ?? 'panel'))
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices/:id/void — mark VOID (terminal). */
billing.post(
  '/invoices/:id/void',
  billingAuth('invoices:write'),
  zValidator('json', z.object({ reason: z.string().optional() }).optional()),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const body = c.req.valid('json')
      return Res.ok(c, await svc.voidInvoice(c.req.param('id'), body?.reason, c.get('billingSession').agency))
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices/:id/archive — soft delete: hides the invoice from
 *  lists/detail/receipt/reports (deleted_at) and releases its active package
 *  links so the packages are re-invoiced. An archived invoice 404s on every
 *  other mutation. */
billing.post(
  '/invoices/:id/archive',
  billingAuth('invoices:write'),
  zValidator('json', z.object({ reason: z.string().max(500).optional() }).optional()),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const body = c.req.valid('json')
      await svc.archiveInvoice(c.req.param('id'), body?.reason ?? null, c.get('billingSession').agency, c.get('billingSession').email ?? 'panel')
      return Res.ok(c, { id: c.req.param('id'), archived: true })
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices/:id/close — financial lock: freezes lines/links and
 * enables payment registration. One-way; a closed invoice only takes payments or VOID. */
billing.post('/invoices/:id/close', billingAuth('invoices:write'), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  try {
    return Res.ok(c, await svc.closeInvoice(c.req.param('id'), c.get('billingSession').agency, c.get('billingSession').email ?? 'panel'))
  } catch (e) {
    return fail(c, e)
  }
})

/** POST /api/billing/invoices/:id/share — get/create the public receipt link. */
billing.post('/invoices/:id/share', billingAuth('invoices:write'), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  try {
    const token = await svc.shareInvoice(c.req.param('id'), c.get('billingSession').agency)
    const origin = new URL(c.req.url).origin
    return Res.ok(c, { token, url: `${origin}/billing/r/${token}` })
  } catch (e) {
    return fail(c, e)
  }
})

/** POST /api/billing/invoices/:id/packages — manually link a package by id or guía. */
billing.post(
  '/invoices/:id/packages',
  billingAuth('invoices:write'),
  zValidator('json', z.object({ packageId: z.string().optional(), guia: z.string().optional() }), (r, c) => {
    if (!r.success) return Res.err(c, 'INVALID_BODY', 'packageId or guia is required.', 422)
  }),
  async (c) => {
    const repo = getBillingRepo(c.env)
    const svc = new BillingService(repo)
    const { packageId, guia } = c.req.valid('json')
    try {
      let pkgId = packageId ?? null
      if (!pkgId && guia) pkgId = await repo.findPackageIdByToken(guia, c.get('billingSession').agency)
      if (!pkgId) return Res.err(c, 'PACKAGE_NOT_FOUND', 'No package matched the given id/guía.', 404)
      return Res.ok(c, await svc.linkPackage(c.req.param('id'), pkgId, c.get('billingSession').email ?? 'panel', c.get('billingSession').agency))
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** DELETE /api/billing/invoices/:id/packages/:packageId — remove a manual/auto link. */
billing.delete('/invoices/:id/packages/:packageId', billingAuth('invoices:write'), async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  try {
    return Res.ok(c, await svc.unlinkPackage(c.req.param('id'), c.req.param('packageId'), c.get('billingSession').agency))
  } catch (e) {
    return fail(c, e)
  }
})

/** GET /api/billing/reports?year=2026 — monthly + by-freight revenue/profit for charts. */
billing.get(
  '/reports',
  zValidator('query', z.object({ year: z.coerce.number().int() }), (r, c) => {
    if (!r.success) return Res.err(c, 'INVALID_QUERY', 'year is required.', 422)
  }),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    return Res.ok(c, await svc.yearReport(c.req.valid('query').year, c.get('billingSession').agency))
  },
)

/** GET /api/billing/summary?from=&to= — aggregated totals for an arbitrary date range. */
billing.get(
  '/summary',
  zValidator(
    'query',
    z.object({ from: z.string(), to: z.string() }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_QUERY', 'from and to (YYYY-MM-DD) are required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    const { from, to } = c.req.valid('query')
    return Res.ok(c, await svc.summary(from, to, c.get('billingSession').agency))
  },
)

/** GET /api/billing/exceptions — data-quality queue (off-catalog, quarantined pay, orphans). */
billing.get('/exceptions', async (c) => {
  const svc = new BillingService(getBillingRepo(c.env))
  // Tenant scope: without this, every agency sees every other agency's queue.
  return Res.ok(c, await svc.exceptions(c.get('billingSession').agency))
})

/** GET /api/billing/close-month?year=2026&month=6 — monthly aggregation (replaces TOTAL JUNIO). */
billing.get(
  '/close-month',
  zValidator('query', z.object({ year: z.coerce.number().int(), month: z.coerce.number().int().min(1).max(12) }), (r, c) => {
    if (!r.success) return Res.err(c, 'INVALID_QUERY', 'year and month (1-12) are required.', 422)
  }),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    const { year, month } = c.req.valid('query')
    return Res.ok(c, await svc.closeMonth(year, month, c.get('billingSession').agency))
  },
)

// ─── Bulk invoicing (from Paquetería) ─────────────────────────────────────────

/** POST /api/billing/invoices/bulk/eligibility — pre-validate a selection without creating anything.
 *  Returns per-package eligibility reasons so the UI can show which packages block the action. */
billing.post(
  '/invoices/bulk/eligibility',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({ packageIds: z.array(z.string().min(1)).min(1).max(100) }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'packageIds (1-100) is required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    const result = await svc.checkBulkEligibility(c.req.valid('json').packageIds, c.get('billingSession').agency)
    return Res.ok(c, result)
  },
)

/** POST /api/billing/invoices/bulk/preview — validate + price a batch of packages. */
billing.post(
  '/invoices/bulk/preview',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({ packageIds: z.array(z.string().min(1)).min(1).max(100) }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'packageIds (1-100) is required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const preview = await svc.previewBulkPackages(c.req.valid('json').packageIds, c.get('billingSession').agency)
      return Res.ok(c, preview)
    } catch (e) {
      return fail(c, e)
    }
  },
)

/** POST /api/billing/invoices/bulk/create — create a DRAFT invoice from selected packages. */
billing.post(
  '/invoices/bulk/create',
  billingAuth('invoices:write'),
  zValidator(
    'json',
    z.object({
      packageIds: z.array(z.string().min(1)).min(1).max(100),
      observations: z.string().max(500).nullish(),
      issueDate: ISSUE_DATE_SCHEMA.nullish(),
    }),
    (r, c) => {
      if (!r.success) return Res.err(c, 'INVALID_BODY', 'At least one package is required.', 422)
    },
  ),
  async (c) => {
    const svc = new BillingService(getBillingRepo(c.env))
    try {
      const body = c.req.valid('json')
      const view = await svc.createBulkInvoice(
        { packageIds: body.packageIds, observations: body.observations ?? null, issueDate: body.issueDate ?? null },
        c.get('billingSession').email ?? 'panel',
        c.get('billingSession').agency,
      )
      return Res.ok(c, view, undefined, 201)
    } catch (e) {
      return fail(c, e)
    }
  },
)

export { billing as billingRouter }
