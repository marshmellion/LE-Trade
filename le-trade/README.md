# LE.trade

A local trade site for LocalExile: a simulated league market with search, buying and selling. Players get it through
the `le-trade-bridge` mod (`mod/le-trade-bridge`), which starts this server with the game. This file is for development.

## Start

```
npm install
npm run dev          # LE.trade on http://localhost:3000 (LAN: 0.0.0.0), UI with hot reload
```

Or `npm start`: builds the UI (`web/dist`) and starts the server without watching.

## Web UI (`web/`)

LE.trade's own Vue 3 + TypeScript UI, modelled on the official trade site but without any of its code or site assets:

- `/trade/search/<league>[/<search>]`: search (item, filters, stat groups), results with Buy; `/trade/history`, `/trade/settings`, `/trade/about`
- `/account/inventory?profile=<name>`: stash (Purchases, Shop) next to equipment and bag; click to list, equip or unequip; drag to move, equip or unequip

Item and currency icons (game art) are the only third-party files: they are fetched once from the CDN into `server/cdn-cache/gen` (gitignored); `LE_CDN_OFFLINE=1` stops that.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | 3000 / 0.0.0.0 | Server address (0.0.0.0 = reachable over LAN) |
| `LE_SEED` | 1337 | Seed of the Market Stock |
| `LE_DB` | server/le-trade.db | SQLite file (Profiles, inventories, Listings) |
| `LE_RATES_FILE` / `LE_RATES_URL` | – | liveeconomy `rates.json` (file or e.g. `http://localhost:6114/rates.json`) |
| `LE_RATES_LEAGUE` | Current from the file | League within the rates file |
| `LE_LEAGUE` | Allflame | League name in the trade API |
| `LE_ALL_UNIQUES` | 1 | `0`: do not keep every unique on sale |
| `LE_BRIDGE` | simulated | `localexile`: purchases go into the game (character = profile name) through the waypoint-tools mod |
| `LE_LOCALEXILE_DIR` | `C:/Games/LocalExile 3.29.0/LocalExile` | the LocalExile folder (its `data/waypoint-tools/`) |
| `LE_DAY` | – | Dev: start at any league day (e.g. `7.5`); days between the named phases are interpolated |
| `LE_DAY_MINUTES` | – | Dev: League Clock, real minutes per league day (the day runs on by itself) |
| `LE_MARKET_CONSOLE` | on with `npm run dev`, else off | `1`: opens the Market console window on start (one per port); `0`: never. The mod always sets `0` (a development tool, not part of a release) |
| `LE_STOCK_SCALE` | 1 | market size: every phase lists this many times its offers, restocks that much faster and lists that many more copies of each unique (the mod sets it from "Market size", default 4) |
| `LE_MAX_OFFERS` / `LE_TICK_SECONDS` / `LE_REVALUE_MINUTES` | – | performance: cap of generated offers, market tick, living market round (the mod sets them from its settings) |
| `LE_SALES_LOG` | 500 | Dev: how many recent sales the sales log keeps (in memory) |

## Editable tables (`server/src/data`, restart to apply)

- `items/*.json`: Item Catalog, generated, do not edit. Rebuild after a client patch:
  `npm run import:items -w server -- <crafter.jsonl> "<LocalExile>\data"`, where `crafter.jsonl` is the output of
  `dotnet app\GameServer.Gateway.dll crafter` run in the LocalExile release folder
- `items/gems.json`, `items/forbidden.json`: skill/support gems and Forbidden notables from client.db, generated:
  `npm run import:gems -w server -- "<LocalExile>\data"`
