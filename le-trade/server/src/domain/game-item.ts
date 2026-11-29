// ASYNC-TRADE.md phase A: an item from a character's Merchant Tab, as the le-trade-bridge mod describes it (MerchantShops.cs),
// becomes an LE.trade Item: the same lines, trade ids, properties and stats a generated item has, so search and Fair Value
// work on it. The inverse of item-spec.ts (toGiveSpec).
import { asSection, sectionLines, slotOf } from './generator.ts'
import { affixRules, baseTier, catalogBases, effectOf, withEffect, catalogMods, computeProps, computeStats, pools, renderMod, uniqueByName, veiledMods, type CatalogMod } from './catalog.ts'
import type { Item, ItemMod } from './types.ts'

export interface GameMod { id: string; section: 'implicit' | 'explicit' | 'enchant' | 'scourge' | 'hidden'; values: number[] }
/** The item as the mod writes it (base and mods by their game data ids). */
export interface GameItem {
  base: string | null; baseName: string | null; name: string | null
  rarity: 'normal' | 'magic' | 'rare' | 'unique'
  ilvl: number; quality: number; identified: boolean; corrupted: boolean; mirrored: boolean; split: boolean; synthesised: boolean
  /** The first this many explicit mods are fractured. */
  fractured: number
  stack: number
  influences: string[]
  /** Socket groups, e.g. ["RGB", "G"]. */
  sockets: string[]
  mods: GameMod[]
}

export class GameItemError extends Error {}

const baseById = new Map(catalogBases.map(b => [b.id, b]))
const veiledById = new Map(veiledMods.map(v => [v.id, v]))

