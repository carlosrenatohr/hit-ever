import { describe, it, expect } from 'vitest'
import { IngestService, resolveProviderOrg, toPackageRow, nextDeepWalkOffset, DEEP_WALK_STEP, DEEP_WALK_MAX_OFFSET } from './ingest.js'
import type { ListRow, DetailData } from '../lib/cargotrack.js'
import type { Provider } from '../types/tracking.js'

const BASE_URL = 'https://everest.cargotrack.net'
const PROVIDER_ID = 'test-provider'

function makeDetail(overrides: Partial<DetailData> = {}): DetailData {
  return {
    almacenId: '123456',
    statusFromDetail: 'en_transito',
    events: [],
    notes: [],
    ...overrides,
  }
}

function makeList(overrides: Partial<ListRow> = {}): ListRow {
  return {
    almacenId: '123456',
    status: 'en_transito',
    ...overrides,
  }
}

describe('toPackageRow fallback chain', () => {
  const ORG = 'hit'

  it('uses list.weightLb when both list and detail have it', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ weightLb: 5.0 }),
      makeDetail({ weightLb: 3.0 }),
    )
    expect(row.weight_lb).toBe(5.0)
  })

  it('falls back to detail.weightLb when list has no weight', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ weightLb: undefined }),
      makeDetail({ weightLb: 2.8 }),
    )
    expect(row.weight_lb).toBe(2.8)
  })

  it('returns null when neither list nor detail has weight', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ weightLb: undefined }),
      makeDetail({ weightLb: undefined }),
    )
    expect(row.weight_lb).toBeNull()
  })

  it('uses list.volumeCf when both list and detail have it', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ volumeCf: 1.0 }),
      makeDetail({ volumeCf: 0.5 }),
    )
    expect(row.volume_cf).toBe(1.0)
  })

  it('falls back to detail.volumeCf when list has no volume', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ volumeCf: undefined }),
      makeDetail({ volumeCf: 0.481 }),
    )
    expect(row.volume_cf).toBe(0.481)
  })

  it('uses list.pieces when both list and detail have it', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ pieces: 2 }),
      makeDetail({ pieces: 1 }),
    )
    expect(row.pieces).toBe(2)
  })

  it('falls back to detail.pieces when list has no pieces', () => {
    const row = toPackageRow(PROVIDER_ID, ORG, BASE_URL, '123456',
      makeList({ pieces: undefined }),
      makeDetail({ pieces: 3 }),
    )
    expect(row.pieces).toBe(3)
  })

  it('stamps the organization_id resolved by the caller (no hardcoded fallback)', () => {
    const row = toPackageRow(PROVIDER_ID, 'solo-guegue', BASE_URL, '123456')
    expect(row.organization_id).toBe('solo-guegue')
  })
})

describe('resolveProviderOrg (junction routing)', () => {
  // Mirrors the live junction: everest→hit(37458); GC→hit(default), GC→suite(8899),
  // GC→solo-guegue(50). suite/solo-guegue are manual-only (is_scrapable=false) with
  // explicit prefixes — the guard keeps their routing untouched. New manual agencies
  // (e.g. original-express) start WITHOUT a prefix, so their NULL-filter link must
  // never win the shared provider's catch-all (would make routing ambiguous).
  const GC_LINKS = [
    { agencySlug: 'hit', casilleroFilter: null, isScrapable: true },
    { agencySlug: 'suite', casilleroFilter: '8899', isScrapable: false },
    { agencySlug: 'solo-guegue', casilleroFilter: '50', isScrapable: false },
    { agencySlug: 'original-express', casilleroFilter: null, isScrapable: false },
  ]

  it('single-link provider always resolves to its agency', () => {
    expect(resolveProviderOrg([{ agencySlug: 'hit', casilleroFilter: '37458', isScrapable: true }], null)).toBe('hit')
  })

  it('routes shared-provider packages by casillero prefix', () => {
    expect(resolveProviderOrg(GC_LINKS, '88991234')).toBe('suite')
    expect(resolveProviderOrg(GC_LINKS, '5012')).toBe('solo-guegue')
    expect(resolveProviderOrg(GC_LINKS, '5056')).toBe('solo-guegue')
  })

  it('defaults unmatched or unknown casilleros to the NULL-filter owner', () => {
    expect(resolveProviderOrg(GC_LINKS, '153899')).toBe('hit')
    expect(resolveProviderOrg(GC_LINKS, null)).toBe('hit')
  })

  it('prefers the most specific filter when prefixes overlap', () => {
    const links = [
      { agencySlug: 'a', casilleroFilter: '50', isScrapable: true },
      { agencySlug: 'b', casilleroFilter: '5012', isScrapable: true },
    ]
    expect(resolveProviderOrg(links, '5012x')).toBe('b')
    expect(resolveProviderOrg(links, '5099')).toBe('a')
  })

  it('returns null instead of guessing when routing is ambiguous', () => {
    expect(resolveProviderOrg([], '5012')).toBeNull()
    expect(resolveProviderOrg([
      { agencySlug: 'a', casilleroFilter: '1', isScrapable: true },
      { agencySlug: 'b', casilleroFilter: null, isScrapable: true },
      { agencySlug: 'c', casilleroFilter: null, isScrapable: true },
    ], '999')).toBeNull()
  })

  it('ignores a manual-only catch-all link (is_scrapable=false, no prefix)', () => {
    const links = [
      { agencySlug: 'hit', casilleroFilter: null, isScrapable: true },
      { agencySlug: 'original-express', casilleroFilter: null, isScrapable: false },
    ]
    expect(resolveProviderOrg(links, '999')).toBe('hit')
    expect(resolveProviderOrg(links, null)).toBe('hit')
  })

  it('keeps routing manual agencies that DO have a prefix', () => {
    const links = [
      { agencySlug: 'hit', casilleroFilter: null, isScrapable: true },
      { agencySlug: 'manual', casilleroFilter: '70', isScrapable: false },
    ]
    expect(resolveProviderOrg(links, '70123')).toBe('manual')
    expect(resolveProviderOrg(links, '9999')).toBe('hit')
  })

  it('returns null when the only link is a manual catch-all (no default owner)', () => {
    expect(resolveProviderOrg([{ agencySlug: 'manual', casilleroFilter: null, isScrapable: false }], '5012')).toBeNull()
  })

  it('prefers the scrapable default over a manual catch-all', () => {
    const links = [
      { agencySlug: 'a', casilleroFilter: null, isScrapable: true },
      { agencySlug: 'b', casilleroFilter: null, isScrapable: false },
    ]
    expect(resolveProviderOrg(links, '999')).toBe('a')
  })
})

