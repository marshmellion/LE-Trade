// LE.trade's own endpoints: Profiles, Simulated Inventory, Purchase, Listings, League Phase, rates.
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { InventoryBridge } from '../domain/bridge.ts'
import { phaseTable } from '../domain/data.ts'
import { explicitLines, implicitLines } from '../domain/catalog.ts'
import { itemJson } from './item-json.ts'
import { MarketError, type Market } from '../domain/market.ts'
import { SpecError, toGiveSpec } from '../domain/item-spec.ts'
import type { RateSource } from '../domain/rates.ts'
import type { Item, Offer, Price } from '../domain/types.ts'
import { fairValueChaos } from '../domain/valuation.ts'
import { historyLabel } from '../domain/history.ts'
import { EquipError, compareEquip, equip, slotsFor } from '../domain/equipment.ts'
import { LEAGUE, offerOfToken, toTradeResult } from './trade.ts'
import { pack } from './character-window.ts'
import { ExchangeError, type Exchange } from '../domain/exchange.ts'
import { openMarketConsole } from '../dev/open-console.ts'
import type { BridgeClient } from '../domain/localexile.ts'
import { buildRates } from '../domain/faustus.ts'
import { league } from '../domain/league.ts'

const lines = (item: Item) => [...implicitLines(item), ...explicitLines(item)]
const PROFILE_RE = /^[A-Za-z0-9_\- ]{1,32}$/

function fail(reply: FastifyReply, e: unknown) {
  if (e instanceof MarketError) return reply.code(e.status).send({ error: e.message })
  throw e
}