- `generation.json`: Generation Engine shares (affix count, influence, fractured, crafted, corrupted)
- `valuation.json`: Valuation Matrix (grades A/C/B, tier factors, synergies); unique pricing: `uniqueRangesDiv` (chase-unique [min, max] in divines per phase), `uniqueSmoothingDays`, `unpricedUniqueCapChaos`
- `phases.json`: League Phases (price level, quality, stock size, demand)
- `selling.json`: sale limits (min/max wait, expiry, tick)
- `buyers.json`: Buyer Types: share over the league day, tag preferences, Willingness to Pay, upgrade bar, wealth, strategy
- `sellers.json`: Seller Types: asking factor, repricing, demand-aware pricing
- `feedback.json`: supply feedback (generation and Fair Value follow demand, damped) and oversupply (faster repricing, seller exit)
- `currencies.json`: currencies, fallback rates, starting wallet
- `builds.json`: Build Demand, how rares are priced when `valuation.json` `rareModel` is `builds` (the default): per slot, what a great item has (total life, total resistances, energy shield, spell suppression, +gem levels, weapon pDPS/eDPS ...), and Build Profiles (life and resistances, energy shield caster, crit attacker, spell caster, damage over time, minions, magic find, physical/elemental attacker, caster weapons) that weigh them; an item is worth what its best builds pay. `rareModel: "matrix"` goes back to the grade/tier matrix. Tune with `npx tsx scripts/calib-builds.ts week4 30000 --top` (`--fit` suggests exponent and base values)
- `valuation.json` `uniqueRolls`, `uniqueLinks`, `corruptionImplicits`: a unique's own copy against poe.ninja's typical one: roll quality (perfect rolls fetch a premium), 5 and 6 links, corruption implicits and double corruption (`scripts/calib-uniques.ts`). `generation.json` `uniqueCorruptedChance`, `uniqueCorruptOutcomes`, `doubleCorruptChance`: how many listed uniques a player corrupted
- `farmers.json`: Farmers, a share of the new listings: Heist farmers (replicas, experimented bases), Delvers (Delve and Abyss uniques, abyss jewels), boss rushers and uber boss killers (pinnacle uniques from LocalExile's drop tables), Legion 5-way farmers (timeless jewels), Blighters, minion gear crafters (+1 Raise Spectre Elder boots, +2 minion helmets ...) and crafters from hobby to mirror-tier (the best of many rares they made, perfect rolls and a name that sells). Each listing shows its farmer on the site (`scripts/farmers.ts`)
- `events.json`: Market events: build spikes (a streamer's unique), skill spikes (a gem), nerfs, supply floods and meta shifts (rares with a mod tag) that move Fair Value, demand and supply for some hours, rising to a peak and fading

## API

- Official-compatible: `GET /api/trade/data/{leagues,stats,items,static}`, `POST /api/trade/search/:league`, `GET /api/trade/fetch/:ids`
- Own: `GET /api/le/state`, `PUT /api/le/phase` (`{ phase: "week1" | "day:12" }`), `GET /api/le/profiles/:name`, `POST .../purchase`, `POST|DELETE .../listings`, `GET /api/le/query/:searchId` (body of a recent search)

- Price history and news: `GET /api/le/history?key=&hours=` (hourly average, lowest and highest sale price of an item kind: `unique:<name>`, `gem:<name>`, `rare:<base>`, `class:<item class>`, `base:<base>`; a search result's `le.historyKey`), `GET /api/le/events` (market events of the last two days)
- Dev: `GET /api/le/dev/sales?limit=&kind=&since=` (sales log), `GET|PUT /api/le/dev/clock` (`{ minutesPerDay, day }`, League Clock), `POST /api/le/dev/events` (`{ kind }`: start a market event now)

## Dev commands

The **Market console** (development tool) opens by itself with `npm run dev`, never from the mod: a window that shows every sale live — item, price, ×Fair Value, how long it was listed, the Buyer Type and the seller — plus a summary per minute. Closed by accident: `npm run le -w server -- watch`, or `POST /api/le/dev/console`.

```
npm run le -w server -- sales [--limit 30] [--kind simulated|listing|profile|game] [--follow]   # who bought what, from whom, at which price
npm run le -w server -- day 12            # jump to league day 12 (or day1 / week1 / week4 / late)
npm run le -w server -- clock 2 [day]     # 1 league day = 2 real minutes; "clock off" stops it
npm run le -w server -- state
```

`npm run le` talks to `http://localhost:3000`; the mod-started server is on 3100: `--url http://localhost:3100` or `LE_TRADE_URL`.

## Known limitations

- Synthesised implicits are picked by overlap with the base's own mod pool (client.db has no fractured-mod mapping)
- Lab enchants: only those with an official trade id (about 110 helmet, 3 boot; glove lab enchants no longer exist); Kingsmarch rune enchants on weapons (hand from the mod ids)
- Cluster jewel themes are equally likely (no weights in any client table; `clusterThemes` in generation.json); their value uses poe.ninja base prices per theme
- Foulborn uniques: the replaced mod is known only where family/stat match (20 of 392 mutated mods), otherwise random
- poe.ninja data is one league (Allflame): rows with Low confidence are dropped on import; chase uniques are clamped to typical league ranges, other uniques keep Allflame's price even where its meta skewed it
- poe.ninja unique variants are matched by a word heuristic on the rolled lines (174 of 177)
- Listings created before a catalog/generator change keep their old shape until they are sold or expire
- Misc filters mirrored, split, alternate art, foil and identified are not modelled; gem filters are 0 (no gems listed), Character Class finds nothing (no class-restricted items)
