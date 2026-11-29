// LE.trade server. Env: PORT (3000), HOST (0.0.0.0 for LAN), LE_SEED, LE_DB, LE_RATES_FILE / LE_RATES_URL, LE_LEAGUE,
// LE_BRIDGE (simulated | localexile: purchases go into the game), LE_LOCALEXILE_DIR (the LocalExile folder),
// LE_MARKET_CONSOLE (1: open the Market console window on start; default: on with npm run dev, off otherwise).
// With --le-cli <command> it runs a dev command against a running server instead (src/dev/le-cli.ts).
import { DatabaseSync } from 'node:sqlite'
import cors from '@fastify/cors'
import Fastify from 'fastify'
import { registerCharacterWindow } from './api/character-window.ts'
import { registerLeApi } from './api/le.ts'
import { registerWebUi } from './api/web.ts'
import { LEAGUE, registerTradeApi } from './api/trade.ts'
import { SimulatedInventory } from './domain/bridge.ts'
import { selling } from './domain/data.ts'
import { Market } from './domain/market.ts'
import { Exchange } from './domain/exchange.ts'
import { RateSource } from './domain/rates.ts'
import { BridgeClient, GamePlayers, MerchantFeed, StashFeed, WaypointToolsGiver } from './domain/localexile.ts'
import { registerAuth } from './api/auth.ts'
import { AuthSessions, GameAccounts } from './domain/auth.ts'
import { WealthTracker } from './domain/wealth.ts'
import { registerWealthApi } from './api/wealth.ts'
import { Chat } from './domain/chat.ts'
import { registerChatApi } from './api/chat.ts'
import { jonathanOnFirstMirror } from './domain/jonathan.ts'
import { DB_FILE } from './paths.ts'
import { runCli } from './dev/le-cli.ts'
import { openMarketConsole } from './dev/open-console.ts'

const cli = process.argv.indexOf('--le-cli')
if (cli >= 0) {
  try { await runCli(process.argv.slice(cli + 1)) } catch (e) { console.error(`error: ${(e as Error).message}`); await new Promise(r => setTimeout(r, 10_000)) }
  process.exit(0)
}

const app = Fastify({ logger: { level: 'info' }, maxParamLength: 1000 }) // fetch/:ids carries up to 10 ids
await app.register(cors, { origin: true })

const db = new DatabaseSync(DB_FILE)
// WAL: the Market Stock is saved every tick (stock-store.ts); a commit then only appends to the log instead of rewriting
// pages and waiting for the disk twice. NORMAL is safe with WAL (a power cut loses at most the last commits).
// journal_size_limit: a phase change writes the whole stock in one commit; afterwards the log shrinks back to 8 MB.
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 8388608')
const bridge = new SimulatedInventory(db)
const rates = new RateSource()
await rates.refresh(m => app.log.info(m))
setInterval(() => void rates.refresh(m => app.log.info(m)), 3_600_000).unref()

