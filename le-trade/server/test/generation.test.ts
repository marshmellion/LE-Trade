// P0: magic and rare items roll as the game does (affix counts, side caps, families, item level, names, sockets).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseTable } from '../src/domain/data.ts'
import { affixRules, baseByName, catalogBases, catalogMods, pools, rareWords, renderMod } from '../src/domain/catalog.ts'
import { generateItem, rareAffixCount, rollSockets } from '../src/domain/generator.ts'
import { Rng } from '../src/domain/rng.ts'
import type { Item, Phase } from '../src/domain/types.ts'

const phases = phaseTable.phases as Phase[]
/** A phase that lists every roll as it drops (no "best of" selection). */
const raw: Phase = { ...phases[0], qualityBias: 0 }

const share = (xs: number[], v: number) => xs.filter(x => x === v).length / xs.length

test('rare affix counts are 4/5/6 at 8:3:1, jewels 3/4 at 13:7', () => {
  const rng = new Rng(1)
  const gear = Array.from({ length: 60000 }, () => rareAffixCount(rng, false))
  assert.ok(Math.abs(share(gear, 4) - 8 / 12) < 0.01)
  assert.ok(Math.abs(share(gear, 5) - 3 / 12) < 0.01)
  assert.ok(Math.abs(share(gear, 6) - 1 / 12) < 0.01)
  const jewels = Array.from({ length: 60000 }, () => rareAffixCount(rng, true))
  assert.ok(Math.abs(share(jewels, 3) - 0.65) < 0.01)
})

const items = (seed: number, n: number, phase = raw) => { const rng = new Rng(seed); return Array.from({ length: n }, () => generateItem(rng, phase)) }
const explicit = (it: Item) => it.mods.filter(m => !m.crafted && !m.veiled)

test('every rolled affix respects side caps, families and item level', () => {
  for (const it of items(2, 3000)) {
    if (it.rarity === 'normal') { assert.equal(it.mods.length, 0); continue }
    const jewel = it.category.startsWith('jewel')
    const rules = affixRules(baseByName.get(it.baseType)!.implicits)
    const cap = (n: number) => (it.rarity === 'magic' ? Math.min(1, n) : jewel ? Math.min(2, n) : n)
    const pre = it.mods.filter(m => m.kind === 'prefix').length, suf = it.mods.length - pre
    assert.ok(pre <= cap(rules.prefixes) && suf <= cap(rules.suffixes), `${it.name} (${it.baseType}): ${pre}p/${suf}s`)
    const fams = it.mods.flatMap(m => catalogMods.get(m.id)?.families ?? [])
    assert.equal(new Set(fams).size, fams.length, `${it.name}: family twice`)
    for (const m of explicit(it)) assert.ok(m.level <= it.ilvl, `${m.id} lvl ${m.level} > ilvl ${it.ilvl}`)
  }
})

test('rares roll 4-6 affixes (jewels 3-4) and magic items 1-2, about half each', () => {
  const all = items(3, 6000)
  const rares = all.filter(it => it.rarity === 'rare' && !it.category.startsWith('jewel') && !it.influences)
  const counts = rares.map(it => explicit(it).length + it.mods.filter(m => m.veiled).length)
  assert.ok(Math.abs(share(counts, 4) - 8 / 12) < 0.05, `4 affixes ${share(counts, 4)}`)
  const rng = new Rng(4)
  const magic = Array.from({ length: 3000 }, () => generateItem(rng, raw, { category: 'armour.boots', ilvl: 84, normal: false, magic: true }))
  const mc = magic.map(it => it.mods.length)
  assert.ok(mc.every(n => n === 1 || n === 2))
  assert.ok(Math.abs(share(mc, 2) - 0.5) < 0.05, `2 affixes ${share(mc, 2)}`)
  // A one-affix magic item draws from prefixes and suffixes together, not 50/50 by side.
  assert.ok(magic.some(it => it.mods.length === 1 && it.mods[0].kind === 'prefix') && magic.some(it => it.mods.length === 1 && it.mods[0].kind === 'suffix'))
})

test('rare names are two Words.dat words the base can roll', () => {
  const list = (l: number) => new Set(rareWords.filter(w => w.list === l).map(w => w.text))
  const first = list(1), second = list(2)
  const named = items(5, 500).filter(i => i.rarity === 'rare' && i.name !== i.baseType)
  assert.ok(named.length > 300)
  for (const it of named) {
    const sp = it.name.indexOf(' ')
    assert.ok(first.has(it.name.slice(0, sp)) && second.has(it.name.slice(sp)), it.name)
  }
})

