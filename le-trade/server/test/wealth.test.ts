// The Wealth page (domain/wealth.ts): a stash snapshot from the game priced at Faustus's exchange and Fair Value,
// stackables merged over tabs, unknown kinds listed apart; the history's recording rules; sessions; simulated Profiles.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { baseByName, catalogUniques, uniqueByName } from '../src/domain/catalog.ts'
import { exchangeChaos } from '../src/domain/faustus.ts'
import type { GameItem } from '../src/domain/game-item.ts'
import { rollUnique } from '../src/domain/generator.ts'
import { league } from '../src/domain/league.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'
import { Rng } from '../src/domain/rng.ts'
import type { Item } from '../src/domain/types.ts'
import { WealthTracker, valueSnapshot, type StashSnapshot } from '../src/domain/wealth.ts'

const CHAOS = 'Metadata/Items/Currency/CurrencyRerollRare'
const DIVINE = 'Metadata/Items/Currency/CurrencyModValues'

const stackable = (base: string, stack: number): GameItem => ({
  base, baseName: null, name: null, rarity: 'normal', ilvl: 1, quality: 0, identified: true, corrupted: false, mirrored: false,
  split: false, synthesised: false, fractured: 0, stack, influences: [], sockets: [], mods: [],
})
function asGame(item: Item): GameItem {
  const u = uniqueByName.get(item.name)!
  return {
    base: u ? u.baseId : baseByName.get(item.baseType)!.id, baseName: item.baseType, name: item.name, rarity: 'unique', ilvl: item.ilvl,
    quality: item.quality ?? 0, identified: true, corrupted: !!item.corrupted, mirrored: false, split: false, synthesised: false, fractured: 0,
    stack: 1, influences: [], sockets: item.sockets ?? [],
    mods: [...(item.implicits ?? []).map(m => ({ id: m.id, section: 'implicit' as const, values: m.values })),
      ...(item.mods ?? []).map(m => ({ id: m.id, section: 'explicit' as const, values: m.values }))],
  }
}

function setup() {
  const db = new DatabaseSync(':memory:')
  const bridge = new SimulatedInventory(db)
  const rates = new RateSource()
  const market = new Market(db, bridge, rates, 3)
  return { db, bridge, rates, market, tracker: new WealthTracker(db, market, bridge, rates, 'Allflame') }
}

test('a stash snapshot is priced: stackables at Faustus summed over tabs, a unique at Fair Value, unknown kinds apart', () => {
  const { market, rates } = setup()
  const u = catalogUniques.find(x => uniqueByName.get(x.name) === x && baseByName.get(x.base) !== undefined) ?? catalogUniques[0]
  const unique = rollUnique(new Rng(1), u, market.phase)
  const now = Date.now()
  const snap: StashSnapshot = {
    protocol: 1, account: 'Acc', league: 'Hardcore', character: 'Char', gold: 5000, updated: new Date(now).toISOString(), earnings: [{ base: CHAOS, amount: 7 }],
    tabs: [
      { tab: 0, name: '1', type: 'NormalStash', position: 0, hidden: false, colour: { r: 1, g: 2, b: 3 }, items: [
        { itemId: 1, x: 0, y: 0, item: stackable(CHAOS, 20) }, { itemId: 2, x: 1, y: 0, item: stackable(DIVINE, 2) },
        { itemId: 3, x: 2, y: 0, item: asGame(unique) },
      ] },
      { tab: 1, name: 'Currency', type: 'CurrencyStash', position: 1, hidden: false, colour: null, items: [
        { itemId: 4, x: 0, y: 0, item: stackable(CHAOS, 30) }, { itemId: 5, x: 1, y: 0, item: stackable('Metadata/Items/Maps/NoSuchMap', 3) },
      ] },
    ],
    inventory: [{ itemId: 9, x: 0, y: 0, item: stackable(CHAOS, 1) }],
  }
  const r = valueSnapshot(snap, market, rates, now)
  const day = market.leagueDayAt(now), seed = league().seed
  const div = exchangeChaos(DIVINE, day, seed)!
  const chaos = r.rows.find(x => x.key === `x:${CHAOS}`)!
  assert.equal(chaos.qty, 20 + 30 + 1 + 7, 'one Chaos Orb line over the tabs, the inventory and the earnings')
  assert.deepEqual(chaos.byTab, { 'stash:0': 20, 'stash:1': 30, inventory: 1, earnings: 7 })
  assert.equal(chaos.category, 'Currency')
  assert.ok(Math.abs(r.rows.find(x => x.key === `x:${DIVINE}`)!.total - 2 * div) < 1e-9)
  const uRow = r.rows.find(x => x.category === 'Uniques')!
  assert.equal(uRow.name, unique.name)
  assert.ok(uRow.each > 0)
  assert.equal(r.unpriced.length, 1)
  assert.equal(r.unpriced[0].qty, 3)
  const sum = r.rows.reduce((s, x) => s + x.total, 0)
  assert.ok(Math.abs(r.total - sum) < 1e-6, 'the worth is the sum of the priced lines')
  assert.ok(Math.abs(r.total - r.tabs.reduce((s, t) => s + t.value, 0)) < 1e-6, 'and the sum of the tabs')
  assert.equal(r.gold, 5000)
  assert.equal(r.tabs.find(t => t.id === 'stash:1')!.unpriced, 1)
})