/** An LE.trade Item with this id from a Merchant Tab item; throws GameItemError for what LE.trade does not trade. */
export function fromGameItem(g: GameItem, id: string): Item {
  const base = g.base ? baseById.get(g.base) : undefined
  if (!base) throw new GameItemError(`${g.name ?? g.baseName ?? g.base ?? 'item'}: LE.trade does not trade ${g.baseName ?? g.base ?? 'this'} (equipment, jewels and flasks only)`)
  const unique = g.rarity === 'unique' ? uniqueByName.get((g.name ?? '').replace(/^Foulborn /, '')) : undefined
  const crafted = new Set((base.crafted ? pools[base.crafted] ?? [] : []).map(e => e.mod))
  // Experimental bases: the game stores raw rolls; the tooltip (and trade) shows them with the base's mod effect.
  const rules = affixRules(base.implicits)

  const modOf = (m: GameMod, kind: ItemMod['kind']): ItemMod => {
    const veiled = veiledById.get(m.id)
    if (veiled) {
      const gen = veiled.generation
      return { id: m.id, name: veiled.name, kind: gen === 1 ? 'prefix' : 'suffix', tier: 0, level: 60, values: m.values, veiled: true,
        lines: [{ text: gen === 1 ? 'Veiled Prefix' : 'Veiled Suffix', ...(veiled.trade ? { trade: veiled.trade, value: 1 } : {}) }] }
    }
    const def: CatalogMod | undefined = catalogMods.get(m.id)
    // A mod the catalog does not know still shows: by its id, without a trade id.
    if (!def) return { id: m.id, name: '', kind, tier: 0, level: 1, values: m.values, lines: [{ text: m.id }] }
    // Tier on this base (as the game numbers it); mods outside its pools keep the catalog's number.
    const t = kind === 'implicit' ? undefined : baseTier(base, def.id)
    const tier = t?.tier ?? def.tier, tierCount = t ? t.tierCount : def.tierCount
    return { id: def.id, name: def.name, kind, tier, ...(tierCount ? { tierCount } : {}), level: def.level,
      values: m.values, lines: sectionLines(renderMod(def, withEffect(m.values, effectOf(rules, kind))), kind) }
  }
  const kindOf = (m: GameMod): ItemMod['kind'] => {
    if (g.rarity === 'unique') return 'prefix' // unique mods are neither: 'prefix' only marks them explicit
    const gen = catalogMods.get(m.id)?.generation ?? veiledById.get(m.id)?.generation
    return gen === 2 ? 'suffix' : 'prefix'
  }

  // Cluster jewels: passive count + theme, and jewel sockets, are written from the base's data (as generator.ts does).
  const clusterEnchant = (m: GameMod): ItemMod | null => {
    const c = base.cluster
    if (!c) return null
    if (m.id === 'JewelExpansionPassiveNodes') {
      const theme = c.themes.find(t => t.row === m.values[0])
      const n = m.values[1] ?? 0
      return { id: m.id, name: '', kind: 'implicit', tier: 0, level: 1, values: m.values, lines: [
        { text: `Adds ${n} Passive Skills`, ...(c.passivesTrade ? { trade: c.passivesTrade, value: n } : {}) },
        ...(theme?.lines ?? []).map((l, i) => ({ text: l, ...(i === 0 && theme!.trade ? { trade: theme!.trade, value: 1 } : {}) })),
      ] }
    }
    if (m.id === c.socketMod) {
      const n = m.values[0] ?? 0
      return { id: m.id, name: '', kind: 'implicit', tier: 0, level: 1, values: m.values, lines: [
        { text: n === 1 ? '1 Added Passive Skill is a Jewel Socket' : `${n} Added Passive Skills are Jewel Sockets`, ...(c.socketsTrade ? { trade: c.socketsTrade, value: n } : {}) },
      ] }
    }
    return null
  }
  const enchants = g.mods.filter(m => m.section === 'enchant').map(m => clusterEnchant(m) ?? modOf(m, 'implicit'))
  const implicits = g.mods.filter(m => m.section === 'implicit').map(m => modOf(m, 'implicit'))
  const mods = g.mods.filter(m => m.section === 'explicit' || m.section === 'scourge').map((m, i) => {
    let mod = modOf(m, kindOf(m))
    if (i < g.fractured) mod = { ...asSection(mod, 'fractured'), fractured: true }
    else if (crafted.has(m.id)) mod = { ...asSection(mod, 'crafted'), crafted: true }
    if (unique?.foulborn?.includes(m.id)) mod = { ...mod, mutated: true }
    return mod
  })
  const eldritch = implicits.some(m => { const gen = catalogMods.get(m.id)?.generation; return gen === 28 || gen === 29 })

  const category = unique?.category ?? base.category
  const magicName = [mods.find(m => m.kind === 'prefix')?.name, base.name, mods.find(m => m.kind === 'suffix')?.name].filter(Boolean).join(' ')
  const name = g.rarity === 'normal' ? base.name : g.rarity === 'magic' ? magicName : g.name ?? base.name
  const reqLevel = Math.max(base.dropLevel, ...mods.map(m => Math.floor(m.level * 0.8)))
  const scale = base.dropLevel ? reqLevel / base.dropLevel : 1
  const influences = g.influences.length ? Object.fromEntries(g.influences.map(i => [i, true as const])) : undefined
  const item: Item = {
    id, name, baseType: base.name, class: base.class, category,
    slot: g.rarity === 'unique' ? 'unique' : slotOf(category), rarity: g.rarity,
    ilvl: g.ilvl, w: unique?.w ?? base.w, h: unique?.h ?? base.h, meta: false, icon: unique?.icon ?? base.icon,
    implicits, mods,
    ...(g.identified ? {} : { identified: false as const }),
    ...(influences ? { influences } : {}), ...(g.fractured > 0 ? { fractured: true } : {}), ...(g.corrupted ? { corrupted: true } : {}),
    ...(eldritch ? { eldritch: true } : {}), ...(g.synthesised ? { synthesised: true } : {}), ...(g.mirrored ? { mirrored: true } : {}), ...(g.split ? { split: true } : {}),
    ...(mods.some(m => m.veiled) ? { veiled: true } : {}), ...(mods.some(m => m.mutated) ? { foulborn: true } : {}),
    ...(enchants.length ? { enchants } : {}),
    ...(base.quality ? { quality: g.quality } : {}),
    ...(g.sockets.length ? { sockets: g.sockets } : {}),
    req: { level: reqLevel, str: Math.round(base.req.str * scale), dex: Math.round(base.req.dex * scale), int: Math.round(base.req.int * scale) },
  }
  item.props = computeProps(item, base)
  item.stats = computeStats(item)
  return item
}
