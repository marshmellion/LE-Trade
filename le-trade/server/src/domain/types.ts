// Domain types. Names follow GLOSSARY.md.

/** Valuation group of a rare item. */
export type Slot = 'boots' | 'gloves' | 'helmet' | 'body' | 'amulet' | 'ring' | 'belt' | 'weapon' | 'shield' | 'quiver' | 'jewel' | 'flask' | 'trinket'
/** Rares use a Slot; uniques are valued from poe.ninja and use 'unique'. */
export type ItemSlot = Slot | 'unique' | 'gem'
export type Grade = 'A' | 'C' | 'B'

/** Legacy rolled affix (items generated before the catalog). */
export interface RolledAffix { id: string; text: string; kind: 'prefix' | 'suffix'; tier: number; value: number }

/** One rendered line of a mod: in-game text, official trade stat id and the value searched by. */
export interface ModLine { text: string; trade?: string; value?: number }
/** A rolled mod (catalog Mods id) on an item. */
export interface ItemMod {
  id: string; name: string; kind: 'implicit' | 'prefix' | 'suffix'; tier: number; level: number; values: number[]; lines: ModLine[]
  /** Tiers in the mod's group (tier 1 = best). */
  tierCount?: number
  fractured?: boolean; crafted?: boolean; veiled?: boolean
  /** Foulborn (mutated) mod of a unique. */
  mutated?: boolean
}

export interface Item {
  id: string
  name: string
  baseType: string
  slot: ItemSlot
  rarity?: 'normal' | 'magic' | 'rare' | 'unique' | 'gem'
  /** False: listed unidentified (explicit mods hidden on the trade site, not searchable by them). */
  identified?: false
  /** Skill / support gem: level, transfigured, support (quality is `quality`). */
  /** Skill / support gem: level, transfigured, support (quality is `quality`); xp = its total experience (below the
   *  maximum level only: the tooltip's "Experience x/y", y = the next level's total from gems.json `xp`). */
  gem?: { level: number; support: boolean; transfigured: boolean; variant: string; xp?: number }
  /** Trade category id (e.g. armour.boots); uniques carry it, rares derive it from slot. */
  category?: string
  /** poe.ninja variant of a unique (e.g. "2 Jewels"), empty if none. */
  variant?: string
  ilvl: number
  w: number
  h: number
  meta: boolean
  icon?: string
  /** Legacy only. */
  affixes?: RolledAffix[]
  /** Item class (catalog), e.g. "Body Armour". */
  class?: string
  implicits?: ItemMod[]
  mods?: ItemMod[]
  quality?: number
  /** Where the base defences rolled in the base's range (0-100, "Base Percentile" on the trade site). */
  basePercentile?: number
  /** Socket groups, e.g. ["RGB", "G"] (linked within a group). */
  sockets?: string[]
  req?: { level: number; str: number; dex: number; int: number }
  props?: {
    ar?: number; ev?: number; es?: number; ward?: number; block?: number
    pmin?: number; pmax?: number; ele?: [number, number, string][]; chaos?: [number, number]
    aps?: number; crit?: number; range?: number; pdps?: number; edps?: number; dps?: number
  }
  corrupted?: boolean
  /** Corrupted twice (Vaal Temple / double corruption): two corruption implicits. */
  doubleCorrupted?: boolean
  /** Influences (official names: shaper, elder, crusader, redeemer, hunter, warlord). */
  influences?: Record<string, true>
  fractured?: boolean
  /** Searchable values by trade stat id (explicit, implicit, pseudo). */
  stats?: Record<string, number>
  /** Equipment slot (official inventoryId, e.g. "Helm", "Ring2", "Flask") while equipped; unset in the bag. */
  equipped?: string
  /** Flask belt position 0..4 when equipped in "Flask". */
  equippedX?: number
  /** Chosen cell in the Main Inventory (set by dragging in the viewer); first-fit when unset or blocked. */
  invX?: number; invY?: number
  /** Carries Searing Exarch / Eater of Worlds implicits. */
  eldritch?: boolean
  synthesised?: boolean; veiled?: boolean
  /** Foulborn unique: one mod replaced by a mutated mod (name carries the Foulborn prefix). */
  foulborn?: boolean
  /** Foil unique (Relic Vault / Reliquary Key): its foil finish ("Celestial Ruby", "Rainbow" ...), and the collector numbers
   *  reasons.ts rolls for it. */
  foil?: string; foilFactor?: number; foilMinDivines?: number
  /** An influenced unique: its collector numbers (reasons.ts). */
  influencedFactor?: number; influencedMinDivines?: number
  /** A double-synthesised / double-corrupted showpiece rare: its floor in divines (reasons.ts). */
  comboMinDivines?: number
  /** Elevated influence mods: the floor in divines for their count (reasons.ts). */
  elevatedMinDivines?: number
  /** An unidentified unique from a gamble seller (often in bulk). Valued like every unidentified unique: as that unique. */
  gamble?: boolean
  /** Mirrored (Mirror of Kalandra copy or a Reflecting Mist half): cannot be modified. */
  mirrored?: boolean
  /** Split by a Beastcrafting recipe (Split an item into two): cannot be split again. */
  split?: boolean
  /** Alternate art (race / event reward copy). */
  altArt?: boolean
  /** A special listing (specials.ts): what the site says about it, its Fair Value factor and floor in divines. */
  special?: { kind: 'altArt' | 'reflected' | 'bugged'; label: string; bug?: string; factor?: number; minDivines?: number }
  /** Enchants: Labyrinth enchant, or a cluster jewel's passive count / sockets / theme. */
  enchants?: ItemMod[]
}

