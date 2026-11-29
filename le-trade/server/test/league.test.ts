// Offline league: which items exist when, in what numbers, and a different roll per league seed (domain/league.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { phaseTable } from '../src/domain/data.ts'
import { catalogUniques } from '../src/domain/catalog.ts'
import { League, curvePlayers } from '../src/domain/league.ts'
import { Market } from '../src/domain/market.ts'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { RateSource } from '../src/domain/rates.ts'

const day = (id: string) => phaseTable.phases.find(p => p.id === id)!.leagueDay
const weight = (n: string) => catalogUniques.find(u => u.name === n)!.weight

test('player curve: full in launch week, then the Allflame decline', () => {
  assert.equal(curvePlayers(3), 1)
  assert.ok(curvePlayers(30) < 0.5 && curvePlayers(30) > 0.3)
  assert.ok(curvePlayers(90) < 0.06)
})

test('chase uniques: none on day 1, some after a week, common in week 4 (every league)', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const L = new League(seed)
    const mb = (id: string) => L.uniqueAvailability('Mageblood', weight('Mageblood'), day(id))
    assert.ok(mb('day1') < 0.1, `seed ${seed}: day 1 ${mb('day1')}`)
    assert.ok(mb('week1') > 0.2 && mb('week1') < 0.95, `seed ${seed}: week 1 ${mb('week1')}`)
    assert.ok(mb('week4') > 0.8, `seed ${seed}: week 4 ${mb('week4')}`)
    assert.ok(L.uniqueAvailability('Goldrim', weight('Goldrim'), day('day1')) > 0.9)
  }
})

test('uniques poe.ninja never listed in the league never show up', () => {
  const L = new League(1)
  assert.equal(L.uniqueAvailability('Bisco\'s Collar', weight('Bisco\'s Collar'), 70), 0)
})

test('the roll differs per seed and is stable for one seed', () => {
  const a = new League(1), b = new League(2), a2 = new League(1)
  assert.equal(a.priceFactor('Mageblood'), a2.priceFactor('Mageblood'))
  assert.notEqual(a.priceFactor('Mageblood'), b.priceFactor('Mageblood'))
  const factors = Array.from({ length: 200 }, (_, i) => new League(i).priceFactor('Headhunter'))
  assert.ok(Math.min(...factors) < 0.8 && Math.max(...factors) > 1.25, 'meta varies')
  const ret = Array.from({ length: 50 }, (_, i) => new League(i).retention)
  assert.ok(Math.min(...ret) >= 0.75 && Math.max(...ret) <= 1.3 && Math.max(...ret) - Math.min(...ret) > 0.2)
})

test('the market keeps its league seed and New League rolls a new one', () => {
  const db = new DatabaseSync(':memory:')
  // A fixed league seed: a Mageblood has a small chance on day 1 by design (supply.json, test above), so a random
  // seed made this check fail now and then.
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.prepare("INSERT INTO meta (key, value) VALUES ('leagueSeed', '1')").run()
  const m = new Market(db, new SimulatedInventory(db), new RateSource())
  const seed = m.leagueSeed
  m.setPhase('day1')
  assert.equal([...m.offers.values()].filter(o => o.item.name === 'Mageblood').length, 0)
  const again = new Market(db, new SimulatedInventory(db), new RateSource())
  assert.equal(again.leagueSeed, seed, 'stored in the database')
  again.newLeague()
  assert.notEqual(again.leagueSeed, seed)
})
