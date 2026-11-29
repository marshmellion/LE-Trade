// Gems (skill/support, poe.ninja variant prices), unidentified items and Forbidden jewels.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseTable } from '../src/domain/data.ts'
import { uniqueByName } from '../src/domain/catalog.ts'
import { generateItem, rollUnique } from '../src/domain/generator.ts'
import { gemByName, gemItem, generateGem } from '../src/domain/gems.ts'
import { fairValueChaos } from '../src/domain/valuation.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'
import { itemJson } from '../src/api/item-json.ts'
import { Rng } from '../src/domain/rng.ts'
import type { Phase } from '../src/domain/types.ts'

const phase = (id: string) => (phaseTable.phases as Phase[]).find(p => p.id === id)!
const week4 = phase('week4')

test('skill gems like Holy Flame Totem are priced by their poe.ninja variant', () => {
  const hft = gemByName.get('Holy Flame Totem')!
  assert.ok(hft && !hft.support && hft.tags.includes('Totem'))
  const g = gemItem(hft, 20, 20, false)
  assert.equal(g.category, 'gem.activegem')
  assert.ok(fairValueChaos(g, phase('day1')) > fairValueChaos(g, week4), 'gems are dearer on day 1')
  const enlighten = gemByName.get('Enlighten Support')!
  assert.ok(fairValueChaos(gemItem(enlighten, 3, 0, false), week4) > 100)
  assert.equal(gemItem(enlighten, 3, 0, false).category, 'gem.supportgem')
  assert.ok(gemByName.get('Holy Flame Totem of Ire')?.transfigured)
})

test('generated gems are priced poe.ninja variants and render as gems', () => {
  const rng = new Rng(1)
  for (let i = 0; i < 200; i++) {
    const g = generateGem(rng, week4)!
    assert.ok(g.gem && g.rarity === 'gem' && fairValueChaos(g, week4) >= 1)
    const j = itemJson(g, 'Allflame')
    assert.equal(j.frameType, 4)
    assert.ok(j.properties.some((p: { name: string }) => p.name === 'Level'))
  }
  assert.throws(() => toGiveSpec(generateGem(rng, week4)!), /gems cannot be given/)
})

test('an unidentified unique is worth about the unique (its art shows which one), and hides its mods', () => {
  const rng = new Rng(2)
  const hh = rollUnique(rng, uniqueByName.get('Headhunter')!, week4)
  const unid = { ...hh, identified: false as const }
  // Not the mean of every unique on the base: that listed unidentified Magebloods for about 8c (2026-11-27).
  assert.ok(fairValueChaos(unid, week4) > fairValueChaos(hh, week4) / 3, 'unid Headhunter is priced as a Headhunter')
  const mb = rollUnique(rng, uniqueByName.get('Mageblood')!, week4)
  assert.ok(fairValueChaos({ ...mb, identified: false }, week4) > 1000, 'unid Mageblood is not a cheap Heavy Belt')
  const j = itemJson(unid, 'Allflame')
  assert.equal(j.identified, false)
  assert.equal(j.name, '')
  assert.equal(j.explicitMods, undefined)
  assert.equal(toGiveSpec(unid).identified, false)
})

test('unidentified rares are high item level and priced as their base', () => {
  const rng = new Rng(3)
  const unid = Array.from({ length: 4000 }, () => generateItem(rng, week4)).filter(i => i.identified === false)
  assert.ok(unid.length > 10)
  for (const it of unid) {
    assert.equal(it.rarity, 'rare')
    assert.ok(it.ilvl >= 82)
    assert.ok(fairValueChaos(it, week4) >= 1)
  }
})

test('Forbidden Flame allocates a real ascendancy notable and is priced by it', () => {
  const rng = new Rng(4)
  const prices = new Set<number>()
  for (let i = 0; i < 30; i++) {
    const f = rollUnique(rng, uniqueByName.get('Forbidden Flame')!, week4)
    assert.ok(f.variant && f.mods![0].lines[0].text === `Allocates ${f.variant} if you have the matching modifier on Forbidden Flesh`)
    prices.add(fairValueChaos(f, week4))
  }
  assert.ok(prices.size > 5, 'different notables, different prices')
})
