import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseTable } from '../src/domain/data.ts'
import { Rng } from '../src/domain/rng.ts'
import { affixRules } from '../src/domain/catalog.ts'
import { generateForced } from '../src/domain/generator.ts'
import { bug, floorDivines, reflect, specials } from '../src/domain/specials.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'

const phase = phaseTable.phases.find(p => p.id === 'week4')!
const rare = (rng: Rng, category: string, base?: string) => generateForced(rng, phase, { category, base, ilvl: 86, normal: false, magic: false })

test('Simplex Amulets keep to one prefix and two suffixes, with doubled lines and their floor', () => {
  const rng = new Rng(3)
  for (let i = 0; i < 30; i++) {
    const it = rare(rng, 'accessory.amulet', 'Simplex Amulet')
    const r = affixRules(['MaxPrefixMaxSuffixImplicitE2'].filter(() => false).concat(it.implicits?.map(m => m.id) ?? []))
    assert.deepEqual([r.prefixes, r.suffixes], [1, 2])
    assert.ok(it.mods!.filter(m => m.kind === 'prefix').length <= 1 && it.mods!.filter(m => m.kind === 'suffix').length <= 2)
    if (!it.corrupted && !it.mirrored) assert.equal(floorDivines(it), specials.premiumBases['Simplex Amulet'].minDivines)
  }
})

test('a Reflecting Mist half is mirrored, with raised and negated magnitudes', () => {
  const rng = new Rng(5)
  let r = rare(rng, 'accessory.ring')
  while (r.influences || r.synthesised || r.veiled || r.fractured || r.corrupted) r = rare(rng, 'accessory.ring')
  const before = r.mods!.map(m => m.values[0])
  reflect(rng, r)
  assert.equal(r.mirrored, true)
  assert.equal(r.special?.kind, 'reflected')
  r.mods!.forEach((m, i) => assert.ok(Math.abs(m.values[0]) >= Math.abs(before[i])))
  assert.ok(toGiveSpec(r).states?.includes('mirrored'))
})

test('every bug kind makes its impossible item, with a label and a floor', () => {
  const rng = new Rng(9)
  const cats: Record<string, [string, string?]> = {
    abyssSocket: ['accessory.ring'], wrongBase: ['armour.chest'], legacyRoll: ['armour.helmet'], extraAffix: ['accessory.amulet', 'Simplex Amulet'],
    influencedSynthesised: ['armour.chest'], fracturedInfluenced: ['armour.boots'], extraSockets: ['armour.gloves'],
  }
  for (const k of Object.keys(specials.bugged.kinds)) {
    let it = null
    for (let t = 0; t < 10 && !it; t++) it = bug(rng, rare(rng, ...cats[k]), k)
    assert.ok(it, k)
    assert.equal(it!.special?.bug, k)
    assert.ok(floorDivines(it!) >= specials.bugged.minDivines[0], k)
    if (k === 'abyssSocket') { assert.ok(it!.sockets?.includes('A')); assert.equal(toGiveSpec(it!).anySockets, true) }
    if (k === 'extraAffix') assert.equal(it!.mods!.length, 4)
  }
})
