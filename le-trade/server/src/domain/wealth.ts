// The Wealth page (net worth tracker): what a player owns, priced the way LE.trade prices everything else, and how that
// worth moves over time.
//
//  - Source "game" (LE_BRIDGE=localexile): the le-trade-bridge mod's stash snapshot (StashSnapshots.cs,
//    data/mods/le-trade-bridge/stash/<account>@<league>.json): every personal stash tab, the main inventory, the account's gold and the
//    Merchant Tab earnings not yet collected; plus the account's Merchant Tabs as LE.trade already holds them.
//    Source "simulated": the Profile's own items (not equipped), its Listings and its wallet.
//  - Price: currency and other stackables at Faustus's exchange for the league day (faustus.ts, the same rolled prices the
//    game trades at); gems at their poe.ninja variant; equipment, jewels and flasks at Fair Value (valuation.ts), as the
//    sell dialog shows it. What neither knows (maps, beasts, heist items ...) is listed as unpriced, never guessed.
//  - Equipped items are not counted (swapping gear would move the worth); gold is shown apart, it does not trade.
//  - History: a point per owner when the worth changed (at most one a minute) and at least every 15 minutes, so the
//    chart also follows prices moving with the league day.
import type { DatabaseSync } from 'node:sqlite'
import type { InventoryBridge } from './bridge.ts'
import { exchangeChaos, exchangeData } from './faustus.ts'
import { fromGameItem, GameItemError, type GameItem } from './game-item.ts'
import { catalogGems, gemItem } from './gems.ts'
import { league } from './league.ts'
import type { Market } from './market.ts'
import type { RateSource } from './rates.ts'
import { currencyTable } from './data.ts'
import type { Item } from './types.ts'
import { fairValueChaos } from './valuation.ts'

const MIRROR = 'Metadata/Items/Currency/CurrencyDuplicate'

/** One item in a stash snapshot as the mod writes it (MerchantShops.Describe, plus the gem level). */
export interface StashEntry { itemId: number; x: number; y: number; item: GameItem & { gemLevel?: number | null } }
export interface StashSnapshotTab {
  tab: number; name: string; type: string; position: number; hidden: boolean
  colour: { r: number; g: number; b: number } | null; items: StashEntry[]
}
/** One account's personal stash in one league (data/mods/le-trade-bridge/stash/). */
export interface StashSnapshot {
  protocol: number; account: string; league: string; character: string; gold: number
  tabs: StashSnapshotTab[]; inventory: StashEntry[]; earnings: { base: string; amount: number }[]; updated: string
}

export type WealthTabKind = 'stash' | 'inventory' | 'merchant' | 'earnings' | 'wallet' | 'listings'
export interface WealthTab {
  id: string; name: string; kind: WealthTabKind; type?: string
  colour?: { r: number; g: number; b: number } | null
  /** Chaos value of what is priced in it. */
  value: number
  items: number
  unpriced: number
}
/** A line of the item table: stackables of one kind summed over every tab, every other item on its own. */
export interface WealthRow {
  key: string; name: string; category: string; rarity: string
  /** Tab ids (WealthTab.id) it lies in. */
  tabs: string[]
  /** How many lie in each tab (the page leaves out the tabs it is told to). */
  byTab: Record<string, number>
  qty: number; each: number; total: number
  /** The item itself, for the tooltip (equipment and gems). */
  item?: Item
  icon?: string
}
export interface UnpricedRow { key: string; name: string; qty: number; tabs: string[]; reason: string }
export interface WealthReport {
  source: 'game' | 'simulated'
  owner: string; account: string; league: string; character: string
  /** When the game last wrote the snapshot (game), or now (simulated). */
  updated: number
  day: number; divine: number
  total: number
  gold: number | null
  tabs: WealthTab[]
  rows: WealthRow[]
  unpriced: UnpricedRow[]
  /** Chaos per category, the order the page shows them in. */
  categories: { name: string; value: number }[]
}
export interface WealthPoint { t: number; total: number }
export interface WealthSession { at: number; total: number }

/** Exchange categories in the order the page lists them; item categories follow. */
export const CATEGORY_ORDER = ['Currency', 'Fragments', 'Scarabs', 'Essences', 'Delve', 'Divination Cards', 'Delirium', 'Legion', 'Oils',
  'Catalysts', 'Omens', 'Tattoos', 'Expedition', 'Harvest', 'Runegrafts', 'Allflame', 'Uniques', 'Rares', 'Gems', 'Magic & Normal']

/** A point at least this often, so the chart follows prices moving with the league day. */
const HEARTBEAT_MS = 15 * 60_000
/** At most one point a minute. */
const MIN_GAP_MS = 60_000
/** A change below this share of the worth (or half a chaos) is not a new point. */
const MIN_CHANGE = 0.002

