// P5 step 1: an LE.trade item as LocalExile's /item_give spec (Agents/docs/dev/item-crafter.md in LocalExile),
// the JSON waypoint-tools and the le-trade-bridge mod build the in-game item from.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import { baseByName, catalogUniques } from './catalog.ts'
import { withAbyssSockets } from './generator.ts'
import type { Item, ItemMod } from './types.ts'

export interface GiveSpecMod { id: string; section: 'implicit' | 'explicit' | 'enchant'; values: number[] }
export interface GiveSpec {
  base: string
  rarity: 'normal' | 'magic' | 'rare' | 'unique'
  itemLevel: number
  quality: number
  identified: boolean
  states?: string[]
  fractured?: number
  /** Rare name: Words.dat keys [prefix, suffix]. */
  name?: [number, number]
  sockets?: string
  /** Sockets past the base's capacity or on a base without any, and Abyssal ones (A): a bugged item (specials.ts), or
   *  an item whose mods give Abyssal Sockets (Darkness Enthroned, Stygian Vise).
   *  Needs LocalExile's le-trade-patch anySockets (an older server ignores it and refuses such sockets). */
  anySockets?: true
  mods: GiveSpecMod[]
  /** Uniques: the unique's name, which /item_give cannot set; the le-trade-bridge mod does (P5 step 4). */
  unique?: string
}

const words = JSON.parse(readFileSync(join(DATA_DIR, 'items', 'words.json'), 'utf8')) as { list: number; key: number; text: string }[]
const wordKey = [new Map<string, number>(), new Map<string, number>()]
for (const w of words) { const t = w.text.trim(); if (!wordKey[w.list - 1]?.has(t)) wordKey[w.list - 1]?.set(t, w.key) } // suffix words start with a space

const INFLUENCES = ['shaper', 'elder', 'crusader', 'redeemer', 'hunter', 'warlord']
const uniqueBase = new Map(catalogUniques.map(u => [u.name, u.baseId]))

export class SpecError extends Error {}

const modOf = (m: ItemMod, section: GiveSpecMod['section']): GiveSpecMod => ({ id: m.id, section, values: [...m.values] })

/** Rare name "Dire Abyss" → its two word keys, if both words are known. */
export function rareNameKeys(name: string): [number, number] | undefined {
  const i = name.indexOf(' ')
  if (i < 0) return undefined
  const a = wordKey[0].get(name.slice(0, i)), b = wordKey[1].get(name.slice(i + 1))
  return a !== undefined && b !== undefined ? [a, b] : undefined
}

export function toGiveSpec(item: Item): GiveSpec {
  if (item.rarity === 'gem') throw new SpecError(`${item.name}: gems cannot be given to the game yet (/item_give builds equipment only)`)
  if (item.affixes && !item.mods) throw new SpecError(`${item.name || item.baseType}: legacy item, run npm run migrate:legacy first`)
  const rarity = (item.rarity ?? (item.slot === 'unique' ? 'unique' : 'rare')) as GiveSpec['rarity']
  const plainName = item.name.replace(/^Foulborn /, '')
  const base = rarity === 'unique' ? uniqueBase.get(plainName) ?? baseByName.get(item.baseType)?.id : baseByName.get(item.baseType)?.id
  if (!base) throw new SpecError(`unknown base "${item.baseType}"`)

  // Fractured mods must be the first explicits: /item_give fractures the first n.
  const explicits = (item.mods ?? []).slice().sort((a, b) => Number(!!b.fractured) - Number(!!a.fractured))
  const mods: GiveSpecMod[] = [
    ...(item.enchants ?? []).map(m => modOf(m, 'enchant')),
    ...(item.implicits ?? []).map(m => modOf(m, 'implicit')),
    ...explicits.map(m => modOf(m, m.kind === 'implicit' ? 'implicit' : 'explicit')),
  ]
  const states = [
    ...(item.corrupted ? ['corrupted'] : []),
    ...(item.mirrored ? ['mirrored'] : []),
    ...(item.split ? ['split'] : []),
    ...(item.synthesised ? ['synthesised'] : []),
    ...INFLUENCES.filter(i => item.influences?.[i]),
  ]
  const fractured = explicits.filter(m => m.fractured).length
  // A listing made before Abyssal Sockets were rolled (an older Darkness Enthroned or Wraithlord) still gets them.
  const sockets = item.special?.kind === 'bugged' ? item.sockets
    : withAbyssSockets({ ...item, sockets: [...(item.sockets ?? [])] }, baseByName.get(item.baseType)).sockets
  const spec: GiveSpec = {
    base, rarity, itemLevel: Math.max(1, Math.min(100, item.ilvl)), quality: item.quality ?? 0, identified: item.identified !== false, mods,
    ...(states.length ? { states } : {}),
    ...(fractured ? { fractured } : {}),
    // No sockets on the item = none, not the base's default.
    sockets: (sockets ?? []).join(' '),
    // Abyssal sockets (A) and a bugged item's extra sockets go past the base's ordinary capacity (a belt has none).
    ...((item.special?.kind === 'bugged' && (sockets ?? []).length) || (sockets ?? []).some(g => g.includes('A')) ? { anySockets: true as const } : {}),
  }
  if (rarity === 'rare') { const n = rareNameKeys(item.name); if (n) spec.name = n }
  if (rarity === 'unique') spec.unique = plainName
  return spec
}
