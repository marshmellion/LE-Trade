// Market Stock: generated Offers plus Profiles' Listings, with Purchase, restock, expiry and simulated buyers.
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { currencyTable, envInt, generation, phaseTable, selling } from './data.ts'
import { generateGem } from './gems.ts'
import { League, league, poisson, setLeague } from './league.ts'

const randomSeed = () => (Math.random() * 0x7fffffff) | 0
import { addMovementSpeed, generateItem, generateUnique, rollUnique, setGenerationBias } from './generator.ts'
import { baseByName, catalogUniques } from './catalog.ts'
import type { InventoryBridge } from './bridge.ts'
import type { ItemGiver } from './localexile.ts'
import type { RateSource } from './rates.ts'
import { Rng } from './rng.ts'
import type { Item, Offer, Phase, Price, Sale, Wallet } from './types.ts'
import { MerchantPool } from './merchants.ts'
import { phaseAt, resolvePhase } from './phase-at.ts'
import { buildKey, STOCK_VERSION, StockStore, type MarketState } from './stock-store.ts'
import { fairValueChaos, hasStrongCoreAffix } from './valuation.ts'
import { expectedMinutes, pickBuyer, sampleSale, setDemandHook } from './agents/buyers.ts'
import { MarketEvents, type EventState, type MarketEvent } from './events.ts'
import { PriceHistory } from './history.ts'
import { farmerLabel, farmItem, farmerTable } from './farmers.ts'
import { applySpecials, floorDivines } from './specials.ts'
import { curation, needsMovementSpeed, prepareForSale, reasonFloorDivines, wouldList } from './reasons.ts'
import { askingFactor, demandMarkup, pickSeller, repricedChaos, sellerType } from './agents/sellers.ts'
import { SupplyFeedback, type FeedbackState } from './agents/feedback.ts'
import { pay, receive } from './wallet.ts'
import { fromGameItem, GameItemError, type GameItem } from './game-item.ts'
import { SpecError, toGiveSpec, type GiveSpec } from './item-spec.ts'

const HOUR = 3_600_000
/** One completed sale for the dev sales log. kind: simulated buyer of a generated offer, of a Listing, a Profile on the
 *  site, a character in the game. */
export interface SaleLogEntry {
  at: number; kind: 'simulated' | 'listing' | 'profile' | 'game'; item: string; rarity: string; slot: string
  price: Price; priceChaos: number; fairValueChaos: number; buyer: string; seller: string; listedMinutes: number; leagueDay: number
}
/** One offer in a Market Hideout merchant window: its cell, price and the item as an /item_give spec. */
export interface MerchantWindowItem { offerId: string; x: number; y: number; w: number; h: number; price: Price; spec: GiveSpec; name: string }
/** What a simulated merchant sells, as Merchant Tabs (phase C). */
export interface MerchantWindow { character: string; account: string; tabs: { name: string; items: MerchantWindowItem[] }[]; skipped: string[] }
/** Answer of the game to a Merchant Tab sale (the mod's "sold"). */
export interface GameSaleAnswer { ok: boolean; message: string; code?: string }
/** When the game did not answer a sale (Gateway busy or down), the next try. */
const GAME_SALE_RETRY_MS = 60_000
/** expiresAt of a Listing that never expires (JSON has no Infinity). */
const NEVER = Number.MAX_SAFE_INTEGER

/** One account's Merchant Tab in one league, as the le-trade-bridge mod writes it (data/mods/le-trade-bridge/merchant/). */
export interface MerchantSnapshot {
  account: string; league: string; character: string
  /** The visible tabs in button order (older mod versions sent none). */
  tabs?: MerchantTab[]
  items: { itemId: number; tab: number; x: number; y: number; note: string | null; price: Price | null; item: GameItem }[]
}
export interface MerchantTab { tab: number; name: string; position: number; type: number; colour: { r: number; g: number; b: number }; width: number; height: number }
/** One account's Merchant Tabs in one league as the game lays them out: every tab and every item in its cell, listed or not. */
export interface MerchantShop {
  account: string; league: string; character: string
  tabs: MerchantTab[]
  /** `offerId` when the item is listed; `item` null when LE.trade cannot show it (not equipment). */
  items: { itemId: number; tab: number; x: number; y: number; note: string | null; offerId: string | null; item: Item | null }[]
}
/** How far a whole-divine price may be off the value before the price is given in chaos instead. */
const PRICE_ROUNDING = 0.05

export class MarketError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

/** The offers by id; tells the Market Stock's store which generated Offers were listed or left. */
class OfferMap extends Map<string, Offer> {
  onSet: ((o: Offer) => void) | null = null
  onDelete: ((o: Offer) => void) | null = null
  override set(id: string, o: Offer): this { super.set(id, o); this.onSet?.(o); return this }
  override delete(id: string): boolean {
    const o = super.get(id)
    if (!super.delete(id)) return false
    this.onDelete?.(o!)
    return true
  }
}
const generated = (o: Offer) => !o.seller && !o.game
const salesCap = () => Number(process.env.LE_SALES_LOG ?? 500)
/** Mod setting "Max market offers" (LE_MAX_OFFERS): caps every phase's Market Stock target; unset: the phase's. */
const maxOffers = () => envInt('LE_MAX_OFFERS', 500, 1_000_000) ?? Infinity

export class Market {
  readonly offers: Map<string, Offer> = new OfferMap()
  /** Writes the Market Stock, League Day / Clock and sales log to the database (null: in memory only, simulation). */
  private store: StockStore | null
  phase: Phase
  private rng: Rng
  private restockCarry = 0
  private merchants: MerchantPool
  /** Set when purchases go into the game (LE_BRIDGE=localexile, P5 step 2); else into the Simulated Inventory. */
  giver: ItemGiver | null = null
  /** Offers being delivered to the game right now: nobody else can buy them meanwhile. */
  private delivering = new Set<string>()
  /**
   * Carries out the sale of a Merchant Tab Listing in the game (ASYNC-TRADE.md phase B, the mod's "sold"): the item leaves
   * the tab and its price goes to the seller's Earnings. Set in LE mode; without it such Listings wait.
   */
  sellInGame: ((o: Offer, buyer: string) => Promise<GameSaleAnswer>) | null = null
  /** Merchant Tab Listings whose sale the game is carrying out now. */
  private sellingInGame = new Set<string>()
  /** Offers held for a buyer in the game (ADR 0006: "secure"), by offer id, until `until` (ms). Nobody else can buy them. */
  private securedInGame = new Map<string, { buyer: string; until: number }>()
  /** The Merchant Tabs as the game lays them out, by "account@league" (from the snapshots; not saved, the mod rewrites them). */
  readonly merchantShops = new Map<string, MerchantShop>()
  /** Supply feedback (ADR 0008 stage 2): what simulated buyers bought steers generation and scarcity. */
  readonly feedback: SupplyFeedback
  /** Market events (events.json): news that moves part of the market for a while. */
  readonly events: MarketEvents
  /** Called when a market event starts (the server logs it). */
  onEvent: ((e: MarketEvent) => void) | null = null
  private floodCarry = new Map<string, number>()
  /** What sold for how much, per item kind and hour (the site's price history). */
  readonly history: PriceHistory
  /** Simulated sales of generated Offers by Buyer Type since start (simulation, diagnostics). */
  readonly soldByBuyer = new Map<string, number>()
  /** Called on each simulated sale of a generated Offer (the offline simulation measures with it). */
  onSimulatedSale: ((o: Offer, buyer: string) => void) | null = null

