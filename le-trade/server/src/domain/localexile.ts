// P5 step 2: gives items to a character in LocalExile through the waypoint-tools mod's file protocol
// (LocalExile-Mods, mods/waypoint-tools/README.md): request data/waypoint-tools/requests/<id>.json, answer in replies/<id>.json.
// Nothing listens on the network; the mod carries the request out on the character's next tick.
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, readFile, rename, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { toGiveSpec, SpecError } from './item-spec.ts'
import type { Item } from './types.ts'
import type { MerchantSnapshot } from './market.ts'
import type { StashSnapshot } from './wealth.ts'

export interface GiveResult { ok: boolean; message: string }

/** Puts items into a character's inventory in the game. */
export interface ItemGiver {
  /** Whether the game side is there (mod loaded by a running Gateway). */
  available(): Promise<boolean>
  give(character: string, item: Item): Promise<GiveResult>
}

interface Loaded { protocol: number; pid: number; version?: string; actions?: string[] }

const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }

export class WaypointToolsGiver implements ItemGiver {
  private readonly dir: string
  /** The mod answers "not in game" after 30 s; wait a little longer than that. */
  constructor(localExileDir: string, private timeoutMs = 35_000, private pollMs = 100) {
    this.dir = join(localExileDir, 'data', 'waypoint-tools')
  }

  async available(): Promise<boolean> {
    try {
      const loaded = JSON.parse(await readFile(join(this.dir, 'loaded.json'), 'utf8')) as Loaded
      return loaded.protocol === 1 && (loaded.actions ?? []).includes('item_give') && pidAlive(loaded.pid)
    } catch { return false }
  }

  async give(character: string, item: Item): Promise<GiveResult> {
    let spec
    try { spec = toGiveSpec(item) } catch (e) { if (e instanceof SpecError) return { ok: false, message: e.message }; throw e }
    if (spec.unique) return { ok: false, message: 'uniques can only be delivered by the le-trade-bridge mod (not built yet)' }
    if (!(await this.available())) return { ok: false, message: 'LocalExile is not running (waypoint-tools mod not loaded)' }

    const id = randomUUID()
    const requests = join(this.dir, 'requests'), reply = join(this.dir, 'replies', `${id}.json`)
    await mkdir(requests, { recursive: true })
    const { unique: _u, ...give } = spec
    // Write as .tmp and rename, so the mod never reads half of it.
    await writeFile(join(requests, `${id}.tmp`), JSON.stringify({ action: 'item_give', character, item: give }))
    await rename(join(requests, `${id}.tmp`), join(requests, `${id}.json`))

    const deadline = Date.now() + this.timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(reply)) {
        try {
          const r = JSON.parse(await readFile(reply, 'utf8')) as { ok: boolean; message: string }
          await rm(reply, { force: true })
          return { ok: !!r.ok, message: r.message ?? '' }
        } catch { /* still being written: next poll */ }
      }
      await new Promise(res => setTimeout(res, this.pollMs))
    }
    // No answer: take the request back if the mod has not picked it up, so it is not given later unpaid.
    const pending = join(requests, `${id}.json`)
    if (existsSync(pending)) { await rm(pending, { force: true }); return { ok: false, message: 'the game did not answer in time' } }
    return { ok: false, message: 'the game did not answer in time; check the inventory before buying again' }
  }
}

/**
 * P5 step 3: LE.trade's own mod, le-trade-bridge (le-trade/mod/le-trade-bridge): the same file protocol under
 * data/mods/le-trade-bridge/ (requests/, replies/), plus events/ for what happens in game (Faustus's shop, ASYNC-TRADE.md).
 */
export class BridgeClient {
  private readonly dir: string
  constructor(localExileDir: string, private timeoutMs = 5_000, private pollMs = 50) {
    this.dir = join(localExileDir, 'data', 'mods', 'le-trade-bridge')
  }