const currencyIcon = new Map(currencyTable.currencies.map(c => [c.metadata, c.image]))
const currencyByWallet = new Map(currencyTable.currencies.map(c => [c.id, c]))
const gemById = new Map(catalogGems.map(g => [g.id, g]))

interface Priced { key: string; name: string; category: string; rarity: string; each: number | null; stack: number; item?: Item; icon?: string; reason?: string }

/** Context of one valuation: the league day, the league's roll and the market phase. */
interface Ctx { day: number; seed: number; market: Market }

/** A stackable or an item from the game, priced. Never throws: what LE.trade cannot price comes back with `each` null. */
export function priceGameItem(g: StashEntry['item'], id: string, ctx: Ctx): Priced {
  const stack = Math.max(1, g.stack || 1)
  const ex = g.base ? exchangeData?.items[g.base] : undefined
  if (g.base && ex) {
    const each = exchangeChaos(g.base, ctx.day, ctx.seed)
    return { key: `x:${g.base}`, name: ex.name, category: ex.cat, rarity: 'currency', each, stack, icon: currencyIcon.get(g.base),
      ...(each == null ? { reason: 'not traded at Faustus yet on this league day' } : {}) }
  }
  const gem = g.base ? gemById.get(g.base) : undefined
  if (gem) {
    const item = gemItem(gem, Math.max(1, g.gemLevel ?? 1), g.quality ?? 0, !!g.corrupted)
    item.id = id
    return { key: `i:${id}`, name: item.name, category: 'Gems', rarity: 'gem', each: fairValueChaos(item, ctx.market.phase), stack: 1, item }
  }
  try {
    const item = fromGameItem(g, id)
    const category = item.rarity === 'unique' ? 'Uniques' : item.rarity === 'rare' ? 'Rares' : 'Magic & Normal'
    return { key: `i:${id}`, name: item.name, category, rarity: item.rarity ?? 'normal', each: fairValueChaos(item, ctx.market.phase), stack: 1, item }
  } catch (e) {
    if (!(e instanceof GameItemError)) throw e
    const name = g.name ?? g.baseName ?? g.base ?? 'Unknown item'
    return { key: `u:${g.base ?? name}`, name, category: 'Unpriced', rarity: g.rarity, each: null, stack, reason: 'LE.trade has no price for this kind of item' }
  }
}

/** An LE.trade Item (simulated Profile, a Merchant Tab Listing), priced. */
function priceItem(item: Item, ctx: Ctx): Priced {
  const category = item.rarity === 'gem' ? 'Gems' : item.rarity === 'unique' ? 'Uniques' : item.rarity === 'rare' ? 'Rares' : 'Magic & Normal'
  return { key: `i:${item.id}`, name: item.name, category, rarity: item.rarity ?? 'normal', each: fairValueChaos(item, ctx.market.phase), stack: 1, item }
}

/** Sums priced things into tabs, rows (stackables merged by kind), unpriced rows and category totals. */
class Ledger {
  tabs: WealthTab[] = []
  private rows = new Map<string, WealthRow>()
  private unpriced = new Map<string, UnpricedRow>()

  tab(t: Omit<WealthTab, 'value' | 'items' | 'unpriced'>): WealthTab {
    const tab: WealthTab = { ...t, value: 0, items: 0, unpriced: 0 }
    this.tabs.push(tab)
    return tab
  }

  add(tab: WealthTab, p: Priced): void {
    tab.items += 1
    if (p.each == null) {
      tab.unpriced += 1
      const u = this.unpriced.get(p.key) ?? { key: p.key, name: p.name, qty: 0, tabs: [], reason: p.reason ?? '' }
      u.qty += p.stack
      if (!u.tabs.includes(tab.id)) u.tabs.push(tab.id)
      this.unpriced.set(p.key, u)
      return
    }
    const total = p.each * p.stack
    tab.value += total
    const r = this.rows.get(p.key) ?? { key: p.key, name: p.name, category: p.category, rarity: p.rarity, tabs: [], byTab: {}, qty: 0, each: p.each, total: 0,
      ...(p.item ? { item: p.item } : {}), ...(p.icon ? { icon: p.icon } : {}) }
    r.qty += p.stack
    r.total += total
    r.byTab[tab.id] = (r.byTab[tab.id] ?? 0) + p.stack
    if (!r.tabs.includes(tab.id)) r.tabs.push(tab.id)
    this.rows.set(p.key, r)
  }

  result() {
    const rows = [...this.rows.values()].sort((a, b) => b.total - a.total)
    const byCat = new Map<string, number>()
    for (const r of rows) byCat.set(r.category, (byCat.get(r.category) ?? 0) + r.total)
    const rank = (c: string) => { const i = CATEGORY_ORDER.indexOf(c); return i < 0 ? CATEGORY_ORDER.length : i }
    const categories = [...byCat].map(([name, value]) => ({ name, value })).sort((a, b) => rank(a.name) - rank(b.name))
    return { tabs: this.tabs, rows, unpriced: [...this.unpriced.values()].sort((a, b) => b.qty - a.qty), categories,
      total: this.tabs.reduce((s, t) => s + t.value, 0) }
  }
}