test('3.29 sockets: mostly white, item-level gates and class capacity', () => {
  const rng = new Rng(6)
  const body = baseByName.get('Vaal Regalia')!, boots = baseByName.get('Iron Greaves')!
  const rolls = Array.from({ length: 20000 }, () => rollSockets(rng, body, 84)!.join(''))
  const sockets = rolls.join('')
  const white = [...sockets].filter(c => c === 'W').length / sockets.length
  assert.ok(white > 0.65 && white < 0.8, `white ${white}`)
  assert.ok(rolls.some(s => s.length === 6) && rolls.every(s => s.length <= 6))
  assert.ok(Array.from({ length: 2000 }, () => rollSockets(rng, body, 30)!.join('').length).every(n => n <= 4))
  assert.ok(Array.from({ length: 2000 }, () => rollSockets(rng, boots, 84)!.join('').length).every(n => n <= 4))
})

test('later phases list better rolls without changing what can roll', () => {
  const tierScore = (its: Item[]) => {
    const ms = its.filter(i => i.rarity === 'rare').flatMap(explicit).filter(m => m.tierCount)
    return ms.reduce((s, m) => s + (m.tierCount! - m.tier + 1) / m.tierCount!, 0) / ms.length
  }
  const late = phases.reduce((a, p) => (p.qualityBias > a.qualityBias ? p : a))
  assert.ok(tierScore(items(7, 2000, late)) > tierScore(items(7, 2000, raw)) + 0.03)
})

// ---- affix database (import:affixes): only mods the base can roll, the base's affix limits, per-base tiers ----
const forced = (seed: number, base: string, n: number, ilvl = 84) => {
  const rng = new Rng(seed), b = baseByName.get(base)!
  return Array.from({ length: n }, () => generateItem(rng, raw, { category: b.category, ilvl, normal: false, magic: false, base }))
}

test('every explicit mod comes from a pool of its base (normal, influence, cluster theme, bench)', () => {
  for (const it of items(11, 4000)) {
    const b = baseByName.get(it.baseType)!
    const keys = [b.pool, ...Object.values(b.influence ?? {}), ...(b.cluster?.themes.map(t => t.pool) ?? []), ...(b.crafted ? [b.crafted] : [])]
    const allowed = new Set(keys.flatMap(k => (pools[k] ?? []).map(e => e.mod)))
    // Recombinator-only mods (a recombined rare) come from no pool.
    for (const m of it.mods) if (!m.veiled && !m.id.startsWith('RecombinatorSpecial')) assert.ok(allowed.has(m.id), `${it.baseType}: ${m.id} not in its pools`)
    assert.ok(!it.mods.some(m => /Royale/.test(m.id)), `${it.baseType}: PoE Royale mod`)
  }
})

test('unique-only bases (Timeless Jewel, Talismans, Kalandra ring ...) are never generated', () => {
  const only = new Set(catalogBases.filter(b => b.rare === false).map(b => b.name))
  assert.ok(only.has('Timeless Jewel') && only.has('Black Maw Talisman') && only.has('Ring'))
  for (const it of items(12, 4000)) assert.ok(!only.has(it.baseType), it.baseType)
})

test('affix-limit implicits hold: Composite Ring 6/0, Ratcheting Ring 0/6, Simplex Amulet 1/2', () => {
  const sides = (it: Item) => [it.mods.filter(m => m.kind === 'prefix').length, it.mods.filter(m => m.kind === 'suffix').length]
  const composite = forced(13, 'Composite Ring', 300).filter(i => i.rarity === 'rare')
  assert.ok(composite.length > 200)
  for (const it of composite) assert.equal(sides(it)[1], 0, `Composite Ring with a suffix: ${it.mods.map(m => m.id)}`)
  assert.ok(composite.some(it => sides(it)[0] >= 4), 'Composite Ring rolls more than 3 prefixes')
  for (const it of forced(14, 'Ratcheting Ring', 300)) assert.equal(sides(it)[0], 0)
  for (const it of forced(15, 'Simplex Amulet', 300)) { const [p, s] = sides(it); assert.ok(p <= 1 && s <= 2, `${p}p/${s}s`) }
  // "Implicit Modifiers Cannot Be Changed": the implicit stays, also when corrupted.
  for (const it of forced(16, 'Composite Ring', 400)) assert.deepEqual(it.implicits.map(m => m.id), ['MaxPrefixMaxSuffixImplicitE3'])
})