  /**
   * `seed`: a fixed league seed (LE_SEED); without one the league seed is kept in the database and rolled on New League.
   * `persist` (default on): after a restart the market goes on where it stopped (stock-store.ts): League Day, League
   * Clock, Market Stock and sales log. Off: every start is a fresh market at the default phase (offline simulation).
   */
  constructor(private db: DatabaseSync, private bridge: InventoryBridge, private rates: RateSource, private seed?: number, opts: { persist?: boolean } = {}) {
    this.phase = phaseTable.phases.find(p => p.id === phaseTable.default) ?? phaseTable.phases[0]
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const stored = db.prepare("SELECT value FROM meta WHERE key = 'leagueSeed'").get() as { value: string } | undefined
    this.seed = seed ?? (stored ? Number(stored.value) : this.storeSeed(randomSeed()))
    setLeague(new League(this.seed))
    this.rng = new Rng(this.seed)
    this.merchants = new MerchantPool(new Rng(this.seed ^ 0x5eed), 2500)
    this.store = opts.persist === false ? null : new StockStore(db, salesCap())
    const state = this.store?.loadState()
    const now = Date.now()
    if (state) this.restorePhase(state, now)
    this.rates.setDay(this.phase.leagueDay)
    const fb = db.prepare("SELECT value FROM meta WHERE key = 'feedback'").get() as { value: string } | undefined
    this.feedback = new SupplyFeedback(undefined, fb ? JSON.parse(fb.value) as FeedbackState : SupplyFeedback.empty(Date.now()))
    setGenerationBias(this.feedback)
    const ev = opts.persist === false ? undefined : db.prepare("SELECT value FROM meta WHERE key = 'events'").get() as { value: string } | undefined
    this.events = new MarketEvents(ev ? JSON.parse(ev.value) as EventState : undefined)
    setDemandHook(item => this.events.demandFactor(item, this.now))
    this.history = new PriceHistory(db)
    db.exec('CREATE TABLE IF NOT EXISTS listings (id TEXT PRIMARY KEY, offer TEXT NOT NULL)')
    db.exec('CREATE TABLE IF NOT EXISTS sales (id TEXT PRIMARY KEY, profile TEXT NOT NULL, sale TEXT NOT NULL, at INTEGER NOT NULL)')
    for (const row of db.prepare('SELECT offer FROM listings').all() as { offer: string }[]) {
      const o = JSON.parse(row.offer) as Offer
      this.offers.set(o.id, o)
    }
    const store = this.store
    if (store) {
      const offers = this.offers as OfferMap
      offers.onSet = o => { if (generated(o)) store.changed(o) }
      offers.onDelete = o => { if (generated(o)) store.removed(o.id) }
      this.salesLog.push(...store.loadSales())
    }
    if (state && this.restoreStock(state, now)) this.trimStock()
    else {
      // No stock of this league and build: a fresh one for the phase (as setPhase makes it).
      if (state) this.rng = new Rng(this.seed ^ Math.imul(this.phase.leagueDay, 0x9e3779b1))
      store?.clear()
      this.fillStock(now)
    }
    // Saved as of now, not as of the start: filling a big market takes a while, and a restart moves the clocks on by
    // the time since this save.
    this.save()
  }

  // ---- persistence (stock-store.ts) ----
  /** League Day and League Clock as they were. The Clock goes on from that day: the time the server was off does not count. */
  private restorePhase(s: MarketState, now: number): void {
    const named = phaseTable.phases.find(p => p.id === s.phaseId && p.leagueDay === s.day)
    this.phase = named ?? (Number.isFinite(s.day) && s.day > 0 ? phaseAt(s.day) : this.phase)
    this.clock = s.clock ? { minutesPerDay: s.clock.minutesPerDay, day0: this.phase.leagueDay, t0: now } : null
  }

  /** The saved Market Stock, if it is this league's and this build's. Its clocks (listed, expiry, next buyer, reprice) move
   *  on by the time the server was off, so the market goes on as it stopped instead of selling and expiring all at once. */
  private restoreStock(s: MarketState, now: number): boolean {
    if (!this.store || s.seed !== this.seed || s.build !== buildKey() || process.env.LE_FRESH_STOCK === '1') return false
    const rows = this.store.loadStock()
    if (!rows.length) return false
    const shift = Math.max(0, now - s.savedAt)
    for (const { offer: o, buyer } of rows) {
      o.indexedAt += shift; o.expiresAt += shift
      if (o.sellAt !== undefined) o.sellAt += shift
      if (o.repriceAt !== undefined) o.repriceAt += shift
      if (buyer) this.nextBuyer.set(o.id, buyer)
      this.offers.set(o.id, o) // written back with the moved clocks at the first save
    }
    this.rng = new Rng(s.rng)
    this.logWait = s.logWait
    this.restockCarry = s.restockCarry
    for (const [id, buyer, until] of s.reservations ?? []) if (this.offers.has(id)) this.securedInGame.set(id, { buyer, until: until + shift })
    return true
  }

  /** The exact league day at a time (the League Clock runs on between ticks; earlier times count back along it). */
  leagueDayAt(now: number): number { return Math.max(0, this.dayNow(now)) }

  /** The exact league day now (the League Clock runs on between ticks). */
  private dayNow(now: number): number {
    return this.clock ? this.clock.day0 + (now - this.clock.t0) / (this.clock.minutesPerDay * 60_000) : this.phase.leagueDay
  }

  /** Writes what changed since the last save in one transaction; called every tick and after every purchase. */
  save(now = Date.now()): void {
    if (!this.store) return
    const named = !this.clock && phaseTable.phases.some(p => p.id === this.phase.id)
    const day = this.dayNow(now)
    const state: MarketState = {
      v: STOCK_VERSION, build: buildKey(), seed: this.seed!, phaseId: named ? this.phase.id : `day:${day}`, day,
      clock: this.clock ? { minutesPerDay: this.clock.minutesPerDay } : null,
      savedAt: now, rng: this.rng.state, logWait: this.logWait, restockCarry: this.restockCarry,
      reservations: [...this.securedInGame].filter(([, r]) => r.until > now).map(([id, r]) => [id, r.buyer, r.until]),
    }
    this.store.flush(state, id => this.nextBuyer.get(id))
  }