export function registerLeApi(app: FastifyInstance, market: Market, bridge: InventoryBridge, rates: RateSource, exchange: Exchange, mod: BridgeClient | null = null): void {
  // The item as the official item JSON (sections, tiers, flags) plus LE.trade's valuation and equip slots.
  const view = (item: Item) => ({ ...itemJson(item, LEAGUE), fairValueChaos: fairValueChaos(item, market.phase), slots: slotsFor(item) })
  const profileOf = (p: string, reply: FastifyReply) => {
    if (!PROFILE_RE.test(p)) { reply.code(400).send({ error: 'invalid profile name' }); return null }
    bridge.ensureProfile(p)
    return p
  }

  // Faustus's Currency Exchange (faustus.ts): the 3.29 economy at the League Clock's day, rolled per league. The bridge
  // mod publishes it to LocalExile's exchange (ExchangeRateStore.Publish) in place of live rates.
  app.get('/api/le/exchange-rates', async (_req, reply) => {
    const rates = buildRates(Date.now(), t => market.leagueDayAt(t), league().seed)
    return rates ?? reply.code(404).send({ error: 'no exchange data (data/ninja/<league>-exchange.json)' })
  })

  app.get('/api/le/state', async () => ({
    game: market.giver ? { connected: await market.giver.available(), bridge: mod ? await mod.ping() : null } : null,
    // day: the league day now (fractional, moves with the League Clock); phases: the named ones to jump to, with their day.
    phase: market.phase, day: market.leagueDayAt(Date.now()), phases: phaseTable.phases.map(p => ({ id: p.id, label: p.label, leagueDay: p.leagueDay })),
    rates: rates.all(), ratesSource: rates.source, ratesLeague: rates.league,
    offers: market.offers.size, profiles: bridge.listProfiles(),
  }))

  // New offline league: a new roll of meta prices, luck, retention and first appearances; the market is regenerated.
  app.post('/api/le/league', async () => { market.newLeague(); exchange.reset(); return { seed: market.leagueSeed, phase: market.phase } })
  app.put<{ Body: { phase: string } }>('/api/le/phase', async (req, reply) => {
    try { market.setPhase(req.body.phase); exchange.reset(); return { phase: market.phase } } catch (e) { return fail(reply, e) }
  })

  // ---- dev: sales log and League Clock (npm run le -w server -- help) ----
  // The Market console polls every 2 s: its requests stay out of the log.
  app.get<{ Querystring: { limit?: string; kind?: string; since?: string } }>('/api/le/dev/sales', { logLevel: 'warn' }, async req => {
    const limit = Number(req.query.limit ?? 50), since = Number(req.query.since ?? 0)
    const rows = market.salesLog.filter(s => (!req.query.kind || s.kind === req.query.kind) && s.at > since)
    return { leagueDay: market.phase.leagueDay, total: market.salesLog.length, sales: rows.slice(-limit) }
  })
  // ---- price history and market events (the site's charts and news) ----
  app.get<{ Querystring: { key?: string; hours?: string } }>('/api/le/history', { logLevel: 'warn' }, async (req, reply) => {
    const key = req.query.key ?? ''
    if (!/^(unique|gem|rare|class|base):.{1,80}$/.test(key)) return reply.code(400).send({ error: 'invalid key' })
    const hours = Math.min(24 * 30, Math.max(1, Number(req.query.hours ?? 168) || 168))
    return { key, label: historyLabel(key), points: market.history.series(key, hours) }
  })
  app.get('/api/le/events', { logLevel: 'warn' }, async () => {
    const now = Date.now()
    return { now, events: market.events.recent(now).map(e => ({ ...e, active: e.start <= now && e.end > now })) }
  })
  // Dev: start a market event now (kind: streamer, gemSpike, nerf, flood, meta; empty: any).
  app.post<{ Body: { kind?: string } }>('/api/le/dev/events', async (req, reply) => {
    const e = market.startEvent(req.body?.kind || undefined)
    return e ?? reply.code(409).send({ error: 'no event could start (unknown kind, or no target fits)' })
  })
  app.post('/api/le/dev/console', async () => ({ message: openMarketConsole(Number(process.env.PORT ?? 3000)) }))
  // Market time (the mod's /letrade day, speed, pause, time reset): the league day moves on at `speed` x real time.
  app.get('/api/le/time', { logLevel: 'warn' }, async () => market.timeNow())
  app.put<{ Body: { day?: number; fresh?: boolean; speed?: number; reset?: boolean } }>('/api/le/time', async (req, reply) => {
    try {
      const b = req.body ?? {}
      if (b.speed !== undefined) market.setSpeed(Number(b.speed))
      if (b.reset) market.setDay(1, !!b.fresh)
      else if (b.day !== undefined) market.setDay(Number(b.day), !!b.fresh)
      exchange.reset()
      return market.timeNow()
    } catch (e) { return fail(reply, e) }
  })
  app.get('/api/le/dev/clock', { logLevel: 'warn' }, async () => ({ phase: market.phase.id, leagueDay: market.phase.leagueDay, clock: market.clock }))
  app.put<{ Body: { minutesPerDay?: number | null; day?: number } }>('/api/le/dev/clock', async (req, reply) => {
    try { market.setClock(req.body.minutesPerDay ?? null, req.body.day); exchange.reset(); return { phase: market.phase.id, leagueDay: market.phase.leagueDay, clock: market.clock } }
    catch (e) { return fail(reply, e) }
  })

  app.get<{ Params: { profile: string } }>('/api/le/profiles/:profile', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    return {
      name: p, wallet: bridge.getWallet(p), items: bridge.getItems(p).map(view),
      listings: market.listingsOf(p).map(o => ({ ...toTradeResult(o), sellAt: o.sellAt, expiresAt: o.expiresAt, indexedAt: o.indexedAt, fairValueChaos: o.fairValueChaos, game: o.game ?? null })),
      sales: market.salesOf(p, 20),
    }
  })

  app.post<{ Params: { profile: string }; Body: { offerId: string } }>('/api/le/profiles/:profile/purchase', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const { offer, message } = await market.purchaseAsync(p, req.body.offerId)
      return { bought: toTradeResult(offer), wallet: bridge.getWallet(p), inGame: !!market.giver, message }
    } catch (e) { return fail(reply, e) }
  })

  app.post<{ Params: { profile: string }; Body: { itemId: string; price: Price } }>('/api/le/profiles/:profile/listings', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const o = market.list(p, req.body.itemId, req.body.price)
      return { listing: toTradeResult(o), expectedMinutes: market.expectedSaleMinutes(o.item, o.priceChaos, o.fairValueChaos) }
    } catch (e) { return fail(reply, e) }
  })

  app.delete<{ Params: { profile: string; id: string } }>('/api/le/profiles/:profile/listings/:id', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try { market.cancelListing(p, req.params.id); return { ok: true } } catch (e) { return fail(reply, e) }
  })

  // ---- Buying in the game (ADR 0006, phase C) ----
  // The mod asks what a simulated merchant sells (Faustus "Purchase Items" in the Market Hideout) and secures, completes or
  // releases an offer around the native purchase.
  app.get<{ Params: { character: string }; Querystring: { buyer?: string } }>('/api/le/game/merchant/:character', async (req, reply) => {
    const w = market.merchantWindow(req.params.character, Date.now(), req.query.buyer ?? '')
    return w ?? reply.code(404).send({ error: 'no such merchant (or nothing left to sell)' })
  })
  // Trade Market panel (phase D): "Travel to Hideout" sends the listing's hideout_token (the offer id); the mod asks where it
  // leads and travels like the web's button.
  // With ?buyer= the item is reserved for that character from here on (Travel to Hideout, ADR 0006).
  app.get<{ Params: { token: string }; Querystring: { buyer?: string } }>('/api/le/game/travel/:token', async (req, reply) => {
    const o = market.offers.get(offerOfToken(req.params.token))
    if (!o) return reply.code(404).send({ error: 'offer no longer available' })
    if (req.query.buyer) { try { market.secureInGame(o.id, req.query.buyer) } catch (e) { return fail(reply, e) } }
    return travelTarget(o)
  })
  // Trade Market panel (phase D): the game items behind fetched results, as /item_give specs the mod builds (0x01e5 payloads).
  app.get<{ Querystring: { ids?: string } }>('/api/le/game/offers', async (req) => {
    const ids = (req.query.ids ?? '').split(',').filter(Boolean).slice(0, 20)
    return {
      result: ids.map(id => {
        const o = market.offers.get(id)
        if (!o) return { offerId: id, error: 'gone' }
        try { return { offerId: id, spec: toGiveSpec(o.item), price: o.price } } catch (e) {
          if (e instanceof SpecError) return { offerId: id, error: e.message }
          throw e
        }
      }),
    }
  })
  app.post<{ Body: { offerId: string; buyer: string; holdMs?: number } }>('/api/le/game/secure', async (req, reply) => {
    try { const o = market.secureInGame(req.body.offerId, req.body.buyer, req.body.holdMs); return { ok: true, price: o.price } } catch (e) { return fail(reply, e) }
  })
  app.post<{ Body: { offerId: string; buyer: string } }>('/api/le/game/complete', async (req, reply) => {
    try {
      const o = market.completeInGame(req.body.offerId, req.body.buyer)
      app.log.info(`bought in game: ${o.item.name} by ${req.body.buyer} from ${o.merchant?.character}`)
      return { ok: true }
    } catch (e) { return fail(reply, e) }
  })
  // Without offerId: every reservation of the buyer ends (they left the hideout without buying).
  app.post<{ Body: { offerId?: string; buyer: string } }>('/api/le/game/release', async (req) => {
    if (req.body.offerId) { market.releaseInGame(req.body.offerId, req.body.buyer); return { ok: true, released: 1 } }
    return { ok: true, released: market.releaseAllOf(req.body.buyer) }
  })
  // "Travel to Hideout" (LE mode): the character goes to the seller's hideout - a player's own, or the Market Hideout for a
  // simulated merchant - where Faustus sells the item ("Purchase Items").
  app.post<{ Params: { profile: string }; Body: { offerId: string } }>('/api/le/profiles/:profile/travel', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    if (!mod) return reply.code(409).send({ error: 'not connected to the game' })
    const o = market.offers.get(req.body.offerId)
    if (!o) return reply.code(404).send({ error: 'offer no longer available' })
    // Reserved for the traveller from the click on (ADR 0006); the mod names the character it moves (the profile may be
    // the account name), and the reservation follows it there.
    try { market.secureInGame(o.id, p) } catch (e) { return fail(reply, e) }
    const r = await mod.request<{ character?: string }>('travel', { who: p, ...travelTarget(o) })
    if (!r.ok) { market.releaseInGame(o.id, p); return reply.code(409).send({ error: r.message }) }
    const character = r.data?.character
    if (character && character.toLowerCase() !== p.toLowerCase()) { market.releaseInGame(o.id, p); try { market.secureInGame(o.id, character) } catch { /* taken meanwhile */ } }
    const held = market.reservation(o.id)
    return { ok: true, message: r.message, reservedUntil: held ? new Date(held.until).toISOString() : null }
  })

  // Bulk exchange purchase: buys whole lots of an exchange offer.
  app.post<{ Params: { profile: string }; Body: { offerId: string; lots?: number | 'max' } }>('/api/le/profiles/:profile/exchange', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try {
      const lots = req.body.lots === 'max' ? 'max' : Math.max(1, Math.floor(Number(req.body.lots ?? 1)))
      const o = exchange.buy(p, req.body.offerId, lots)
      return { offer: o, wallet: bridge.getWallet(p) }
    } catch (e) {
      if (e instanceof ExchangeError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })

  // Equip (slot = official inventoryId, omitted = first fitting) or unequip (slot = null) an owned item.
  app.post<{ Params: { profile: string }; Body: { itemId: string; slot?: string | null } }>('/api/le/profiles/:profile/equip', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try { return { item: view(equip(bridge, p, req.body.itemId, req.body.slot)) } } catch (e) {
      if (e instanceof EquipError) return reply.code(400).send({ error: e.message })
      throw e
    }
  })

  // Drag & drop in the viewer: move a bag item to cell x/y of the Main Inventory (12x5), if it fits there.
  app.post<{ Params: { profile: string; itemId: string }; Body: { x: number; y: number } }>('/api/le/profiles/:profile/items/:itemId/move', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const all = bridge.getItems(p)
    const item = all.find(i => i.id === req.params.itemId)
    if (!item || item.equipped) return reply.code(404).send({ error: 'item not in inventory' })
    const x = Math.floor(Number(req.body?.x)), y = Math.floor(Number(req.body?.y))
    if (!(x >= 0 && y >= 0 && x + item.w <= 12 && y + item.h <= 5)) return reply.code(400).send({ error: 'does not fit there' })
    // Current layout of the other bag items; the target cells must be free.
    const placed = pack(all.filter(i => !i.equipped), 12, 5, true).placed.filter(o => o.item.id !== item.id)
    const hit = placed.some(o => x < o.x + o.item.w && o.x < x + item.w && y < o.y + o.item.h && o.y < y + item.h)
    if (hit) return reply.code(400).send({ error: 'cell is occupied' })
    // Pin the current layout so the others stay where they are.
    for (const o of placed) if (o.item.invX !== o.x || o.item.invY !== o.y) bridge.updateItem(p, { ...o.item, invX: o.x, invY: o.y })
    bridge.updateItem(p, { ...item, invX: x, invY: y })
    return { ok: true }
  })

  // Price hint for the sell dialog: Fair Value of an owned item.
  app.get<{ Params: { profile: string; itemId: string } }>('/api/le/profiles/:profile/items/:itemId/value', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const item = bridge.getItems(p).find(i => i.id === req.params.itemId)
    if (!item) return reply.code(404).send({ error: 'item not found' })
    return { fairValueChaos: fairValueChaos(item, market.phase), price: market.toPrice(fairValueChaos(item, market.phase)), slots: slotsFor(item), equipped: item.equipped ?? null, mods: lines(item),
      compare: item.equipped ? [] : compareEquip(bridge, p, item) }
  })
}

/** Where "Travel to Hideout" leads for an offer: a player's hideout (Merchant Tab listing) or the Market Hideout. */
function travelTarget(o: Offer) {
  return o.game
    ? { kind: 'player', owner: o.game.character, account: o.game.account, league: o.game.league, itemId: o.game.itemId }
    : { kind: 'market', owner: o.merchant?.character ?? '', offerId: o.id }
}
