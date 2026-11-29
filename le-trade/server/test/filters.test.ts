// Trade-site filters that found nothing before 0.2.2.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { search } from '../src/api/trade.ts'
import { computeStats } from '../src/domain/catalog.ts'
import { gemByName, gemXpRange } from '../src/domain/gems.ts'
import type { Offer } from '../src/domain/types.ts'

process.env.LE_MAX_OFFERS = '3000'
const db = new DatabaseSync(':memory:')
const m = new Market(db, new SimulatedInventory(db), new RateSource(), 1)
m.setPhase('week4')
const find = (query: object) => search(m, { query: { status: { option: 'any' }, ...query } } as never).map(id => m.offers.get(id)!)
const totals = (s: Record<string, number>) => ['fire', 'cold', 'lightning', 'chaos'].filter(e => (s[`pseudo.pseudo_total_${e}_resistance`] ?? 0) > 0).length

test('# total Resistances counts each resistance an item has, dual and all-res lines included', () => {
  const hits = find({ stats: [{ type: 'and', filters: [{ id: 'pseudo.pseudo_count_resistances', value: { min: 2 } }] }] })
  assert.ok(hits.length > 0)
  for (const o of hits.filter(o => o.item.identified !== false)) assert.ok(totals(o.item.stats ?? {}) >= 2)
  const ele = find({ stats: [{ type: 'and', filters: [{ id: 'pseudo.pseudo_count_elemental_resistances', value: { min: 1 } }] }] })
  assert.ok(ele.length > 0)
})

test('an offer saved with the old (missing) resistance count is still found', () => {
  const o = [...m.offers.values()].find(x => x.item.identified !== false && totals(x.item.stats ?? {}) >= 2)!
  const stats = { ...computeStats(o.item) }
  delete stats['pseudo.pseudo_count_resistances']
  const old = { ...o, id: 'old-save', item: { ...o.item, stats } }
  m.offers.set(old.id, old)
  try {
    const hits = find({ stats: [{ type: 'and', filters: [{ id: 'pseudo.pseudo_count_resistances', value: { min: 2 } }] }] })
    assert.ok(hits.some(h => h.id === 'old-save'))
  } finally { m.offers.delete(old.id) }
})

test('Unique (Relic) finds foil uniques only', () => {
  const foil = [...m.offers.values()].find(o => o.item.rarity === 'unique' && o.item.foil)
  const hits = find({ filters: { type_filters: { filters: { rarity: { option: 'uniquefoil' } } } } })
  for (const o of hits) assert.ok(o.item.rarity === 'unique' && o.item.foil)
  if (foil) assert.ok(hits.some(h => h.id === foil.id))
})

// Filters that found nothing because the market never made such items (0.2.2): every one now has hits.
const hits = (block: string, id: string, v: object) => find({ filters: { [block]: { filters: { [id]: v } } } })

test('Awakened Support Gem finds awakened supports, the Maven ones included (estimated from the template)', () => {
  const a = hits('type_filters', 'category', { option: 'gem.supportgemplus' })
  assert.ok(a.length > 0)
  for (const o of a) assert.ok(o.item.name.startsWith('Awakened ') && o.priceChaos > 0)
  assert.ok(a.some(o => !/Empower|Enhance|Enlighten/.test(o.item.name)))
})

test('Gem Experience % filters by experience towards the next level', () => {
  const a = hits('misc_filters', 'gem_level_progress', { min: 50 })
  assert.ok(a.length > 0)
  for (const o of a) assert.ok(o.item.gem?.xp != null)
  const capped = gemByName.get('Fireball')!
  assert.equal(gemXpRange(capped, capped.maxLevel), null)
  assert.deepEqual(gemXpRange(capped, 1), { from: 0, to: capped.xp![1] })
})

test('Thief\'s Trinket is listed, always corrupted, with at most 2 prefixes and 2 suffixes, and not offered in game', () => {
  const t = hits('type_filters', 'category', { option: 'accessory.trinket' })
  assert.ok(t.length > 0)
  for (const o of t) {
    assert.equal(o.item.baseType, "Thief's Trinket")
    assert.ok(o.item.corrupted)
    assert.ok((o.item.mods ?? []).filter(m => m.kind === 'prefix').length <= 2 && (o.item.mods ?? []).filter(m => m.kind === 'suffix').length <= 2)
  }
})

test('Split, Mirrored and Alternate Art each find their items only', () => {
  for (const [id, has] of [['split', (o: Offer) => !!o.item.split], ['mirrored', (o: Offer) => !!o.item.mirrored], ['alternate_art', (o: Offer) => !!o.item.altArt]] as const) {
    // Exactly the market's items with the flag (Alternate Art is rare: a 3000-offer market may hold none).
    const a = hits('misc_filters', id, { option: 'true' })
    assert.deepEqual(a.map(o => o.id).sort(), [...m.offers.values()].filter(has).map(o => o.id).sort(), id)
    if (id !== 'alternate_art') assert.ok(a.length > 0, id)
  }
  for (const o of hits('misc_filters', 'split', { option: 'true' })) assert.ok(!o.item.corrupted && !o.item.mirrored)
})