describe('nextDeepWalkOffset (rotating anti-overflow walk)', () => {
  it('starts at the first page beyond page 1 when no state exists', () => {
    expect(nextDeepWalkOffset(null)).toBe(DEEP_WALK_STEP)
  })

  it('advances by the step until the cap', () => {
    expect(nextDeepWalkOffset(15)).toBe(30)
    expect(nextDeepWalkOffset(30)).toBe(45)
    expect(nextDeepWalkOffset(45)).toBe(60)
  })

  it('wraps back to the first step at the cap', () => {
    expect(nextDeepWalkOffset(DEEP_WALK_MAX_OFFSET)).toBe(DEEP_WALK_STEP)
  })
})

describe('ingestOneDetailed (refresh failure reasons)', () => {
  const GC: Provider = {
    id: 'gc-id',
    code: 'global_connection',
    name: 'Global Connection',
    baseUrl: 'https://gc.cargotrack.net',
    casilleroFilter: '1538',
    active: true,
  }
  const GC_LINKS = [
    { providerId: 'gc-id', agencySlug: 'hit', casilleroFilter: null, isScrapable: true },
  ]

  function makeSvc(opts: {
    providers?: Provider[]
    links?: typeof GC_LINKS
    scrapable?: boolean
    detail?: DetailData
    detailError?: Error
  } = {}) {
    const svc = new IngestService({ DB_API_URL: 'https://x.test', DB_API_KEY: 'k' } as never)
    const persisted: string[] = []
    ;(svc as any).db = {
      getActiveProviders: async () => opts.providers ?? [GC],
      getProviderAgencies: async () => opts.links ?? GC_LINKS,
      isAgencyScrapable: async () => opts.scrapable ?? true,
      upsertPackage: async () => 'pkg-id',
      upsertEvents: async () => {},
      upsertProviderNotes: async () => {},
    }
    ;(svc as any).persist = async (_providerId: string, org: string, _baseUrl: string, almacenId: string) => {
      persisted.push(`${org}:${almacenId}`)
    }
    ;(svc as any).fetchDetailFor = async () => {
      if (opts.detailError) throw opts.detailError
      return opts.detail ?? makeDetail({ almacenId: '340864', consigneeId: '1538' })
    }
    return { svc, persisted }
  }

  it('persists and reports success for a matching casillero', async () => {
    const { svc, persisted } = makeSvc()
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: true, provider: 'global_connection' })
    expect(persisted).toEqual(['hit:340864'])
  })

  it('reports detail_not_found when the detail page has no identifying fields', async () => {
    const { svc } = makeSvc({ detail: makeDetail({ almacenId: undefined, consigneeId: undefined, trackingNumber: undefined, events: [] }) })
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'detail_not_found' }] })
  })

  it('reports casillero_mismatch when the detail belongs to another mailbox', async () => {
    const { svc } = makeSvc({ detail: makeDetail({ almacenId: '340864', consigneeId: '9999' }) })
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'casillero_mismatch' }] })
  })

  it('reports no_agency_routing when no junction link resolves the agency', async () => {
    const { svc } = makeSvc({ links: [] })
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'no_agency_routing' }] })
  })

  it('reports agency_not_scrapable when the resolved agency is manual-only', async () => {
    const { svc } = makeSvc({ scrapable: false })
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'agency_not_scrapable' }] })
  })

  it('reports provider_error when the provider fetch throws', async () => {
    const { svc } = makeSvc({ detailError: new Error('login backing off') })
    const out = await svc.ingestOneDetailed('global_connection', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'provider_error' }] })
  })

  it('reports no_provider when the requested provider is not active', async () => {
    const { svc } = makeSvc({ providers: [] })
    const out = await svc.ingestOneDetailed('everest', '340864')
    expect(out).toEqual({ ok: false, attempts: [{ provider: 'everest', ok: false, reason: 'no_provider' }] })
  })

  it('keeps the boolean wrapper contract (true on success, false on rejection)', async () => {
    const ok = makeSvc()
    expect(await ok.svc.ingestOne('global_connection', '340864')).toBe(true)
    const bad = makeSvc({ detail: makeDetail({ almacenId: '340864', consigneeId: '0000' }) })
    expect(await bad.svc.ingestOne('global_connection', '340864')).toBe(false)
  })

  it('tries every active provider and aggregates attempts', async () => {
    const EV: Provider = { ...GC, id: 'ev-id', code: 'everest', casilleroFilter: '37458' }
    const { svc } = makeSvc({ providers: [EV, GC] })
    // Same detail (consignee 1538) mismatches Everest's 37458 filter, then matches GC.
    const out = await svc.ingestOneAnyProviderDetailed('340864')
    expect(out).toEqual({ ok: true, provider: 'global_connection' })
  })
})
