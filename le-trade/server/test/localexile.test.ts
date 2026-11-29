// P5 step 2: purchases through the waypoint-tools file protocol, against a fake mod in a temp folder.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SimulatedInventory } from '../src/domain/bridge.ts'
import { WaypointToolsGiver } from '../src/domain/localexile.ts'
import { Market } from '../src/domain/market.ts'
import { RateSource } from '../src/domain/rates.ts'

/** A fake waypoint-tools: answers each request with `answer(request)`, as the mod does (reply first, then remove). */
function fakeMod(answer: (req: any) => { ok: boolean; message: string } | null) {
  const root = mkdtempSync(join(tmpdir(), 'le-wt-'))
  const dir = join(root, 'data', 'waypoint-tools')
  mkdirSync(join(dir, 'requests'), { recursive: true }); mkdirSync(join(dir, 'replies'), { recursive: true })
  writeFileSync(join(dir, 'loaded.json'), JSON.stringify({ protocol: 1, version: '1.0.4', pid: process.pid, actions: ['item_give'] }))
  const seen: any[] = []
  const timer = setInterval(() => {
    for (const f of readdirSync(join(dir, 'requests')).filter(f => f.endsWith('.json'))) {
      const req = JSON.parse(readFileSync(join(dir, 'requests', f), 'utf8'))
      const a = answer(req)
      if (!a) continue // "not picked up"
      seen.push(req)
      const id = f.slice(0, -5)
      writeFileSync(join(dir, 'replies', `${id}.tmp`), JSON.stringify({ protocol: 1, id, ...a }))
      renameSync(join(dir, 'replies', `${id}.tmp`), join(dir, 'replies', `${id}.json`))
      renameSync(join(dir, 'requests', f), join(dir, 'requests', `${f}.done`))
    }
  }, 20)
  return { root, seen, stop: () => clearInterval(timer) }
}

function market(root: string) {
  const db = new DatabaseSync(':memory:')
  const bridge = new SimulatedInventory(db)
  const m = new Market(db, bridge, new RateSource(), 1)
  m.giver = new WaypointToolsGiver(root, 1500, 20)
  bridge.ensureProfile('Hero')
  bridge.setWallet('Hero', { chaos: 1_000_000, divine: 1000 })
  const offer = [...m.offers.values()].find(o => o.item.rarity === 'rare' && o.priceChaos < 1000)!
  return { m, bridge, offer }
}

test('a confirmed give takes the offer and pays, the item goes to the game, not the simulated inventory', async () => {
  const mod = fakeMod(() => ({ ok: true, message: 'Added Dire Abyss Iron Ring' }))
  try {
    const { m, bridge, offer } = market(mod.root)
    const before = bridge.getWallet('Hero')
    const r = await m.purchaseAsync('Hero', offer.id)
    assert.equal(r.message, 'Added Dire Abyss Iron Ring')
    assert.equal(m.offers.has(offer.id), false)
    assert.notDeepEqual(bridge.getWallet('Hero'), before)
    assert.equal(bridge.getItems('Hero').length, 0)
    assert.equal(mod.seen[0].action, 'item_give')
    assert.equal(mod.seen[0].character, 'Hero')
    assert.ok(mod.seen[0].item.base.startsWith('Metadata/'))
    assert.equal(mod.seen[0].item.unique, undefined)
  } finally { mod.stop() }
})

test('a refused give changes nothing', async () => {
  const mod = fakeMod(() => ({ ok: false, message: 'Hero is not in game' }))
  try {
    const { m, bridge, offer } = market(mod.root)
    const before = bridge.getWallet('Hero')
    await assert.rejects(m.purchaseAsync('Hero', offer.id), /not delivered: Hero is not in game/)
    assert.equal(m.offers.has(offer.id), true)
    assert.deepEqual(bridge.getWallet('Hero'), before)
  } finally { mod.stop() }
})

test('no answer: the request is taken back and nothing is paid', async () => {
  const mod = fakeMod(() => null)
  try {
    const { m, bridge, offer } = market(mod.root)
    const before = bridge.getWallet('Hero')
    await assert.rejects(m.purchaseAsync('Hero', offer.id), /did not answer in time/)
    assert.equal(m.offers.has(offer.id), true)
    assert.deepEqual(bridge.getWallet('Hero'), before)
    assert.deepEqual(readdirSync(join(mod.root, 'data', 'waypoint-tools', 'requests')).filter(f => f.endsWith('.json')), [])
  } finally { mod.stop() }
})

test('the same offer cannot be bought twice while it is being delivered', async () => {
  const mod = fakeMod(() => ({ ok: true, message: 'ok' }))
  try {
    const { m, offer } = market(mod.root)
    const first = m.purchaseAsync('Hero', offer.id)
    await assert.rejects(m.purchaseAsync('Hero', offer.id), /no longer available/)
    await first
  } finally { mod.stop() }
})

test('game not running: refused before any request is written', async () => {
  const mod = fakeMod(() => ({ ok: true, message: 'ok' }))
  mod.stop()
  writeFileSync(join(mod.root, 'data', 'waypoint-tools', 'loaded.json'), JSON.stringify({ protocol: 1, pid: 999999, actions: ['item_give'] }))
  const { m, offer } = market(mod.root)
  await assert.rejects(m.purchaseAsync('Hero', offer.id), /LocalExile is not running/)
})

test('uniques are refused until the le-trade-bridge mod exists', async () => {
  const mod = fakeMod(() => ({ ok: true, message: 'ok' }))
  try {
    const { m } = market(mod.root)
    const u = [...m.offers.values()].find(o => o.item.rarity === 'unique')!
    await assert.rejects(m.purchaseAsync('Hero', u.id), /le-trade-bridge/)
    assert.equal(mod.seen.length, 0)
  } finally { mod.stop() }
})

// P5 step 3: le-trade-bridge's ping, against a fake mod in data/mods/le-trade-bridge.
import { BridgeClient } from '../src/domain/localexile.ts'
test('le-trade-bridge ping: answer, not loaded, no answer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'le-br-'))
  const dir = join(root, 'data', 'mods', 'le-trade-bridge')
  const client = new BridgeClient(root, 600, 20)
  assert.match((await client.ping()).message, /not loaded/)
  mkdirSync(join(dir, 'requests'), { recursive: true }); mkdirSync(join(dir, 'replies'), { recursive: true })
  writeFileSync(join(dir, 'loaded.json'), JSON.stringify({ protocol: 1, version: '0.1.0', pid: process.pid, actions: ['ping'] }))
  assert.match((await client.ping()).message, /did not answer/)
  assert.deepEqual(readdirSync(join(dir, 'requests')).filter(f => f.endsWith('.json')), [], 'unanswered request taken back')
  const timer = setInterval(() => {
    for (const f of readdirSync(join(dir, 'requests')).filter(f => f.endsWith('.json'))) {
      const req = JSON.parse(readFileSync(join(dir, 'requests', f), 'utf8'))
      const id = f.slice(0, -5)
      writeFileSync(join(dir, 'replies', `${id}.json`), JSON.stringify({ protocol: 1, id, ok: req.action === 'ping', message: 'pong', data: { version: '0.1.0', gatewayPid: 1, inGame: ['Sexy_Ballista'] } }))
      renameSync(join(dir, 'requests', f), join(dir, 'requests', `${f}.done`))
    }
  }, 20)
  try {
    const r = await client.ping()
    assert.equal(r.ok, true)
    assert.deepEqual(r.data?.inGame, ['Sexy_Ballista'])
  } finally { clearInterval(timer) }
})
