// Types and requests for the LE.trade server: the official-compatible trade API (/api/trade/*), the inventory
// endpoints (/character-window/*) and LE.trade's own API (/api/le/*).

export type ValueColour = number
export interface Property { name: string; values: [string, ValueColour][]; displayMode: number; type?: number }
export interface Socket { group: number; attr?: string; sColour: string }

export interface ApiItem {
  id: string
  icon: string
  w: number
  h: number
  name: string
  typeLine: string
  baseType: string
  rarity?: string
  frameType: number
  identified: boolean
  ilvl: number
  league?: string
  sockets?: Socket[]
  properties?: Property[]
  /** Gem experience below the maximum level (official API: progress 0..1). */
  additionalProperties?: (Property & { progress?: number })[]
  requirements?: Property[]
  enchantMods?: string[]
  implicitMods?: string[]
  explicitMods?: string[]
  fracturedMods?: string[]
  craftedMods?: string[]
  veiledMods?: string[]
  mutatedMods?: string[]
  corrupted?: boolean
  /** Mirrored (official API name). */
  duplicated?: boolean
  split?: boolean
  fractured?: boolean
  synthesised?: boolean
  mutated?: boolean
  influences?: Record<string, boolean>
  secDescrText?: string
  descrText?: string
  support?: boolean
  note?: string
  // inventory endpoints
  x?: number
  y?: number
  inventoryId?: string
  extended?: { hashes?: Record<string, [string, number[]][]> } & Record<string, unknown>
}

export interface Listing {
  method: string
  indexed: string
  account: { name: string; online: { league?: string; status?: string } | null; lastCharacterName: string }
  price: { type: string; amount: number; currency: string }
  whisper: string
}
export interface TradeResult {
  id: string
  listing: Listing
  item: ApiItem
  le?: {
    fairValueChaos: number; priceChaos: number; seller?: string; slot?: string; rarity: string
    /** A real player's listing (a Profile or a game character): they can be messaged in the market chat. */
    player?: boolean
    /** Held for a buyer since their Travel to Hideout (ADR 0006): only they can buy it until then. */
    reserved?: { by: string; until: string }
    /** Gems (no game item) and Heist trinkets (untested in the game): not buyable in game yet. */
    notInGame?: boolean
    /** The Farmer that listed it (farmers.json label), e.g. "Heist farmer". */
    farmer?: string
    /** A special listing (specials.json): alternate art, Reflecting Mist, bugged. */
    special?: string
    /** Price history key (GET /api/le/history?key=). */
    historyKey?: string
  }
}

export interface Option { id: string | null; text: string }
export interface FilterDef {
  id: string
  text: string
  minMax?: boolean
  sockets?: boolean
  fullSpan?: boolean
  option?: { options: Option[] }
}
export interface FilterGroupDef { id: string; title: string; hidden?: boolean; filters: FilterDef[] }
export interface StatEntry { id: string; text: string; type: string; option?: { options: { id: number | string; text: string }[] } }
export interface StatGroup { id: string; label: string; entries: StatEntry[] }
export interface ItemEntry { type: string; text?: string; name?: string; disc?: string; flags?: { unique: boolean } }
export interface ItemGroup { id: string; label: string; entries: ItemEntry[] }
export interface Currency { id: string; text: string; image?: string }

/** Which tooltip line the results are sorted by, and how (used to mark that line). */
export type SortDir = 'asc' | 'desc' | null
export type SortOf = (line: { section: string; text: string } | { prop: number }) => SortDir

export interface RangeValue { min?: number | null; max?: number | null; weight?: number | null; option?: string | number | null }
export interface SocketValue extends RangeValue { r?: number | null; g?: number | null; b?: number | null; w?: number | null }
export type FilterValue = RangeValue & SocketValue
export interface StatFilter { id: string; value?: RangeValue; disabled?: boolean }
export interface StatFilterGroup { type: string; filters: StatFilter[]; value?: RangeValue; disabled?: boolean }
export interface Query {
  status?: { option: string }
  name?: string | { option: string; discriminator?: string }
  type?: string | { option: string; discriminator?: string }
  term?: string
  stats: StatFilterGroup[]
  filters?: Record<string, { disabled?: boolean; filters: Record<string, FilterValue> }>
}
export interface SearchBody { query: Query; sort: Record<string, 'asc' | 'desc'> }

