# LE.trade Bridge (`le-trade-bridge`)

A local trade market for LocalExile: search, buy and sell equipment on a simulated league market at
`http://localhost:3100/`, with simulated buyers and sellers whose prices follow a real league's economy. The mod starts
the LE.trade server with the game (LocalExile's own Node, nothing to install). In game, `/letrade` opens it in the
browser. Bought items go straight into the game; items priced in Faustus's Merchant Tab are listed on the market.
In game, the Trade Market panel searches the same market, and Faustus's Currency Exchange trades every currency item
at Path of Exile 3.29 (Allflame) prices for the market's league day, each item a little different per league
(see Faustus's Currency Exchange below).

Works with LocalExile's development build (`main` from commit `b46345409`); v0.6.1-beta is not supported. LocalExile is
not part of LE.trade: get it yourself. The in-game Trade Market framing, "Leave Hideout" and Ctrl + click with a price
into a merchant tab are LocalExile's own there. The mod turns off the game client's Trade Market rate limit (5 bytes of
`Client\Game.patched.exe`, setting `clientRateLimitOff`): see [CLIENT-PATCH.md](../../../CLIENT-PATCH.md).

The market, listings and database stay in `data\mods\le-trade-bridge` and `data\mods\le-trade-bridge`; an update keeps them.

## Settings (Waypoint → Mods → LE.trade Bridge)

| Setting (Waypoint) | Default | |
|---|---|---|
| `autostart` | true | start LE.trade with the game; off stops a running one at the next load |
| `port` | 3100 | `http://localhost:<port>/` |
| `openBrowser` | true | `/letrade` opens the default browser (only for a player on this computer) |
| `lan` | false | listen on every address instead of 127.0.0.1 (advanced) |
| `performance` | normal | Low end / Normal / High end / Custom: sets max offers, market size, tick, living market round, server memory limit and price history days (table below) |
| `maxOffers` | 100000 | Custom only (advanced): caps the generated offers of every League Phase (`LE_MAX_OFFERS`); restock and unique copies shrink with it, a lower cap trims the saved stock at the next start |
| `marketSize` | 4 | Custom only (advanced): how many players list (`LE_STOCK_SCALE`) |
| `tickSeconds` | 5 | Custom only (advanced): market tick in seconds (`LE_TICK_SECONDS`, overrides `selling.json`) |
| `revalueMinutes` | 10 | Custom only (advanced): living market round in minutes, 0 = off (`LE_REVALUE_MINUTES`, overrides `selling.json` `living`) |
| `memoryLimitMb` | 0 | Custom only (advanced): Node heap cap of the server (`--max-old-space-size`), 0 = Node's own |
| `historyDays` | 7 | Custom only (advanced): days of hourly price history kept (`LE_HISTORY_DAYS`) |
| `faustusExchange` | true | Faustus's Currency Exchange trades at LE.trade's 3.29 economy (below); turn the liveeconomy mod off with it |
| `asyncWindow` | true | Faustus's "Purchase Items" opens the game's Merchant window; off: the plain vendor window (advanced) |
| `clientRateLimitOff` | true | changes 5 bytes of `Client\Game.patched.exe` at the next start so the client's own Trade Market rate limit never locks; off puts the original bytes back ([CLIENT-PATCH.md](../../../CLIENT-PATCH.md)) |

A change to port, LAN or the performance settings restarts the LE.trade server.

| Performance | Max offers | Market size | Tick | Living market | Memory limit | Price history |
|---|---|---|---|---|---|---|
| Low end | 15,000 | 1 | 10 s | 30 min | 768 MB | 3 days |
| Normal | 40,000 | 2 | 5 s | 15 min | Node's own | 7 days |
| High end | 100,000 | 4 | 5 s | 10 min | Node's own | 7 days |
| Custom | the advanced values | | | | | |

Measured on a fresh late-league market (`late` phase): Low end 18,761 offers, 180 MB heap, 475 MB process memory; High end
124,778 offers, 654 MB heap, 1.4 GB process memory. The copies of each unique (listUniques) come on top of Max offers.

## Build and install

```powershell
dotnet build le-trade\mod\le-trade-bridge -p:BundleServer=true -p:LocalExileRoot=<LocalExile folder>
```

Builds the web UI and the server bundle, then the mod into `<LocalExile>\Mods\Binaries\le-trade-bridge\`, compiled
against that installation's own `app\GameServer.*.dll` and `Modules\Core\Game\bin\game.dll`. A running Gateway loads or
reloads it; Waypoint shows it under Mods. Without `BundleServer` the build copies an existing `le-trade\server\dist` (or
warns that there is none). Release zips: `le-trade\scripts\package-release.ps1`.

## The LE.trade server

The Gateway that runs the game (the one `loaded.json` names) starts `server\le-trade-server.mjs` with LocalExile's own
`Tools\node\node.exe`: no shell, no npm at the player's. Its database, icon mirror and `server.log` are in
`data\mods\le-trade-bridge\`. A job object ends it with
the Gateway, a crash included. A mod reload keeps the running server when bundle, port, LAN and the performance settings are unchanged
(`data\mods\le-trade-bridge\server.json`). In game: `/letrade` opens it in the browser (not `/trade`: the client keeps that command for itself); each character is told the address once.

## Faustus's Currency Exchange (`FaustusExchange.cs`)

With `faustusExchange` on, the mod asks the LE.trade server every 5 minutes for `/api/le/exchange-rates` and hands the
answer to LocalExile's exchange (`ExchangeRateStore.Publish`, the file format of the liveeconomy mod), in place of live
prices. The server builds it from poe.ninja's Allflame (3.29) Currency Exchange history (`server/src/data/ninja/allflame-exchange.json`)
for the League Clock's day:

- every item the exchange lists (client.db `CurrencyExchange`, 1 053): poe.ninja's price of that day (574 items), the
  economy dump's (3), or an estimate (476, mostly divination cards poe.ninja never listed: the cheap end of their category;
  currency shards: their orb / 20);
- each price rolled within ±10% per league (a fixed offset per item and a slow weekly drift, from the league seed), so no
  two leagues trade at the same prices; LE.trade's own currency rates use the same prices;
- an item only from the day it really traded in Allflame, a thin market only in some hours: no Mirror on day 1 or 2, one
  in most hours of day 3, every hour from day 4.

Both this and liveeconomy write `data\currency-exchange-rates.json`: turn liveeconomy off. Nothing goes to the internet.

## Protocol 1 (`data/mods/le-trade-bridge/`)

- `loaded.json`: `{"protocol": 1, "version", "pid", "started", "actions": [...]}` while a Gateway serves the mod (the first one
  to load it in this folder; a Gateway started only for `commands`/`values` leaves it alone).
- `requests/<id>.json`: one JSON object `{"action": "...", ...}`, written as `<id>.tmp` and renamed.
- `replies/<id>.json`: `{"protocol": 1, "id", "ok", "message", "data"?}`, written before the request is removed.
- `events/<time>-<guid>.json`: `{"protocol": 1, "type", "at", ...}` – what happened in game, read and removed by LE.trade.

| Action | Answer `data` | Since |
|---|---|---|
| `ping` | `version`, `gatewayPid`, `inGame` (LocalExile's `Program.InGame`: connections that entered an area) | 0.1.0 |
| `sold` `{account, league, itemId, note, price: {amount, currency}, buyer?}` | `item`, `timestamp`; refused with `data.code = "gone"` when the item left the tab or its note changed | 0.1.0 |

`sold` works whether or not the seller is online: it takes the item from the account's Merchant
Tab, credits the Earnings in the note's currency and records the sale. The seller's client is told on its next tick
(`data/mods/le-trade-bridge/notices/<account>@<league>.json`): the item leaves the tab, "<item> has sold for <price>." in chat, the Sales
History line and the new Earnings.

- `merchant/<account>@<league>.json` (since 0.1.0): the account's Merchant Tab in that league,
  rewritten when it changes, kept when the character logs out. `{"protocol": 1, "account", "league", "character", "updated",
  "items": [{"itemId", "tab", "x", "y", "note", "price": {"amount", "currency"} | null, "item": {...}}]}`; `item` names its
  base and mods by game data id (`base`, `mods[].id/section/values`) with `name`, `rarity`, `ilvl`, `quality`, states,
  `influences` and socket groups. `price` is the Price Note read as `~price|~b/o <whole number> <currency>` (null: none
  LE.trade reads; the character is told once). LE.trade lists the priced items (`server/src/domain/game-item.ts`).

## Buying in game (`MarketPurchases.cs`)

- `travel` action `{who, kind: market|player, owner, offerId? | account, league, itemId}`: the character travels to the
  seller's hideout (`kind: player`) or the shared Market Hideout (owner `LE.trade Market`). It arrives beside Faustus
  (`ArriveAt`; his cell is remembered per hideout and owner in `data/mods/le-trade-bridge/faustus-cells.json`, estimated from
  LocalExile's hideout scene on a first visit). About a second after the client reports the area generated (`C→S 0x007d`,
  observed by a hook that lets the Gateway handle it as always), the mod sends `S→C 0x008e` for the wanted item, then the
  merchant window (`0x00c0` tabs, `0x008c` async mode). `0x008e` must come first: the client keeps the target for the
  next window.
- Faustus's "Purchase Items" (category `BuyAsyncTrade`) opens the same window. A bought item leaves it; the seller's side
  follows (`/api/le/game/complete` for a simulated merchant, `MerchantSales.Credit` for a player).

## The Trade Market panel (`MarketPanel.cs`)

The client's "The Market" sends GGG's trade API through the game connection. Requests: u16 id, u8 0, u32 request number,
then the payload. Answers: id + 1, u8 0, the request number, cint length + [u32 length][LZ4 block] of [u32 length][JSON],
u16 status 0.

| Request | Payload | Answered from LE.trade | Answer |
|---|---|---|---|
| `0x01da` / `0x01dc` / `0x01e0` | none | `/api/trade/data/items` / `stats` / `filters` | `0x01db` / `0x01dd` / `0x01e1` |
| `0x01e2` search | packed search JSON | `POST /api/trade/search/LE` | `0x01e3` |
| `0x01e4` fetch | packed `ids?query=…&realm=pc` + u16 str | `/api/trade/fetch/…` (whisper dropped), `/api/le/game/offers` | `0x01e5`: + u16 0, str "", u8 n, n × (str listing id, u16 len + item payload) |
| `0x01e8` | str `hideout_token` + u8 | `/api/le/game/travel/:token` → `travel` | `0x01e9` |
| `0x01e6` / `0x01ea` / `0x01ec` | str (+ u8) / u64 | ignore list: empty for now | id + 1 |

- Every request and answer is logged (`market: …` in the Gateway log). `data/mods/le-trade-bridge/market-map.json`
  (`{"0x01da": "/api/trade/data/items", …}`) overrides the data mapping without a rebuild.
- The variable-length requests (`0x01e2/e4/e6/e8/ea`) need LocalExile to frame them (`InstanceProtocol.MeasureTradeMarket`,
  our dev build); a mod cannot add framing.
