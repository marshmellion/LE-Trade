import { test } from 'node:test'
import assert from 'node:assert/strict'
import { phaseTable } from '../src/domain/data.ts'
import { Rng } from '../src/domain/rng.ts'
import { uniqueByName } from '../src/domain/catalog.ts'
import { generateForced, rollUnique } from '../src/domain/generator.ts'
import { toGiveSpec } from '../src/domain/item-spec.ts'

const phase = (phaseTable.phases as any[]).find(p => p.id === 'week4')!
const abyss = (s?: string[]) => (s ?? []).filter(g => g === 'A').length

test('uniques with Abyssal Sockets are listed with them, within what the base holds', () => {
  const rng = new Rng(11)
  const cases: [string, number, number][] = [['Darkness Enthroned', 2, 2], ['Lightpoacher', 2, 4], ['Shroud of the Lightless', 1, 6], ['Wraithlord', 4, 4]]
  for (const [name, want, cap] of cases) {
    const u = uniqueByName.get(name)
    assert.ok(u, name)
    for (let i = 0; i < 20; i++) {
      const it = rollUnique(rng, u!, phase)
      if (it.identified === false) continue
      assert.equal(abyss(it.sockets), want, `${name}: ${it.sockets?.join(' ')}`)
      assert.ok((it.sockets ?? []).join('').length <= cap, `${name}: ${it.sockets?.join(' ')}`)
      const spec = toGiveSpec(it)
      assert.equal(spec.anySockets, true)
      assert.equal((spec.sockets ?? '').split('A').length - 1, want)
    }
  }
})

test('a Stygian Vise has its Abyssal Socket', () => {
  const it = generateForced(new Rng(4), phase, { category: 'accessory.belt', ilvl: 84, normal: false, magic: false, base: 'Stygian Vise' })
  assert.equal(it.baseType, 'Stygian Vise')
  assert.equal(abyss(it.sockets), 1, String(it.sockets))
})

test('an older listing without them is bought with them', () => {
  const it = rollUnique(new Rng(2), uniqueByName.get('Wraithlord')!, phase)
  it.sockets = ['RGB', 'B']
  const spec = toGiveSpec(it)
  assert.equal(spec.sockets, 'A A A A')
  assert.equal(spec.anySockets, true)
})