  // ---- pricing helpers ----
  /** A price as players write it: whole numbers only. Divines when whole divines are within 5% of the value
   *  (so 1.5 div stays 183c instead of jumping to 2 div), otherwise chaos. */
  toPrice(chaos: number): Price {
    const div = this.rates.chaosPer('divine')
    if (chaos >= currencyTable.divineDisplayThresholdChaos && div > 0) {
      const d = Math.round(chaos / div)
      if (d >= 1 && Math.abs(d * div - chaos) <= chaos * PRICE_ROUNDING) return { amount: d, currency: 'divine' }
    }
    return { amount: Math.max(1, Math.round(chaos)), currency: 'chaos' }
  }
  toChaos(p: Price): number { return p.amount * this.rates.chaosPer(p.currency) }

  /** Fair Value with the supply feedback's scarcity factor (ADR 0008), as of the market's time (the last tick). */
  fairValue(item: Item): number {
    const v = fairValueChaos(item, this.phase) * this.feedback.scarcity(item, this.now) * this.events.priceFactor(item, this.now)
    // Floors in divines (specials.json): premium bases, Delve-only mods, alternate art and bugged items.
    const floor = Math.max(floorDivines(item), reasonFloorDivines(item))
    return floor > 0 ? Math.max(v, floor * this.rates.chaosPer('divine')) : v
  }

  /** Starts a market event now (dev, or forced by kind); null when no target fits. */
  startEvent(kind?: string, now = Date.now()): MarketEvent | null {
    const e = this.events.maybeStart(this.rng, now, this.phase.leagueDay, kind)
    if (e) { this.saveEvents(); this.onEvent?.(e) }
    return e
  }
  private saveEvents(): void {
    if (!this.store) return
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('events', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(this.events.state))
  }

  /** A flooding event lists extra copies of its unique, in proportion to the restock and its strength. */
  private floodSupply(now: number, elapsedMs: number): void {
    for (const { e, extra } of this.events.floods(now)) {
      if (e.target.type !== 'unique') continue
      const u = catalogUniques.find(x => x.name === e.target.name && (!e.target.base || x.base === e.target.base)) ?? catalogUniques.find(x => x.name === e.target.name)
      if (!u) continue
      // A unique's usual share of the restock is tiny; a flood lists about one copy per few minutes at its peak.
      let carry = (this.floodCarry.get(e.id) ?? 0) + extra * 0.25 * elapsedMs / 60_000
      while (carry >= 1) { carry -= 1; this.addGenerated(now, rollUnique(this.rng, u, this.phase)) }
      this.floodCarry.set(e.id, carry)
    }
  }
  /** The market's time: the last tick's (the offline simulation runs its own clock). */
  private now = Date.now()

  /** When a simulated buyer takes the offer at its current price (sellAt), and which Buyer Type; none: it only waits. */
  private scheduleSale(o: Offer, now: number): void {
    const s = sampleSale(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)
    if (s) { o.sellAt = now + s.waitMs; this.nextBuyer.set(o.id, s.buyer) } else { delete o.sellAt; this.nextBuyer.delete(o.id) }
    if (generated(o) && this.offers.has(o.id)) this.store?.changed(o)
  }
  /** The Buyer Type that takes each offer at its sellAt. */
  private nextBuyer = new Map<string, string>()

  // ---- stock ----
  private generatedCount(): number { let n = 0; for (const o of this.offers.values()) if (!o.seller) n++; return n }
  /** The Market Stock target: the phase's, capped by the mod's "Max market offers". */
  stockTarget(): number { return Math.min(this.phase.stockSize, maxOffers()) }
  /** How much smaller the capped market is than the phase's (1: not capped): restock and unique copies shrink with it,
   *  so a smaller market turns over at the same pace and keeps the phase's mix. */
  private stockRatio(): number { return this.phase.stockSize > 0 ? this.stockTarget() / this.phase.stockSize : 1 }

  /** A saved stock above a (newly lowered) cap: the offers that would expire first leave at once, so a lower cap helps
   *  right after the restart instead of after the offers' lifetime. */
  private trimStock(): void {
    // Not capped: a filled market lists its uniques on top of the target (listUniques), which must stay.
    if (this.stockRatio() >= 1) return
    const cap = Math.round(this.stockTarget() * 1.1)
    const gen = [...this.offers.values()].filter(o => generated(o) && !this.securedInGame.has(o.id))
    if (gen.length <= cap) return
    gen.sort((a, b) => a.expiresAt - b.expiresAt)
    for (const o of gen.slice(0, gen.length - cap)) { this.offers.delete(o.id); this.nextBuyer.delete(o.id) }
  }

  /** `initial`: part of a freshly filled market, so already listed for a while (spread over the offer lifetime). */
  private addGenerated(now: number, forced?: Item, initial = false): void {
    // Farmers (farmers.json): a share of what is listed comes from players who run one kind of content, or craft.
    const farmed = forced || this.rng.next() >= farmerTable.share ? null : farmItem(this.rng, this.phase, initial ? 0.33 : 1)
    const unique = forced ?? farmed?.item ?? (this.rng.next() < this.phase.uniqueShare ? generateUnique(this.rng, this.phase) : null)
    // Skill and support gems: a poe.ninja variant (generation.json gemShare of the rest).
    const gem = unique ? null : this.rng.next() < (generation.gemShare ?? 0) ? generateGem(this.rng, this.phase) : null
    // A seller lists what has a reason to sell (reasons.ts): most junk asking real money, and boots without movement
    // speed, never reach the market; another item is drawn in their place.
    let item = unique ?? gem ?? generateItem(this.rng, this.phase)
    for (let t = 0; t < 6 && !unique && !gem && !wouldList(this.rng, item, fairValueChaos(item, this.phase)); t++) item = generateItem(this.rng, this.phase)
    // Boots that still have no movement speed: most sellers would have rolled or crafted it first (curation.json bootsAddMs).
    if (!unique && !gem && needsMovementSpeed(item) && this.rng.next() < (curation.bootsAddMs ?? 0)) addMovementSpeed(this.rng, item)
    // Rare finds (specials.json): alternate art, Reflecting Mist halves, bugged items.
    if (!forced) applySpecials(this.rng, item)
    let fair = this.fairValue(item)
    // Dear items come ready for sale (curation.json forSale): linked, qualitied, coloured sockets.
    if (!forced && this.readyForSale(item, fair)) fair = this.fairValue(item)
    // Seller Types (ADR 0008) price around Fair Value: undercutters, fair, greedy and clueless sellers.
    const st = pickSeller(this.rng, this.phase.leagueDay)
    // Sellers also read the market: what sells fast is asked higher, what waits lower (sellers.json demandPricing).
    const minutes = expectedMinutes(item, fair, fair, this.phase)
    const price = this.toPrice(Math.max(1, fair * askingFactor(this.rng, st, item) * demandMarkup(minutes, this.marketMinutes(minutes)) * (farmed?.markup ?? 1), this.farmedFloor(farmed)))
    const lifetime = this.phase.offerLifetimeHours * HOUR
    // Ages skew young (most items sell or get repriced soon), with a tail up to the lifetime.
    const age = initial ? lifetime * Math.pow(this.rng.next(), 1.6) : 0
    const o: Offer = {
      id: item.id, item, price, priceChaos: this.toChaos(price), fairValueChaos: fair, seller: null,
      indexedAt: now - age, expiresAt: now - age + lifetime, merchant: this.merchants.pick(), sellerType: st.id, ...(farmed ? { farmer: farmed.farmer } : {}),
      ...(st.reprice ? { repriceAt: now + st.reprice.afterHours * HOUR * (initial ? this.rng.next() : 1) } : {}),
    }
    this.scheduleSale(o, now)
    this.offers.set(item.id, o)
    // Bulk (a farmer's unidentified gambles): the same seller lists more copies at the same price.
    for (const x of farmed?.extra ?? []) {
      const b: Offer = { ...o, id: x.id, item: x, fairValueChaos: this.fairValue(x) }
      delete b.sellAt
      this.scheduleSale(b, now)
      this.offers.set(x.id, b)
    }
  }

