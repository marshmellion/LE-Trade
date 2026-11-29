// Runs every trade-site filter and stat against a fresh market (phase from argv, default week4) and lists those that
// find nothing. Stats are split into "a catalog mod for an equippable can roll it" and "nothing in the catalog rolls it".
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { Exchange } from '../src/domain/exchange.ts'
import { registerTradeApi, search } from '../src/api/trade.ts'
import { catalogMods } from '../src/domain/catalog.ts'

const db = new DatabaseSync(':memory:')
const m = new Market(db, new SimulatedInventory(db), new RateSource(), 1)
m.setPhase(process.argv[2] ?? 'week4')
const app = Fastify()
registerTradeApi(app, m, new Exchange(db, new RateSource()) as never)
const get = async (u: string) => (await app.inject(u)).json().result
const filters = await get('/api/trade/data/filters'), stats = await get('/api/trade/data/stats')
const n = (query: object) => search(m, { query: { status: { option: 'any' }, ...query } } as never).length

const zero: string[] = []
for (const g of filters) for (const f of g.filters) {
  const block = (v: object) => ({ filters: { [g.id]: { filters: { [f.id]: v } } } })
  if (f.minMax && !n(block({ min: f.id === 'price' ? 0.1 : 1 }))) zero.push(`${g.id}.${f.id} min 1`)
  for (const o of f.option?.options ?? []) if (o.id != null && !n(block({ option: o.id }))) zero.push(`${g.id}.${f.id}=${o.id}`)
}
console.log('offers', m.offers.size)
console.log('filters with 0 hits:\n  ' + zero.join('\n  '))

// Trade stat ids any catalog mod line maps to.
const rollable = new Set<string>()
for (const mod of catalogMods.values()) for (const l of mod.lines) for (const t of l.trade) if (t) rollable.add(t)
const seenIn = new Map<string, number>()
for (const o of m.offers.values()) for (const id of Object.keys(o.item.stats ?? {})) seenIn.set(id, (seenIn.get(id) ?? 0) + 1)
for (const g of stats) {
  let total = 0, none = 0, rollNone: string[] = []
  for (const e of g.entries) {
    total++
    if (n({ stats: [{ type: 'and', filters: [{ id: e.id }] }] })) continue
    none++
    if (rollable.has(e.id)) rollNone.push(`${e.text} (${e.id})`)
  }
  console.log(`${g.id}: ${none}/${total} without hits, ${rollNone.length} of them rollable by a catalog mod`)
  if (g.id === 'pseudo' || process.env.VERBOSE) for (const r of rollNone.slice(0, 40)) console.log('    ' + r)
}
process.exit(0)