export interface Price { amount: number; currency: string }

/** An item listed on LE.trade: generated (seller = null) or a Profile's Listing. */
export interface Offer {
  id: string
  item: Item
  price: Price
  priceChaos: number
  fairValueChaos: number
  seller: string | null
  indexedAt: number
  expiresAt: number
  /** When a simulated buyer takes it (Listings and, ADR 0008, generated Offers). */
  sellAt?: number
  /** Generated offers: the Seller Type that priced it (sellers.json) and when it lowers the price next. */
  sellerType?: string
  repriceAt?: number
  /** Generated offers: the simulated merchant (account, character, online status). */
  merchant?: Merchant
  /** Generated offers listed by a Farmer (farmers.json): its id. */
  farmer?: string
  /** A Listing from a character's Merchant Tab in LE (ADR 0005): where the item lies. Never expires. */
  game?: GameListing
}

export interface GameListing { account: string; league: string; character: string; itemId: number; tab: number; note: string }

export interface Merchant { account: string; character: string; status: 'online' | 'afk' | 'offline' }

export interface Sale { id: string; profile: string; item: string; price: Price; priceChaos: number; at: number }

export type Wallet = Record<string, number>

export interface Phase {
  id: string; label: string; priceScale: number; qualityBias: number
  minIlvl: number; maxIlvl: number; stockSize: number; restockPerMinute: number
  offerLifetimeHours: number
  /** Mean listed copies of a unique that has fully turned up (league.ts). */
  uniqueCopies: number
  /** Median Fair Value (chaos) a buyer needs for an item to be an upgrade: rises as the league gears up. */
  buyerBarChaos: number
  /** Median chaos a buyer can spend on one item: rises as the league gets richer. */
  buyerWealthChaos: number
  /** Multiplies the influenced / fractured / crafted / corrupted shares of generation.json. */
  craftScale: number
  /** Day of the real league (poe.ninja data) this phase corresponds to; drives unique prices and currency rates. */
  leagueDay: number
  /** Share of generated offers that are uniques (0..1). */
  uniqueShare: number
  /** Price level per category prefix (e.g. "weapon", "armour.helmet"); the longest match wins. Default 1. */
  categoryPriceScale?: Record<string, number>
  /** Supply per category prefix: multiplies how often rares of that category are generated. Default 1. */
  categorySupply?: Record<string, number>
  /** A day between named phases (phase-at.ts): the named phase whose per-phase ranges apply. */
  rangeId?: string
}