  /** curation.json forSale for one listing; true when it changed the item. */
  private readyForSale(item: Item, fairChaos: number): boolean {
    const base = baseByName.get(item.baseType)
    const max = base?.sockets ? Math.min(base.sockets, base.w * base.h, 6) : 0
    return prepareForSale(this.rng, item, fairChaos / this.rates.chaosPer('divine'), max, base?.req ?? { str: 0, dex: 0, int: 0 })
  }

  /** A mirror-tier crafter's least asking price: minDivines, toward upToMirrors Mirrors of Kalandra by `towardTop`. */
  private farmedFloor(f: { minDivines?: number; upToMirrors?: number; towardTop?: number } | null): number {
    if (!f?.minDivines) return 0
    const low = f.minDivines * this.rates.chaosPer('divine'), high = (f.upToMirrors ?? 0) * this.rates.chaosPer('mirror')
    return high > low ? low * Math.pow(high / low, f.towardTop ?? 0) : low
  }

  /** Lists a given item as a generated Offer (offline simulation: supply shocks). */
  addGeneratedItem(item: Item, now = Date.now()): void { this.addGenerated(now, item) }

  /** Typical wait (geometric mean, running) of what is listed now: the reference sellers compare an item against. */
  private logWait = { mean: 0, n: 0 }
  private marketMinutes(minutes: number): number | undefined {
    if (Number.isFinite(minutes)) {
      const x = Math.log(Math.max(minutes, 1e-6)), w = this.logWait
      w.n++
      w.mean += (x - w.mean) / Math.min(w.n, 2000) // running mean, then a slow EMA as the league moves on
    }
    return this.logWait.n >= 20 ? Math.exp(this.logWait.mean) : undefined
  }

  /** A simulated buyer takes a generated Offer: it leaves the stock, a new one is listed in its place. */
  private sellGenerated(o: Offer): void {
    this.offers.delete(o.id)
    this.feedback.recordSale(o.item)
    this.restockCarry += 1
    const b = this.nextBuyer.get(o.id) ?? '?'
    this.nextBuyer.delete(o.id)
    this.logSale(o, `${b} (simulated)`, 'simulated')
    this.soldByBuyer.set(b, (this.soldByBuyer.get(b) ?? 0) + 1)
    this.onSimulatedSale?.(o, b)
  }

  /** The Seller Type lowers an unsold generated Offer's price; buyers see the new price. */
  private reprice(o: Offer, now: number): void {
    const st = sellerType(o.sellerType)
    // Oversupplied (scarcity < 1): the item is worth less now, and sellers lower sooner.
    const s = this.feedback.scarcity(o.item), over = this.feedback.cfg.oversupply
    const next = repricedChaos(st, o.priceChaos, o.fairValueChaos * Math.min(1, s))
    if (next === undefined || !st?.reprice) { delete o.repriceAt; return }
    o.price = this.toPrice(next); o.priceChaos = this.toChaos(o.price)
    o.repriceAt = now + st.reprice.afterHours * HOUR * (over && s < 1 ? Math.pow(s, over.repriceSpeedExponent) : 1)
    this.scheduleSale(o, now)
  }