  /** The mod's loaded.json when a running Gateway serves it, else null. */
  async loaded(): Promise<Loaded | null> {
    try {
      const l = JSON.parse(await readFile(join(this.dir, 'loaded.json'), 'utf8')) as Loaded
      return l.protocol === 1 && pidAlive(l.pid) ? l : null
    } catch { return null }
  }

  /** Sends one request and waits for the reply; ok false with a reason when the mod is not there or does not answer. */
  async request<T = unknown>(action: string, body: Record<string, unknown> = {}): Promise<{ ok: boolean; message: string; data?: T }> {
    if (!(await this.loaded())) return { ok: false, message: 'le-trade-bridge mod not loaded (LocalExile not running?)' }
    const id = randomUUID()
    const requests = join(this.dir, 'requests'), reply = join(this.dir, 'replies', `${id}.json`)
    await mkdir(requests, { recursive: true })
    await writeFile(join(requests, `${id}.tmp`), JSON.stringify({ action, ...body }))
    await rename(join(requests, `${id}.tmp`), join(requests, `${id}.json`))
    const deadline = Date.now() + this.timeoutMs
    while (Date.now() < deadline) {
      if (existsSync(reply)) {
        try {
          const r = JSON.parse(await readFile(reply, 'utf8')) as { ok: boolean; message: string; data?: T }
          await rm(reply, { force: true })
          return { ok: !!r.ok, message: r.message ?? '', data: r.data }
        } catch { /* being written */ }
      }
      await new Promise(res => setTimeout(res, this.pollMs))
    }
    await rm(join(requests, `${id}.json`), { force: true })
    return { ok: false, message: 'le-trade-bridge did not answer in time' }
  }

  ping() { return this.request<{ version: string; gatewayPid: number; inGame: string[] }>('ping') }
}

/**
 * ASYNC-TRADE.md phase A: follows the Merchant Tab snapshots the mod writes (data/mods/le-trade-bridge/merchant/<account>@<league>.json)
 * and keeps the market's Merchant Tab Listings equal to them. At start, Listings whose snapshot is gone are dropped.
 */
export class MerchantFeed {
  private readonly dir: string
  private seen = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null

  constructor(localExileDir: string, private sync: (s: MerchantSnapshot) => { listed: number; skipped: string[] },
    private dropExcept: (keys: Set<string>) => number, private log: (m: string) => void = () => {}) {
    this.dir = join(localExileDir, 'data', 'mods', 'le-trade-bridge', 'merchant')
  }

  /** Reads every snapshot once (dropping Listings without one), then follows changes every `intervalMs`. */
  async start(intervalMs = 1000): Promise<void> {
    const keys = await this.poll()
    const dropped = this.dropExcept(keys)
    if (dropped) this.log(`merchant tabs: ${dropped} listing(s) dropped, their snapshot is gone`)
    this.timer = setInterval(() => void this.poll().catch(e => this.log(`merchant tabs: ${(e as Error).message}`)), intervalMs)
    this.timer.unref()
  }

  stop(): void { if (this.timer) clearInterval(this.timer) }

  /** Syncs the snapshots that changed since the last look; returns the keys of all there are. */
  async poll(): Promise<Set<string>> {
    const keys = new Set<string>()
    let files: string[]
    try { files = (await readdir(this.dir)).filter(f => f.endsWith('.json')) } catch { return keys }
    for (const f of files) {
      const file = join(this.dir, f)
      let s: MerchantSnapshot
      let mtime: number
      try {
        mtime = (await stat(file)).mtimeMs
        if (this.seen.get(f) === mtime) { const k = this.keys.get(f); if (k) keys.add(k); continue }
        s = JSON.parse(await readFile(file, 'utf8')) as MerchantSnapshot
      } catch { continue } // being replaced: next look
      if (!s.account || s.league === undefined || !Array.isArray(s.items)) continue
      const key = `${s.account}@${s.league}`
      keys.add(key)
      this.keys.set(f, key)
      this.seen.set(f, mtime)
      const r = this.sync(s)
      this.log(`merchant tab ${key} (${s.character}): ${r.listed} listed` + (r.skipped.length ? `; not listed: ${r.skipped.join('; ')}` : ''))
    }
    return keys
  }