test('increased explicit mod effect shows on the lines, the raw rolls stay for the game (Simplex Amulet +100%)', () => {
  let checked = 0
  for (const it of forced(17, 'Simplex Amulet', 200)) for (const m of it.mods) {
    // An unrevealed Veiled affix has no catalog roll to compare.
    if (m.veiled) continue
    const def = catalogMods.get(m.id)!
    def.stats.forEach((s, i) => assert.ok(m.values[i] >= Math.min(s.min, s.max) && m.values[i] <= Math.max(s.min, s.max), `${m.id} raw ${m.values[i]}`))
    assert.deepEqual(m.lines.map(l => l.text), renderMod(def, m.values.map(v => v * 2)).map(l => l.text), m.id)
    checked++
  }
  assert.ok(checked > 50, `checked ${checked}`)
})

test('tiers are counted per base, as the game shows them (+35 Mana on a ring is T9 of 13)', () => {
  for (const it of forced(18, 'Diamond Ring', 400)) for (const m of it.mods.filter(x => !x.crafted && !x.veiled)) {
    const e = (pools[baseByName.get('Diamond Ring')!.pool] ?? []).find(x => x.mod === m.id)
    if (!e) continue // influence mod
    assert.equal(m.tier, e.tier); assert.equal(m.tierCount, e.tierCount)
  }
  const ring = pools[baseByName.get('Diamond Ring')!.pool]
  const mana = ring.find(e => e.mod === 'IncreasedMana5')!
  assert.deepEqual([mana.tier, mana.tierCount], [9, 13])
  // Somatic Wand cannot roll caster mods: its generation weights are its own, not Driftwood Wand's.
  assert.notEqual(baseByName.get('Somatic Wand')!.pool, baseByName.get('Driftwood Wand')!.pool)
})

// ---- tooltip order: clients label each line's tier (P6, S2) through extended.hashes, so lines and hashes must agree ----
test('explicit lines follow the stat description order, merge equal stats, and hashes point at the mods behind each line', async () => {
  const { itemJson } = await import('../src/api/item-json.ts')
  const { displayLines, explicitOf } = await import('../src/domain/catalog.ts')
  let merged = 0
  for (const it of items(19, 3000)) {
    if (it.rarity === 'unique' || it.identified === false) continue
    const j = itemJson(it, 'x')
    const lines = j.explicitMods as string[], hashes = j.extended.hashes.explicit as [string, number[]][], ext = j.extended.mods.explicit as { tier: string }[]
    const shown = displayLines(explicitOf(it), it.baseType)
    assert.deepEqual(lines, shown.map(l => l.text))
    // hashes: one per line that has a stat id, in line order, each naming mods that exist
    assert.deepEqual(hashes.map(h => h[0]), shown.filter(l => l.trade).map(l => l.trade))
    for (const [, idx] of hashes) for (const i of idx) assert.ok(ext[i], `${it.baseType}: hash points at mod ${i}`)
    if (hashes.some(h => h[1].length > 1)) merged++
  }
  assert.ok(merged > 50, `merged lines on ${merged} items`)
  // The screenshot's ring: Evasion (P), ES (P), Dexterity (S), Accuracy/Light Radius (S), Mana Regeneration (S).
  const ring = { ...items(20, 1)[0], baseType: 'Diamond Ring', category: 'accessory.ring', rarity: 'rare' as const, mods: [] as Item['mods'] }
  const mod = (id: string, kind: 'prefix' | 'suffix', values: number[]) => ({ id, name: '', kind, tier: 1, level: 1, values, lines: renderMod(catalogMods.get(id)!, values) })
  ring.mods = [mod('IncreasedEvasionRating4', 'prefix', [62]), mod('IncreasedEnergyShield4', 'prefix', [20]), mod('Dexterity5', 'suffix', [23]),
    mod('LocalLightRadiusAndAccuracy3', 'suffix', [10, 12]), mod('ManaRegeneration5', 'suffix', [58])]
  const order = displayLines(ring.mods, ring.baseType)
  assert.deepEqual(order.map(l => l.mods[0]), [2, 3, 0, 1, 4, 3], order.map(l => l.text).join(' | '))
})