  /** One supply feedback cycle, saved with the Market Stock. */
  private feedbackCycle(now: number): void {
    const listed: Item[] = []
    for (const o of this.offers.values()) if (!o.seller) listed.push(o.item)
    this.feedback.cycle(listed, now)
    // Seller exit: on an oversupplied slot some sellers give up and vendor what does not sell.
    const over = this.feedback.cfg.oversupply
    if (over) for (const [id, o] of this.offers) {
      if (o.seller || o.item.rarity === 'unique' || o.item.rarity === 'gem' || this.reservation(id, now)) continue
      const w = this.feedback.slotWeight(o.item.slot)
      if (w < over.exitBelowWeight && this.rng.next() < over.exitRate * (1 - w)) { this.offers.delete(id); this.nextBuyer.delete(id) }
    }
    this.saveFeedback()
  }
  private saveFeedback(): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('feedback', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(this.feedback.state))
  }

  fillStock(now = Date.now()): void {
    for (let n = this.generatedCount(), target = this.stockTarget(); n < target; n++) this.addGenerated(now, undefined, true)
    this.listUniques(now)
  }

  /** Copies of each unique on a freshly filled market: Poisson around the phase's uniqueCopies times the chance it has
   *  turned up by now (league.ts), so no Mageblood on day 1 but a few after a week. */
  private listUniques(now: number): void {
    if (process.env.LE_ALL_UNIQUES === '1') return this.ensureAllUniques(now, true)
    const L = league()
    for (const u of catalogUniques) {
      const n = poisson(this.rng, this.phase.uniqueCopies * this.stockRatio() * L.uniqueAvailability(u.name, u.weight, this.phase.leagueDay))
      for (let i = 0; i < n; i++) this.addGenerated(now, rollUnique(this.rng, u, this.phase), true)
    }
  }

  /** LE_ALL_UNIQUES=1: every unique of the Item Catalog is always on sale at least once (ignores the league). */
  private ensureAllUniques(now: number, initial = false): void {
    const listed = new Set<string>()
    for (const o of this.offers.values()) if (!o.seller && o.item.rarity === 'unique') listed.add(`${o.item.name}|${o.item.baseType}`)
    for (const u of catalogUniques) if (!listed.has(`${u.name}|${u.base}`)) this.addGenerated(now, rollUnique(this.rng, u, this.phase), initial)
  }

  /** The league seed (league.ts roll). */
  get leagueSeed(): number { return this.seed! }
  private storeSeed(seed: number): number {
    this.db.prepare("INSERT INTO meta (key, value) VALUES ('leagueSeed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(seed))
    return seed
  }

  /** A new offline league: a new roll (meta, luck, retention, first appearances) and a fresh market at this phase.
   *  Profiles' items, wallets and own listings stay. */
  newLeague(seed = randomSeed()): void {
    this.seed = this.storeSeed(seed)
    setLeague(new League(seed))
    this.merchants = new MerchantPool(new Rng(seed ^ 0x5eed), 2500)
    this.feedback.reset()
    this.saveFeedback()
    this.setPhase(this.phase.id)
  }

  /** A named phase (phases.json) or any league day ("day:12", "12"): the market is regenerated for it. */
  setPhase(id: string): void {
    const p = resolvePhase(id)
    if (!p) throw new MarketError(`unknown phase ${id} (use ${phaseTable.phases.map(x => x.id).join(', ')} or day:N)`)
    this.phase = p
    this.logWait = { mean: 0, n: 0 }
    if (this.clock) this.clock = { ...this.clock, day0: p.leagueDay, t0: Date.now() } // the League Clock runs on from here
    this.rates.setDay(p.leagueDay)
    this.store?.clear()
    for (const [id, o] of this.offers) if (!o.seller) this.offers.delete(id)
    this.rng = new Rng(this.seed! ^ Math.imul(p.leagueDay, 0x9e3779b1))
    this.fillStock()
    this.save()
  }

  /** League Clock (dev): the league day runs on, `minutesPerDay` real minutes per league day from `day0` at `t0`. */
  clock: { minutesPerDay: number; day0: number; t0: number } | null = null
  setClock(minutesPerDay: number | null, day = this.phase.leagueDay, now = Date.now()): void {
    this.clock = minutesPerDay && minutesPerDay > 0 ? { minutesPerDay, day0: day, t0: now } : null
    if (Math.abs(day - this.phase.leagueDay) > 1e-9) this.advanceTo(day)
    this.save(now)
  }

  // ---- market time (the League Clock for players: /letrade day, speed, time reset) ----
  /** Market time now: the league day, its phase, and how fast it runs (x real time; 0 = stopped). */
  timeNow(now = Date.now()): { day: number; phase: string; label: string; speed: number } {
    return { day: this.leagueDayAt(now), phase: this.phase.id, label: this.phase.label, speed: this.clock ? 1440 / this.clock.minutesPerDay : 0 }
  }
  /** Market time runs `speed` times real time from the current day (1 = a league day per real day; 0 stops it). */
  setSpeed(speed: number, now = Date.now()): void {
    if (!(speed >= 0) || speed > 100000) throw new MarketError('speed must be 0 (stopped) or more')
    this.setClock(speed > 0 ? 1440 / speed : null, this.leagueDayAt(now), now)
  }
  /** Moves market time to a league day at the same speed. `fresh` builds a new market for that day (slow on a big one);
   *  otherwise the listed items age out on their own and new listings follow the day. */
  setDay(day: number, fresh = false, now = Date.now()): void {
    if (!(day >= 1) || day > 365) throw new MarketError('the day must be 1 to 365')
    const minutesPerDay = this.clock?.minutesPerDay ?? null
    if (fresh) { this.setPhase(`day:${day}`); this.setClock(minutesPerDay, day, Date.now()) } else this.setClock(minutesPerDay, day, now)
  }
  /** A small key/value the server keeps beside the market (meta table). */
  metaGet(key: string): string | undefined {
    if (!this.db) return undefined
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value
  }
  metaSet(key: string, value: string): void {
    this.db?.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /** Moves the league to another day without regenerating the stock (League Clock): new offers, prices and buyers
   *  follow the new day, the listed ones age out on their own. */
  advanceTo(day: number): void {
    this.phase = phaseAt(day)
    this.rates.setDay(day) // poe.ninja rates between two days are interpolated (ninja.ts seriesAt)
  }

  // ---- living market ----
  /** Where the revaluation goes on next (insertion order of the offers; restarts at the end). */
  private revalueCursor: Iterator<Offer> | null = null
  /** Offers valued again since start, and how many of them the seller repriced (diagnostics, tests). */
  readonly living = { revalued: 0, repriced: 0 }

  /**
   * One slice of the living market (selling.json living): listed generated offers are valued again at today's market,
   * so that over revalueMinutes each one is. A Fair Value that moved past the threshold makes its seller react: a
   * falling market is followed, a rising one only sometimes (the rest are deals); the next simulated buyer is drawn
   * again at the new price and value.
   */
  private revalue(now: number, elapsedMs: number): void {
    const cfg = selling.living
    if (!cfg || cfg.revalueMinutes <= 0) return
    const generatedNow = this.offers.size // close enough: Listings are few
    let n = Math.ceil(generatedNow * elapsedMs / (cfg.revalueMinutes * 60_000))
    let restarted = false
    while (n > 0) {
      this.revalueCursor ??= this.offers.values()
      const next = this.revalueCursor.next()
      if (next.done) { this.revalueCursor = null; if (restarted) break; restarted = true; continue }
      const o = next.value
      if (o.seller || o.game || !this.offers.has(o.id) || this.reservation(o.id, now)) continue
      n--
      this.living.revalued++
      const fair = this.fairValue(o.item)
      const r = fair / o.fairValueChaos
      if (!(Number.isFinite(r) && r > 0) || Math.abs(Math.log(r)) < Math.log(1 + cfg.threshold)) continue
      o.fairValueChaos = fair
      if (r < 1 || this.rng.next() < cfg.raiseChance) {
        const price = this.toPrice(Math.max(1, o.priceChaos * r))
        if (price.amount !== o.price.amount || price.currency !== o.price.currency) {
          o.price = price; o.priceChaos = this.toChaos(price)
          this.living.repriced++
        }
      }
      this.scheduleSale(o, now) // also saves it (stock store)
    }
  }

  // ---- sales log (dev: who bought what at which price) ----
  /** The last sales of every kind, newest last (in memory, LE_SALES_LOG entries, default 500). */
  readonly salesLog: SaleLogEntry[] = []
  private logSale(o: Offer, buyer: string, kind: SaleLogEntry['kind'], now = Date.now()): void {
    const it = o.item
    this.salesLog.push({
      at: now, kind, item: [it.name, it.baseType].filter((x, i, a) => x && a.indexOf(x) === i).join(' '), rarity: it.rarity ?? 'rare', slot: it.slot,
      price: o.price, priceChaos: o.priceChaos, fairValueChaos: o.fairValueChaos, buyer,
      seller: o.seller ?? (o.merchant ? `${o.merchant.character} (${farmerLabel(o.farmer) ?? o.sellerType ?? 'generated'})` : o.sellerType ?? 'generated'),
      listedMinutes: Math.round((now - o.indexedAt) / 60_000), leagueDay: this.phase.leagueDay,
    })
    this.store?.sale(this.salesLog[this.salesLog.length - 1])
    this.history.record(it, o.priceChaos, now)
    const cap = salesCap()
    if (this.salesLog.length > cap) this.salesLog.splice(0, this.salesLog.length - cap)
  }

  /** Called every few seconds: expire, restock, simulated buyers. */
  tick(now = Date.now(), elapsedMs = selling.tickSeconds * 1000): void {
    this.now = now
    for (const [id, o] of this.offers) {
      // Merchant Tab Listings never expire; a simulated buyer's sale goes through the game (ASYNC-TRADE.md phase B).
      // A reserved offer (Travel to Hideout) waits for its buyer: no simulated buyer, no expiry meanwhile.
      const reserved = this.securedInGame.size > 0 && !!this.reservation(id, now)
      if (o.game) { if (o.sellAt !== undefined && o.sellAt <= now && !reserved) void this.sellGameListing(o, now); continue }
      if (reserved) continue
      if (o.sellAt !== undefined && o.sellAt <= now && !this.delivering.has(id)) {
        if (o.seller) { this.logSale(o, `${pickBuyer(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)} (simulated)`, 'listing', now); this.completeSale(o, now) }
        else this.sellGenerated(o)
      } else if (o.expiresAt <= now) {
        this.offers.delete(id)
        if (o.seller) { this.bridge.deliverItem(o.seller, o.item); this.db.prepare('DELETE FROM listings WHERE id = ?').run(id) }
      } else if (!o.seller && o.repriceAt !== undefined && o.repriceAt <= now) this.reprice(o, now)
    }
    if (this.feedback.due(now)) this.feedbackCycle(now)
    if (this.store) { const e = this.events.maybeStart(this.rng, now, this.phase.leagueDay); if (e) { this.saveEvents(); this.onEvent?.(e) } }
    this.floodSupply(now, elapsedMs)
    if (this.clock) {
      const day = this.clock.day0 + (now - this.clock.t0) / (this.clock.minutesPerDay * 60_000)
      if (day - this.phase.leagueDay >= 0.05) this.advanceTo(day)
    }
    this.restockCarry += (this.phase.restockPerMinute * this.stockRatio() * elapsedMs) / 60_000
    const cap = Math.round(this.stockTarget() * 1.1)
    // Count once per tick (each added offer is one more), not once per restocked offer: O(n) instead of O(n x k).
    let count = this.restockCarry >= 1 ? this.generatedCount() : 0
    while (this.restockCarry >= 1) {
      this.restockCarry -= 1
      if (count < cap) { this.addGenerated(now); count++ }
    }
    if (process.env.LE_ALL_UNIQUES === '1') this.ensureAllUniques(now)
    this.revalue(now, elapsedMs)
    this.save(now)
  }

  // ---- Purchase ----
  /** Checks an offer can be bought by the profile; returns it and the wallet after paying. */
  private checkPurchase(profile: string, offerId: string): { o: Offer; wallet: Wallet } {
    const o = this.offers.get(offerId)
    if (!o || this.delivering.has(offerId) || this.sellingInGame.has(offerId) || this.securedBySomeoneElse(offerId, profile)) throw new MarketError('offer no longer available', 404)
    if (o.game) throw new MarketError(`this item lies in ${o.game.character}'s Merchant Tab: buy it in game (The Market / their hideout)`, 409)
    if (o.seller === profile) throw new MarketError('cannot buy your own listing')
    const wallet = pay(this.bridge.getWallet(profile), o.priceChaos, this.rates)
    if (!wallet) throw new MarketError('not enough currency', 402)
    return { o, wallet }
  }

  /** Simulated Inventory: the item goes into the profile's simulated inventory. */
  purchase(profile: string, offerId: string): Offer {
    const { o, wallet } = this.checkPurchase(profile, offerId)
    this.offers.delete(offerId)
    this.bridge.setWallet(profile, wallet)
    this.bridge.deliverItem(profile, o.item)
    this.logSale(o, profile, 'profile')
    if (o.seller) this.completeSale(o)
    this.save() // at once: a bought offer must not come back after a crash
    return o
  }

  /**
   * With a game connection the item is given to the character (profile = character name) first, and only when the
   * game confirms it the offer is taken and paid; a refused give (not in game, inventory full) changes nothing.
   */
  async purchaseAsync(profile: string, offerId: string): Promise<{ offer: Offer; message?: string }> {
    if (!this.giver) return { offer: this.purchase(profile, offerId) }
    const { o } = this.checkPurchase(profile, offerId)
    this.delivering.add(offerId)
    try {
      const r = await this.giver.give(profile, o.item)
      if (!r.ok) throw new MarketError(`not delivered: ${r.message}`, 409)
      // Pay with the wallet as it is now (it may have changed while the game answered).
      const wallet = pay(this.bridge.getWallet(profile), o.priceChaos, this.rates)
      if (wallet) this.bridge.setWallet(profile, wallet)
      this.offers.delete(offerId)
      this.logSale(o, profile, 'profile')
      if (o.seller) this.completeSale(o)
      this.save()
      return { offer: o, message: r.message }
    } finally { this.delivering.delete(offerId) }
  }

  // ---- Listings ----
  /** Mean time until a simulated buyer takes a Listing; see selling.json. */
  expectedSaleMinutes(item: Item, priceChaos: number, fair: number): number {
    return expectedMinutes(item, priceChaos, fair, this.phase)
  }

  list(profile: string, itemId: string, price: Price, now = Date.now()): Offer {
    if (!Number.isInteger(price.amount)) throw new MarketError('prices are whole numbers (e.g. 3 divine or 450 chaos)')
    const priceChaos = this.toChaos(price)
    if (!(price.amount > 0) || priceChaos < selling.minPriceChaos) throw new MarketError(`minimum price is ${selling.minPriceChaos} chaos`)
    if (!currencyTable.currencies.some(c => c.id === price.currency)) throw new MarketError(`unknown currency ${price.currency}`)
    const item = this.bridge.takeItem(profile, itemId)
    if (!item) throw new MarketError('item not in inventory', 404)
    delete item.equipped; delete item.equippedX // a listed item leaves the character
    const fair = this.fairValue(item)
    // No buyer expected at this price and league stage: the listing only expires.
    const mean = this.expectedSaleMinutes(item, priceChaos, fair)
    const wait = Number.isFinite(mean) ? this.rng.exp(mean) * 60_000 : undefined
    const offer: Offer = {
      id: randomUUID(), item, price, priceChaos, fairValueChaos: fair, seller: profile,
      indexedAt: now, expiresAt: now + selling.expiryHours * HOUR, ...(wait !== undefined ? { sellAt: now + wait } : {}),
    }
    this.offers.set(offer.id, offer)
    this.db.prepare('INSERT INTO listings (id, offer) VALUES (?, ?)').run(offer.id, JSON.stringify(offer))
    return offer
  }

  // ---- Merchant Tab Listings (LE mode, ADR 0005, ASYNC-TRADE.md phase A) ----
  /**
   * Makes the Listings of one account's Merchant Tab in one league match its snapshot: priced items are listed (seller =
   * the character), repriced ones get the new price, the ones that left the tab or lost their price are dropped. They never
   * expire and stay while the character is offline. Returns what could not be listed, with why.
   */
  syncMerchantTab(s: MerchantSnapshot, now = Date.now()): { listed: number; skipped: string[] } {
    const skipped: string[] = []
    const prefix = `game:${s.account}@${s.league}:`
    const wanted = new Map<string, MerchantSnapshot['items'][number]>()
    for (const e of s.items) if (e.price) wanted.set(prefix + e.itemId, e)
    for (const [id, o] of this.offers) {
      if (o.game && o.game.account === s.account && o.game.league === s.league && !wanted.has(id)) this.dropListing(id)
    }
    for (const [id, e] of wanted) {
      const price = e.price!
      const known = this.offers.get(id)
      if (!Number.isInteger(price.amount) || price.amount <= 0) { skipped.push(`${e.item.name ?? e.item.baseName}: prices are whole numbers`); continue }
      const priceChaos = this.toChaos(price)
      if (priceChaos < selling.minPriceChaos) { if (known) this.dropListing(id); skipped.push(`${e.item.name ?? e.item.baseName}: minimum price is ${selling.minPriceChaos} chaos`); continue }
      const game = { account: s.account, league: s.league, character: s.character, itemId: e.itemId, tab: e.tab, note: e.note ?? '' }
      if (known) {
        if (known.price.amount === price.amount && known.price.currency === price.currency && known.seller === s.character && known.game?.tab === e.tab) continue
        const mean = this.expectedSaleMinutes(known.item, priceChaos, known.fairValueChaos)
        const wait = Number.isFinite(mean) ? this.rng.exp(mean) * 60_000 : undefined
        const { sellAt: _old, ...rest } = known
        const updated: Offer = { ...rest, price, priceChaos, seller: s.character, game, ...(wait !== undefined ? { sellAt: now + wait } : {}) }
        this.offers.set(id, updated)
        this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(id, JSON.stringify(updated))
        continue
      }
      let item: Item
      try { item = fromGameItem(e.item, id) }
      catch (err) { if (err instanceof GameItemError) { skipped.push(err.message); continue } throw err }
      const fair = this.fairValue(item)
      const mean = this.expectedSaleMinutes(item, priceChaos, fair)
      const wait = Number.isFinite(mean) ? this.rng.exp(mean) * 60_000 : undefined
      const offer: Offer = {
        id, item, price, priceChaos, fairValueChaos: fair, seller: s.character, game,
        indexedAt: now, expiresAt: NEVER, ...(wait !== undefined ? { sellAt: now + wait } : {}),
      }
      this.offers.set(id, offer)
      this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(id, JSON.stringify(offer))
    }
    let listed = 0
    for (const o of this.offers.values()) if (o.game && o.game.account === s.account && o.game.league === s.league) listed++
    // The layout for the inventory page: listed items show their Listing's item, the others are read for display only.
    const known = this.merchantShops.get(`${s.account}@${s.league}`)
    const items = s.items.map(e => {
      const offerId = this.offers.has(prefix + e.itemId) ? prefix + e.itemId : null
      let item: Item | null = offerId ? this.offers.get(offerId)!.item : known?.items.find(k => k.itemId === e.itemId && k.item)?.item ?? null
      if (!item) { try { item = fromGameItem(e.item, prefix + e.itemId) } catch { item = null } }
      return { itemId: e.itemId, tab: e.tab, x: e.x, y: e.y, note: e.note, offerId, item }
    })
    const tabs = s.tabs?.length ? s.tabs : [...new Set(s.items.map(e => e.tab))].sort((a, b) => a - b)
      .map(tab => ({ tab, name: `Merchant Tab ${tab + 1}`, position: tab, type: 2, colour: { r: 200, g: 140, b: 30 }, width: 12, height: 12 }))
    this.merchantShops.set(`${s.account}@${s.league}`, { account: s.account, league: s.league, character: s.character, tabs, items })
    return { listed, skipped }
  }

  /** Drops the Merchant Tab Listings of every account and league not in `keys` ("account@league"): their snapshot is gone. */
  dropMerchantTabsExcept(keys: Set<string>): number {
    for (const k of [...this.merchantShops.keys()]) if (!keys.has(k)) this.merchantShops.delete(k)
    let n = 0
    for (const [id, o] of this.offers) if (o.game && !keys.has(`${o.game.account}@${o.game.league}`)) { this.dropListing(id); n++ }
    return n
  }

  /** A simulated buyer takes a Merchant Tab Listing: the game takes the item and pays the seller's Earnings; only then is
   *  it sold here. "gone" (taken out or repriced meanwhile) drops it until the next snapshot; no answer retries later. */
  async sellGameListing(o: Offer, now = Date.now()): Promise<GameSaleAnswer | null> {
    if (!this.sellInGame || this.sellingInGame.has(o.id)) return null
    this.sellingInGame.add(o.id)
    try {
      const buyer = this.merchants.pick().character
      const r = await this.sellInGame(o, buyer)
      if (!this.offers.has(o.id)) return r
      if (r.ok) {
        this.offers.delete(o.id)
        this.db.prepare('DELETE FROM listings WHERE id = ?').run(o.id)
        this.logSale(o, `${buyer} (${pickBuyer(this.rng, o.item, o.priceChaos, o.fairValueChaos, this.phase)}, simulated)`, 'listing', now)
        this.feedback.recordSale(o.item)
        const it = o.item
        const sale: Sale = { id: o.id, profile: o.seller!, item: [it.name, it.baseType].filter(Boolean).join(' '), price: o.price, priceChaos: o.priceChaos, at: now }
        this.db.prepare('INSERT OR REPLACE INTO sales (id, profile, sale, at) VALUES (?, ?, ?, ?)').run(`${o.id}:${now}`, sale.profile, JSON.stringify(sale), now)
      } else if (r.code === 'gone') this.dropListing(o.id)
      else this.retryLater(o, now)
      return r
    } catch { this.retryLater(o, now); return null }
    finally { this.sellingInGame.delete(o.id) }
  }

  private retryLater(o: Offer, now: number): void {
    const later = { ...o, sellAt: now + GAME_SALE_RETRY_MS }
    this.offers.set(o.id, later)
    this.db.prepare('INSERT OR REPLACE INTO listings (id, offer) VALUES (?, ?)').run(o.id, JSON.stringify(later))
  }

  private dropListing(id: string): void {
    this.offers.delete(id)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(id)
  }

  cancelListing(profile: string, offerId: string): void {
    const o = this.offers.get(offerId)
    if (!o || o.seller !== profile) throw new MarketError('listing not found', 404)
    if (o.game) throw new MarketError('this listing lies in your Merchant Tab: take it out at Faustus (Manage Shop) in game', 409)
    this.offers.delete(offerId)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(offerId)
    this.bridge.deliverItem(profile, o.item)
  }

  // ---- Buying in the game (ADR 0006, ASYNC-TRADE.md phase C): the Market Hideout ----
  /**
   * What a simulated merchant sells, laid out as Merchant Tabs of 12 x 12 (first fit, oldest listing first), for Faustus's
   * "Purchase Items" in the Market Hideout. Each offer carries the item as an /item_give spec the mod builds it from;
   * offers the game cannot build yet (gems, legacy items) are left out with the reason.
   */
  merchantWindow(character: string, now = Date.now(), buyer = ''): MerchantWindow | null {
    // Reserved offers show only to the buyer who holds them.
    const offers = [...this.offers.values()]
      .filter(o => !o.seller && o.merchant?.character.toLowerCase() === character.toLowerCase() && !this.securedBySomeoneElse(o.id, buyer, now))
      .sort((a, b) => a.indexedAt - b.indexedAt)
    if (!offers.length) return null
    const W = 12, H = 12
    const tabs: { name: string; used: boolean[][]; items: MerchantWindowItem[] }[] = []
    const skipped: string[] = []
    const place = (w: number, h: number) => {
      for (const t of tabs) for (let x = 0; x + w <= W; x++) for (let y = 0; y + h <= H; y++) {
        let free = true
        for (let j = y; j < y + h && free; j++) for (let i = x; i < x + w && free; i++) if (t.used[j][i]) free = false
        if (free) { for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) t.used[j][i] = true; return { t, x, y } }
      }
      const t = { name: `Merchant Tab ${tabs.length + 1}`, used: Array.from({ length: H }, () => Array<boolean>(W).fill(false)), items: [] as MerchantWindowItem[] }
      tabs.push(t)
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) t.used[j][i] = true
      return { t, x: 0, y: 0 }
    }
    for (const o of offers) {
      let spec: GiveSpec
      try { spec = toGiveSpec(o.item) } catch (e) { if (e instanceof SpecError) { skipped.push(e.message); continue } throw e }
      const { t, x, y } = place(o.item.w, o.item.h)
      t.items.push({ offerId: o.id, x, y, w: o.item.w, h: o.item.h, price: o.price, spec, name: [o.item.name, o.item.baseType].filter(Boolean).join(' ') })
    }
    return { character: offers[0].merchant!.character, account: offers[0].merchant!.account, tabs: tabs.map(({ name, items }) => ({ name, items })), skipped }
  }

  private securedBySomeoneElse(offerId: string, buyer: string, now = Date.now()): boolean {
    const s = this.reservation(offerId, now)
    return !!s && s.buyer.toLowerCase() !== buyer.toLowerCase()
  }

  /** Who holds an offer now (Travel to Hideout or the game's secure), and until when; none when free. */
  reservation(offerId: string, now = Date.now()): { buyer: string; until: number } | undefined {
    const s = this.securedInGame.get(offerId)
    if (s && s.until <= now) { this.securedInGame.delete(offerId); return undefined }
    return s
  }

  /**
   * Reserves an offer for a buyer (ADR 0006): from "Travel to Hideout" on, only that buyer can buy it, in game or on the
   * site, and no simulated buyer takes it, until it is bought, released, the buyer travels to another item (one
   * reservation per buyer) or `holdMs` pass (selling.json reserveMinutes). Generated offers and Merchant Tab Listings.
   */
  secureInGame(offerId: string, buyer: string, holdMs = (selling.reserveMinutes ?? 10) * 60_000, now = Date.now()): Offer {
    const o = this.offers.get(offerId)
    if (!o || (o.seller && !o.game) || this.delivering.has(offerId) || this.sellingInGame.has(offerId)) throw new MarketError('offer no longer available', 404)
    if (this.securedBySomeoneElse(offerId, buyer, now)) throw new MarketError('Another player has secured that item, but not purchased it yet.', 409)
    const who = buyer.toLowerCase()
    for (const [id, s] of this.securedInGame) if (id !== offerId && s.buyer.toLowerCase() === who) this.securedInGame.delete(id)
    this.securedInGame.set(offerId, { buyer, until: now + holdMs })
    return o
  }

  /** The buyer's reservations end (left the hideout without buying); returns how many. */
  releaseAllOf(buyer: string): number {
    const who = buyer.toLowerCase()
    let n = 0
    for (const [id, s] of this.securedInGame) if (s.buyer.toLowerCase() === who) { this.securedInGame.delete(id); n++ }
    return n
  }

  /** The game has taken the buyer's currency and given the item: the offer leaves the Market Stock. */
  completeInGame(offerId: string, buyer: string): Offer {
    const o = this.offers.get(offerId)
    if (!o) throw new MarketError('offer no longer available', 404)
    if (this.securedBySomeoneElse(offerId, buyer)) throw new MarketError('secured by another player', 409)
    this.securedInGame.delete(offerId)
    this.offers.delete(offerId)
    this.logSale(o, buyer, 'game')
    this.save()
    return o
  }

  /** The purchase did not happen (no room, not enough currency): the offer is free again. */
  releaseInGame(offerId: string, buyer: string): void {
    if (!this.securedBySomeoneElse(offerId, buyer)) this.securedInGame.delete(offerId)
  }

  /** The Merchant Tabs of a Profile: the shops whose account or character has its name (case does not matter). */
  merchantShopsOf(profile: string): MerchantShop[] {
    const p = profile.toLowerCase()
    return [...this.merchantShops.values()].filter(m => m.account.toLowerCase() === p || m.character.toLowerCase() === p)
  }

  /** A Profile's Listings. A Merchant Tab Listing belongs to its character and to its account (the LE login name), so it
   *  shows whether the site was opened with the character's or the account's name (case does not matter there). */
  listingsOf(profile: string): Offer[] {
    const p = profile.toLowerCase()
    return [...this.offers.values()].filter(o => o.seller === profile
      || (o.game && (o.game.character.toLowerCase() === p || o.game.account.toLowerCase() === p)))
  }

  private completeSale(o: Offer, now = Date.now()): void {
    this.offers.delete(o.id)
    this.feedback.recordSale(o.item)
    this.paySeller(o)
    const it = o.item
    const sale: Sale = { id: o.id, profile: o.seller!, item: [it.name, it.baseType].filter(Boolean).join(' '), price: o.price, priceChaos: o.priceChaos, at: now }
    this.db.prepare('INSERT OR REPLACE INTO sales (id, profile, sale, at) VALUES (?, ?, ?, ?)').run(sale.id, sale.profile, JSON.stringify(sale), now)
  }

  /** The Profile's completed sales, newest first. */
  salesOf(profile: string, limit = 50): Sale[] {
    return (this.db.prepare('SELECT sale FROM sales WHERE profile = ? ORDER BY at DESC LIMIT ?').all(profile, limit) as { sale: string }[])
      .map(r => JSON.parse(r.sale) as Sale)
  }

  private paySeller(o: Offer): void {
    const seller = o.seller!
    const whole = Number.isInteger(o.price.amount)
    const w = whole ? receive(this.bridge.getWallet(seller), o.price.amount, o.price.currency)
      : receive(this.bridge.getWallet(seller), Math.round(o.priceChaos), 'chaos')
    this.bridge.setWallet(seller, w)
    this.db.prepare('DELETE FROM listings WHERE id = ?').run(o.id)
  }
}