  private keys = new Map<string, string>()
}

/**
 * The Wealth page: follows the stash snapshots the mod writes (data/mods/le-trade-bridge/stash/<account>@<league>.json, StashSnapshots.cs)
 * and hands each new one to `take`. The mod writes only for characters online and only on a change.
 */
export class StashFeed {
  private readonly dir: string
  private seen = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null

  constructor(localExileDir: string, private take: (s: StashSnapshot) => void, private log: (m: string) => void = () => {}) {
    this.dir = join(localExileDir, 'data', 'mods', 'le-trade-bridge', 'stash')
  }

  async start(intervalMs = 1000): Promise<void> {
    await this.poll()
    this.timer = setInterval(() => void this.poll().catch(e => this.log(`stash snapshots: ${(e as Error).message}`)), intervalMs)
    this.timer.unref()
  }

  stop(): void { if (this.timer) clearInterval(this.timer) }

  /** Reads the snapshots that changed since the last look; returns how many. */
  async poll(): Promise<number> {
    let files: string[]
    try { files = (await readdir(this.dir)).filter(f => f.endsWith('.json')) } catch { return 0 }
    let n = 0
    for (const f of files) {
      const file = join(this.dir, f)
      try {
        const mtime = (await stat(file)).mtimeMs
        if (this.seen.get(f) === mtime) continue
        const s = JSON.parse(await readFile(file, 'utf8')) as StashSnapshot
        if (!s.account || s.league === undefined || !Array.isArray(s.tabs)) continue
        this.seen.set(f, mtime)
        this.take({ ...s, inventory: s.inventory ?? [], earnings: s.earnings ?? [] })
        n++
      } catch { continue } // being replaced: next look
    }
    return n
  }
}

/** A character in game and the address its client connects from (players.json, written by the mod). */
export interface GamePlayer { character: string; account: string; league: string; address: string }

/** This machine's own addresses (a browser here may come in over its LAN address while the game uses 127.0.0.1). */
const ownAddresses = new Set(Object.values(networkInterfaces()).flat().filter(Boolean).map(i => i!.address.toLowerCase()))

/** "::ffff:127.0.0.1" -> "127.0.0.1"; loopback and this machine's own addresses -> "this machine". */
export function normalAddress(a: string): string {
  const v = a.trim().replace(/^::ffff:/i, '').replace(/%.*$/, '').toLowerCase()
  return v === '::1' || v.startsWith('127.') || v === 'localhost' || ownAddresses.has(v) ? 'this machine' : v
}

/**
 * Auto login: who plays on which machine. The mod writes data/mods/le-trade-bridge/players.json (character, account, league, client
 * address); a browser from the same address is that player. Only while the mod's Gateway runs (a stale file says nothing).
 */
export class GamePlayers {
  private readonly file: string
  private cache: { mtime: number; players: GamePlayer[] } | null = null

  constructor(localExileDir: string, private bridge: BridgeClient) {
    this.file = join(localExileDir, 'data', 'mods', 'le-trade-bridge', 'players.json')
  }

  async all(): Promise<GamePlayer[]> {
    if (!(await this.bridge.loaded())) return []
    try {
      const mtime = (await stat(this.file)).mtimeMs
      if (this.cache?.mtime !== mtime) {
        const json = JSON.parse(await readFile(this.file, 'utf8')) as { players?: GamePlayer[] }
        this.cache = { mtime, players: Array.isArray(json.players) ? json.players : [] }
      }
      return this.cache.players
    } catch { return this.cache?.players ?? [] }
  }

  /** The characters playing from this address (a browser's request address). */
  async at(address: string): Promise<GamePlayer[]> {
    const a = normalAddress(address)
    return (await this.all()).filter(p => normalAddress(p.address) === a)
  }
}