/** The worth of an account's stash snapshot, with its Merchant Tabs as LE.trade holds them. */
export function valueSnapshot(s: StashSnapshot, market: Market, rates: RateSource, now = Date.now()): WealthReport {
  const ctx: Ctx = { day: market.leagueDayAt(now), seed: league().seed, market }
  const book = new Ledger()
  const owner = `${s.account}@${s.league}`
  const tabs = [...s.tabs].sort((a, b) => a.position - b.position || a.tab - b.tab)
  // Empty tabs are worth nothing and only make the list long (a stash has 20+ tabs, most of them empty).
  for (const t of tabs.filter(x => x.items.length > 0)) {
    const tab = book.tab({ id: `stash:${t.tab}`, name: t.name, kind: 'stash', type: t.type, colour: t.colour })
    for (const e of t.items) book.add(tab, priceGameItem(e.item, `${owner}:${t.tab}:${e.itemId}`, ctx))
  }
  const inv = book.tab({ id: 'inventory', name: 'Inventory', kind: 'inventory' })
  for (const e of s.inventory) book.add(inv, priceGameItem(e.item, `${owner}:inv:${e.itemId}`, ctx))
  // Merchant Tabs: the items LE.trade knows from the mod's merchant snapshot, at Fair Value (not at the asked price).
  for (const shop of market.merchantShopsOf(s.account).filter(m => m.league === s.league)) {
    for (const mt of shop.tabs) {
      const tab = book.tab({ id: `merchant:${mt.tab}`, name: mt.name, kind: 'merchant', type: 'Merchant', colour: mt.colour })
      for (const e of shop.items.filter(i => i.tab === mt.tab)) {
        if (e.item) book.add(tab, priceItem(e.item, ctx))
        else { tab.items += 1; tab.unpriced += 1 }
      }
    }
  }
  if (s.earnings.length) {
    const tab = book.tab({ id: 'earnings', name: 'Earnings', kind: 'earnings' })
    for (const e of s.earnings) {
      const ex = exchangeData?.items[e.base]
      const each = ex ? exchangeChaos(e.base, ctx.day, ctx.seed) : null
      book.add(tab, { key: `x:${e.base}`, name: ex?.name ?? e.base, category: ex?.cat ?? 'Currency', rarity: 'currency', each, stack: e.amount,
        icon: currencyIcon.get(e.base), ...(each == null ? { reason: 'no exchange price' } : {}) })
    }
  }
  const r = book.result()
  return { source: 'game', owner, account: s.account, league: s.league, character: s.character, updated: Date.parse(s.updated) || now,
    day: ctx.day, divine: rates.chaosPer('divine'), gold: s.gold, ...r }
}

/** The worth of a simulated Profile: its items (not equipped), its Listings and its wallet. */
export function valueProfile(profile: string, bridge: InventoryBridge, market: Market, rates: RateSource, leagueName: string, now = Date.now()): WealthReport {
  const ctx: Ctx = { day: market.leagueDayAt(now), seed: league().seed, market }
  const book = new Ledger()
  const own = book.tab({ id: 'inventory', name: 'Inventory & Purchases', kind: 'inventory' })
  for (const it of bridge.getItems(profile).filter(i => !i.equipped)) book.add(own, priceItem(it, ctx))
  const shop = book.tab({ id: 'listings', name: 'Shop', kind: 'listings' })
  for (const o of market.listingsOf(profile).filter(o => !o.game)) book.add(shop, priceItem(o.item, ctx))
  const wallet = book.tab({ id: 'wallet', name: 'Wallet', kind: 'wallet' })
  for (const [id, amount] of Object.entries(bridge.getWallet(profile))) {
    if (!(amount > 0)) continue
    const c = currencyByWallet.get(id)
    const ex = c ? exchangeData?.items[c.metadata] : undefined
    book.add(wallet, { key: c ? `x:${c.metadata}` : `w:${id}`, name: c?.text ?? id, category: ex?.cat ?? 'Currency', rarity: 'currency',
      each: rates.chaosPer(id), stack: amount, icon: c?.image })
  }
  const r = book.result()
  return { source: 'simulated', owner: `profile:${profile}`, account: profile, league: leagueName, character: profile, updated: now,
    day: ctx.day, divine: rates.chaosPer('divine'), gold: null, ...r }
}