test('history: a point when the worth moved (at most one a minute) and at least every 15 minutes', () => {
  const { tracker, bridge } = setup()
  bridge.ensureProfile('Hist')
  const t0 = 1_000_000_000_000
  const r = tracker.report('Hist', t0)
  assert.ok(tracker.record(r, t0), 'the first point')
  assert.equal(tracker.record({ ...r, total: r.total + 50 }, t0 + 30_000), false, 'not within a minute')
  assert.equal(tracker.record(r, t0 + 120_000), false, 'unchanged')
  assert.ok(tracker.record({ ...r, total: r.total + 50 }, t0 + 120_000), 'changed after a minute')
  assert.ok(tracker.record({ ...r, total: r.total + 50 }, t0 + 120_000 + 15 * 60_000), 'unchanged, but 15 minutes on')
  assert.equal(tracker.history(r.owner, 0).length, 3)
  assert.equal(tracker.history(r.owner, t0 + 60_000).length, 2)
})

test('a simulated Profile is worth its items, its wallet and its Listings; a session counts from its start', () => {
  const { tracker, bridge, rates } = setup()
  bridge.ensureProfile('Sim')
  bridge.setWallet('Sim', { chaos: 100, divine: 1 })
  const r = tracker.report('Sim')
  assert.equal(r.source, 'simulated')
  assert.ok(Math.abs(r.tabs.find(t => t.kind === 'wallet')!.value - (100 + rates.chaosPer('divine'))) < 1e-9)
  const s = tracker.startSession(r)
  assert.deepEqual(tracker.session(r.owner), s)
  tracker.stopSession(r.owner)
  assert.equal(tracker.session(r.owner), null)
})

test('a Profile name finds its account\'s or its character\'s snapshot, the latest when there are several', () => {
  const { tracker } = setup()
  const base = { protocol: 1, gold: 0, tabs: [], inventory: [], earnings: [] }
  tracker.setSnapshot({ ...base, account: 'Acc', league: 'A', character: 'Alpha', updated: '2026-11-27T10:00:00Z' })
  tracker.setSnapshot({ ...base, account: 'Acc', league: 'B', character: 'Beta', updated: '2026-11-27T11:00:00Z' })
  assert.equal(tracker.snapshotOf('acc')?.league, 'B')
  assert.equal(tracker.snapshotOf('ALPHA')?.league, 'A')
  assert.equal(tracker.report('Beta').source, 'game')
  assert.equal(tracker.snapshotOf('nobody'), null)
})

test('Jonathan Rogers writes once, the first time the worth reaches a Mirror', async () => {
  const { Chat } = await import('../src/domain/chat.ts')
  const { JONATHAN, JONATHAN_LINES, jonathanOnFirstMirror } = await import('../src/domain/jonathan.ts')
  const { db, tracker, bridge } = setup()
  const chat = new Chat(db)
  let calls = 0
  tracker.onFirstMirror = r => { calls++; jonathanOnFirstMirror(chat, r, () => 0.5) }
  bridge.ensureProfile('Rich')
  bridge.setWallet('Rich', { chaos: 10 })
  const t0 = 1_000_000_000_000
  tracker.record(tracker.report('Rich', t0), t0)
  assert.equal(calls, 0, 'not rich yet')
  bridge.setWallet('Rich', { mirror: 2 })
  tracker.record(tracker.report('Rich', t0 + 120_000), t0 + 120_000)
  tracker.record(tracker.report('Rich', t0 + 240_000), t0 + 240_000)
  bridge.setWallet('Rich', { chaos: 1 })
  tracker.record(tracker.report('Rich', t0 + 360_000), t0 + 360_000)
  bridge.setWallet('Rich', { mirror: 3 })
  tracker.record(tracker.report('Rich', t0 + 480_000), t0 + 480_000)
  assert.equal(calls, 1, 'once, even after falling below and rising again')
  const dm = chat.messages('Rich').filter(m => m.from === JONATHAN)
  assert.equal(dm.length, 1)
  assert.equal(dm[0].text, JONATHAN_LINES[1])
  assert.equal(chat.conversations('Rich').find(c => c.with === JONATHAN)?.unread, 1)
  assert.throws(() => chat.post(JONATHAN, { text: 'impostor' }), /bot/)
})