export interface Phase { id: string; label: string }
export interface LeState {
  game: { connected: boolean; bridge: unknown } | null
  phase: Phase & Record<string, unknown>
  /** The league day now (fractional; moves with the League Clock). */
  day?: number
  /** The named phases to jump to, with their league day. */
  phases: (Phase & { leagueDay?: number })[]
  rates: Record<string, number>
  offers: number
  profiles: string[]
}
/** A Listing from the character's Merchant Tab in game (ADR 0005). */
export interface GameListing { account: string; league: string; character: string; itemId: number; tab: number; note: string }
export interface Sale { at: number; item: string; price: { amount: number; currency: string } }
export interface Profile {
  name: string
  wallet: Record<string, number>
  items: (ApiItem & { fairValueChaos: number; slots: string[] })[]
  listings: (TradeResult & { sellAt: number; expiresAt: number; indexedAt: number; fairValueChaos: number; game: GameListing | null })[]
  sales: Sale[]
}
export interface ItemValue {
  fairValueChaos: number
  price: { amount: number; currency: string }
  slots: string[]
  equipped: string | null
  mods: string[]
  compare: { slot: string; replaces: string | null; changes: { stat: string; now: number; after: number }[] }[]
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

/** Called on a 401 (sign-in needed): session.ts opens the sign-in dialog. */
export const auth = { onUnauthorized: null as null | (() => void) }

export async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: unknown = null
  try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  if (!res.ok) {
    if (res.status === 401) auth.onUnauthorized?.()
    const err = (json as { error?: string | { message?: string } } | null)?.error
    throw new ApiError((typeof err === 'string' ? err : err?.message) || res.statusText, res.status)
  }
  return json as T
}

/** Form-encoded POST, as the inventory endpoints expect. */
export async function postForm<T>(url: string, data: Record<string, string>): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) })
  if (!res.ok) throw new ApiError(res.statusText, res.status)
  return res.json() as Promise<T>
}

const cache = new Map<string, Promise<unknown>>()
/** Static trade data (leagues, filters, stats, items, currencies): loaded once per page. */
export function tradeData<T>(kind: 'leagues' | 'filters' | 'stats' | 'items' | 'static'): Promise<T> {
  if (!cache.has(kind)) cache.set(kind, api<{ result: T }>('GET', `/api/trade/data/${kind}`).then(r => r.result))
  return cache.get(kind) as Promise<T>
}

export const profileUrl = (profile: string, rest = '') => `/api/le/profiles/${encodeURIComponent(profile)}${rest}`

// ---- price history and market events ----
export interface HistoryPoint { t: number; n: number; avg: number; min: number; max: number }
export interface History { key: string; label: string; points: HistoryPoint[] }
export const priceHistory = (key: string, hours = 168) => api<History>('GET', `/api/le/history?key=${encodeURIComponent(key)}&hours=${hours}`)
export interface MarketEvent {
  id: string; kind: string; label: string; headline: string; target: { type: string; name: string; base?: string }
  start: number; end: number; price: number; demand: number; supply: number; active: boolean
}
export const marketEvents = () => api<{ now: number; events: MarketEvent[] }>('GET', '/api/le/events')

// ---------- Wealth page (/api/le/wealth) ----------
export interface WealthTab {
  id: string; name: string; kind: 'stash' | 'inventory' | 'merchant' | 'earnings' | 'wallet' | 'listings'; type?: string
  colour?: { r: number; g: number; b: number } | null; value: number; items: number; unpriced: number
}
export interface WealthRow { key: string; name: string; category: string; rarity: string; tabs: string[]; byTab: Record<string, number>; qty: number; each: number; total: number; item?: ApiItem; icon?: string }
export interface WealthUnpriced { key: string; name: string; qty: number; tabs: string[]; reason: string }
export interface WealthReport {
  source: 'game' | 'simulated'; owner: string; account: string; league: string; character: string; updated: number
  day: number; divine: number; total: number; gold: number | null
  tabs: WealthTab[]; rows: WealthRow[]; unpriced: WealthUnpriced[]; categories: { name: string; value: number }[]
  session: { at: number; total: number } | null
}
export interface WealthPoint { t: number; total: number }
const wealthUrl = (profile: string, rest = '') => `/api/le/wealth/${encodeURIComponent(profile)}${rest}`
export const wealthReport = (profile: string) => api<WealthReport>('GET', wealthUrl(profile))
export const wealthHistory = (profile: string, hours: number) => api<{ owner: string; points: WealthPoint[] }>('GET', wealthUrl(profile, `/history?hours=${hours}`))
export const startWealthSession = (profile: string) => api<{ at: number; total: number }>('POST', wealthUrl(profile, '/session'), {})
export const stopWealthSession = (profile: string) => api<{ ok: boolean }>('DELETE', wealthUrl(profile, '/session'))