/** Keeps the stash snapshots, values them on request and records each owner's worth over time. */
export class WealthTracker {
  private snapshots = new Map<string, StashSnapshot>()
  /** Called once per owner, the first time its worth reaches one Mirror of Kalandra (domain/jonathan.ts). */
  onFirstMirror: ((r: WealthReport) => void) | null = null

  constructor(private db: DatabaseSync, private market: Market, private bridge: InventoryBridge, private rates: RateSource, private leagueName: string) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wealth_points (owner TEXT NOT NULL, at INTEGER NOT NULL, total REAL NOT NULL, PRIMARY KEY (owner, at));
      CREATE TABLE IF NOT EXISTS wealth_sessions (owner TEXT PRIMARY KEY, at INTEGER NOT NULL, total REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS wealth_flags (owner TEXT NOT NULL, flag TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (owner, flag));
    `)
  }

  /** A snapshot from the mod (StashFeed). */
  setSnapshot(s: StashSnapshot): void { this.snapshots.set(`${s.account}@${s.league}`.toLowerCase(), s) }

  /** The snapshot of a Profile name: its account's or its character's, the most recently written if there are several. */
  snapshotOf(profile: string): StashSnapshot | null {
    const p = profile.toLowerCase()
    const mine = [...this.snapshots.values()].filter(s => s.account.toLowerCase() === p || s.character.toLowerCase() === p)
    return mine.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))[0] ?? null
  }

  report(profile: string, now = Date.now()): WealthReport {
    const s = this.snapshotOf(profile)
    return s ? valueSnapshot(s, this.market, this.rates, now) : valueProfile(profile, this.bridge, this.market, this.rates, this.leagueName, now)
  }

  /** A Mirror of Kalandra in chaos on the report's league day (Faustus), or the rates' price before it trades. */
  mirrorChaos(r: WealthReport): number {
    return exchangeChaos(MIRROR, r.day, league().seed) ?? this.rates.chaosPer('mirror')
  }

  /** The first time an owner's worth reaches a Mirror: remembered, and onFirstMirror called (once per owner, ever). */
  private checkMirror(r: WealthReport, now: number): void {
    if (!this.onFirstMirror || r.total < this.mirrorChaos(r)) return
    const done = this.db.prepare("SELECT 1 FROM wealth_flags WHERE owner = ? AND flag = 'mirror'").get(r.owner)
    if (done) return
    this.db.prepare("INSERT INTO wealth_flags (owner, flag, at) VALUES (?, 'mirror', ?)").run(r.owner, now)
    this.onFirstMirror(r)
  }

  /** Records a point when the worth changed enough (at most one a minute), or the last is 15 minutes old. */
  record(r: WealthReport, now = Date.now()): boolean {
    this.checkMirror(r, now)
    const last = this.db.prepare('SELECT at, total FROM wealth_points WHERE owner = ? ORDER BY at DESC LIMIT 1').get(r.owner) as { at: number; total: number } | undefined
    const total = Math.round(r.total * 100) / 100
    if (last) {
      const gap = now - last.at
      const moved = Math.abs(total - last.total) > Math.max(0.5, last.total * MIN_CHANGE)
      if (gap < MIN_GAP_MS || (!moved && gap < HEARTBEAT_MS)) return false
    }
    this.db.prepare('INSERT OR REPLACE INTO wealth_points (owner, at, total) VALUES (?, ?, ?)').run(r.owner, now, total)
    return true
  }

  /** Values and records every owner: each account with a snapshot, and every Profile without one. */
  tick(now = Date.now()): void {
    const covered = new Set<string>()
    for (const s of this.snapshots.values()) {
      this.record(valueSnapshot(s, this.market, this.rates, now), now)
      covered.add(s.account.toLowerCase()); covered.add(s.character.toLowerCase())
    }
    for (const p of this.bridge.listProfiles()) if (!covered.has(p.toLowerCase())) this.record(this.report(p, now), now)
  }

  history(owner: string, sinceMs: number): WealthPoint[] {
    return (this.db.prepare('SELECT at, total FROM wealth_points WHERE owner = ? AND at >= ? ORDER BY at').all(owner, sinceMs) as { at: number; total: number }[])
      .map(p => ({ t: p.at, total: p.total }))
  }

  session(owner: string): WealthSession | null {
    const row = this.db.prepare('SELECT at, total FROM wealth_sessions WHERE owner = ?').get(owner) as WealthSession | undefined
    return row ? { at: row.at, total: row.total } : null
  }

  startSession(r: WealthReport, now = Date.now()): WealthSession {
    const s = { at: now, total: Math.round(r.total * 100) / 100 }
    this.db.prepare('INSERT OR REPLACE INTO wealth_sessions (owner, at, total) VALUES (?, ?, ?)').run(r.owner, s.at, s.total)
    return s
  }

  stopSession(owner: string): void { this.db.prepare('DELETE FROM wealth_sessions WHERE owner = ?').run(owner) }
}
