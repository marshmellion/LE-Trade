// P5 step 1: every generated item converts to an /item_give spec whose base and mod ids LocalExile knows
// (checked against the crafter export, le-trade/data-import/crafter.jsonl, when it is there).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { phaseTable } from '../src/domain/data.ts'
import { catalogUniques } from '../src/domain/catalog.ts'
import { generateItem, rollUnique } from '../src/domain/generator.ts'
import { toGiveSpec, rareNameKeys } from '../src/domain/item-spec.ts'
import { Rng } from '../src/domain/rng.ts'
import type { Item } from '../src/domain/types.ts'

const crafterFile = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'data-import', 'crafter.jsonl')
const crafter = existsSync(crafterFile)
  ? readFileSync(crafterFile, 'utf8').split(/\r?\n/).filter(l => l.startsWith('{')).map(l => JSON.parse(l) as { type: string; id?: string })
  : null
const baseIds = new Set(crafter?.filter(x => x.type === 'base').map(x => x.id))
const gameBaseIds = new Set<string>()
const modIds = new Set(crafter?.filter(x => x.type === 'mod').map(x => x.id))
// /item_give takes any Mods.dat row (lab enchants, veiled, unique mods), which the crafter export does not list:
// LocalExile's client.db has them all (LE_LOCALEXILE_DIR, default the release folder).
const clientDb = join(process.env.LE_LOCALEXILE_DIR ?? 'C:/Games/LocalExile 3.29.0/LocalExile', 'data', 'client.db')
if (crafter && existsSync(clientDb)) {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(clientDb, { readOnly: true })
  for (const r of db.prepare('SELECT Id FROM Mods').all() as { Id: string }[]) modIds.add(r.Id)
  for (const r of db.prepare('SELECT Id FROM BaseItemTypes').all() as { Id: string }[]) gameBaseIds.add(r.Id)
  db.close()
}

const notCraftable = new Set<string>()
function check(items: Item[], label: string) {
  const unknownBase = new Map<string, number>(), unknownMod = new Map<string, number>()
  for (const it of items) {
    const s = toGiveSpec(it)
    assert.ok(s.base.startsWith('Metadata/'), `${label}: base ${s.base}`)
    assert.ok(s.itemLevel >= 1 && s.itemLevel <= 100)
    assert.equal(s.fractured ?? 0, (it.mods ?? []).filter(m => m.fractured).length)
    if (s.fractured) assert.ok(s.mods.filter(m => m.section === 'explicit').slice(0, s.fractured).every((m, i) => m.id === (it.mods ?? []).filter(x => x.fractured)[i].id))
    if (!crafter) continue
    // Not in the crafter export = not craftable (tinctures): /item_give refuses it, the le-trade-bridge mod gives it (P5 step 4).
    if (!baseIds.has(s.base)) {
      if (gameBaseIds.has(s.base)) notCraftable.add(s.base)
      else unknownBase.set(s.base, (unknownBase.get(s.base) ?? 0) + 1)
    }
    for (const m of s.mods) if (!modIds.has(m.id)) unknownMod.set(m.id, (unknownMod.get(m.id) ?? 0) + 1)
  }
  const top = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 15)
  assert.deepEqual(top(unknownBase), [], `${label}: bases LocalExile does not know`)
  assert.deepEqual(top(unknownMod), [], `${label}: mods LocalExile does not know`)
}

for (const phase of phaseTable.phases) {
  test(`rares, magic and normal items convert (${phase.id})`, () => {
    const rng = new Rng(42)
    const items = Array.from({ length: 1000 }, () => generateItem(rng, phase))
    check(items, phase.id)
    const rares = items.filter(i => i.rarity === 'rare')
    const named = rares.filter(i => toGiveSpec(i).name).length
    assert.equal(named, rares.length, `rare names without word keys: ${[...new Set(rares.filter(i => !rareNameKeys(i.name)).map(i => i.name))].slice(0, 10)}`)
  })
}

test('every unique converts and names itself', () => {
  const phase = phaseTable.phases.find(p => p.id === 'week1')!
  const rng = new Rng(7)
  const items = catalogUniques.flatMap(u => [rollUnique(rng, u, phase), rollUnique(rng, u, phase, true)])
  check(items, 'uniques')
  for (const it of items) assert.equal(toGiveSpec(it).unique, it.name.replace(/^Foulborn /, ''))
  if (notCraftable.size) console.log(`not craftable (needs le-trade-bridge): ${[...notCraftable].join(', ')}`)
  // Tinctures and Heist trinkets are not in the crafter export; the le-trade-bridge path gives them (trinkets untested in game).
  assert.ok([...notCraftable].every(b => b.startsWith('Metadata/Items/Tinctures/') || b.startsWith('Metadata/Items/Trinkets/')), `unexpected non-craftable bases: ${[...notCraftable]}`)
})