const started = Date.now()
// LE_SEED pins the league roll; without it the league seed lives in the database (New League rolls a new one).
const market = new Market(db, bridge, rates, process.env.LE_SEED ? Number(process.env.LE_SEED) : undefined)
// Market time speed (the mod's setting, LE_CLOCK_SPEED: x real time, 0 = stopped). Applied when the setting changes;
// /letrade speed changes it for this market until the setting is changed again.
if (process.env.LE_CLOCK_SPEED !== undefined && market.metaGet('clockSetting') !== process.env.LE_CLOCK_SPEED) {
  const s = Number(process.env.LE_CLOCK_SPEED)
  if (Number.isFinite(s) && s >= 0) { market.setSpeed(s); market.metaSet('clockSetting', process.env.LE_CLOCK_SPEED) }
}
market.onEvent = e => console.log(`[market] ${e.label}: ${e.headline} (${Math.round((e.end - e.start) / 3_600_000)} h)`)
let mod: BridgeClient | null = null
let players: GamePlayers | null = null
let accounts: GameAccounts | null = null
// The Wealth page: net worth of each account (game) or Profile (simulated), recorded every minute.
const wealth = new WealthTracker(db, market, bridge, rates, LEAGUE)
// Market chat, and Jonathan Rogers, who writes to a player the first time their worth reaches a Mirror.
const chat = new Chat(db)
wealth.onFirstMirror = r => { jonathanOnFirstMirror(chat, r); app.log.info(`wealth: ${r.owner} reached a Mirror, Jonathan Rogers wrote to ${r.character}`) }
if (process.env.LE_BRIDGE === 'localexile') {
  const dir = process.env.LE_LOCALEXILE_DIR ?? 'C:/Games/LocalExile 3.29.0/LocalExile'
  market.giver = new WaypointToolsGiver(dir)
  mod = new BridgeClient(dir)
  // Auto login: a browser on the machine a character plays from is that character.
  players = new GamePlayers(dir, mod)
  // Sign-in with the LocalExile account (its auth.db and characters.db, read-only).
  accounts = new GameAccounts(dir)
  const pong = await mod.ping()
  app.log.info(`le-trade-bridge: ${pong.ok ? `v${pong.data?.version}, in game: ${pong.data?.inGame.join(', ') || 'nobody'}` : pong.message}`)
  app.log.info(`purchases go into the game through waypoint-tools in ${dir} (${await market.giver.available() ? 'running' : 'not running now'})`)
  // Merchant Tab Listings (ASYNC-TRADE.md phase A): the mod's snapshots of each account's Merchant Tab.
  const feed = new MerchantFeed(dir, s => market.syncMerchantTab(s), keys => market.dropMerchantTabsExcept(keys), m => app.log.info(m))
  await feed.start()
  // The Wealth page: the mod's snapshots of each account's personal stash, inventory, gold and earnings.
  await new StashFeed(dir, s => wealth.setSnapshot(s), m => app.log.info(m)).start()
  // Phase B: a simulated buyer's sale of a Merchant Tab Listing is carried out in the game first.
  const client = mod
  market.sellInGame = async (o, buyer) => {
    const r = await client.request<{ code?: string }>('sold', { account: o.game!.account, league: o.game!.league, itemId: o.game!.itemId, note: o.game!.note, price: o.price, buyer })
    app.log.info(`merchant tab sale of ${o.item.name} (${o.game!.character}): ${r.ok ? 'done' : r.message}`)
    return { ok: r.ok, message: r.message, code: r.data?.code ?? (r.message.startsWith('gone') ? 'gone' : undefined) }
  }
}
// Dev: start at any league day (LE_DAY=12) and let the league run on (LE_DAY_MINUTES = real minutes per league day).
if (process.env.LE_DAY) market.setPhase(`day:${process.env.LE_DAY}`)
if (process.env.LE_DAY_MINUTES) market.setClock(Number(process.env.LE_DAY_MINUTES))
app.log.info(`market stock ready: ${market.offers.size} offers (${market.phase.label}) in ${Date.now() - started} ms`)
setInterval(() => market.tick(), selling.tickSeconds * 1000).unref()
setInterval(() => { try { wealth.tick() } catch (e) { app.log.warn(`wealth: ${(e as Error).message}`) } }, 60_000).unref()
// Ctrl+C / stop: the last seconds of the market are saved too (a killed process loses at most one tick).
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { try { market.save(); db.close() } finally { process.exit(0) } })

const exchange = new Exchange(rates, bridge)
// Sign-in first: its hook guards the Profile routes registered below.
registerAuth(app, { accounts, sessions: new AuthSessions(db), players })
registerTradeApi(app, market, exchange)
registerLeApi(app, market, bridge, rates, exchange, mod)
registerCharacterWindow(app, market, bridge)
registerWealthApi(app, wealth)
// Market chat: global channel and DMs between Profiles.
registerChatApi(app, chat)
await registerWebUi(app, { dev: process.argv.includes('--web-dev') })
app.log.info(`trade UI at /trade/search/${LEAGUE}`)

// Start page: the trade search.
app.get('/', async (_req, reply) => reply.redirect(`/trade/search/${encodeURIComponent(LEAGUE)}`))

await app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '0.0.0.0' })
// The Market console: a window that shows the market simulation live (sales, buyers, prices).
if (process.env.LE_MARKET_CONSOLE === '1' || (process.env.LE_MARKET_CONSOLE === undefined && process.argv.includes('--web-dev'))) {
  try { app.log.info(openMarketConsole(Number(process.env.PORT ?? 3000))) } catch (e) { app.log.warn(`market console: ${(e as Error).message}`) }
}
