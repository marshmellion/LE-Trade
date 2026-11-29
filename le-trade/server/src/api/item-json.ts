// An Item in the official API's item format (trade fetch and character-window), shared by both.
import { baseByName, craftedLines, craftedOf, displayLines, enchantLines, explicitLines, explicitOf, fracturedLines, fracturedOf, implicitLines, mutatedLines, veiledLines } from '../domain/catalog.ts'
import { gemByName, gemXpRange } from '../domain/gems.ts'
import type { Item, ItemMod } from '../domain/types.ts'
import { generation } from '../domain/data.ts'

type Prop = { name: string; values: [string, number][]; displayMode: number; type?: number }
const CLASS_NAME: Record<string, string> = {
  'One Hand Sword': 'One Handed Sword', 'Thrusting One Hand Sword': 'One Handed Sword', 'One Hand Axe': 'One Handed Axe',
  'One Hand Mace': 'One Handed Mace', 'Two Hand Sword': 'Two Handed Sword', 'Two Hand Axe': 'Two Handed Axe', 'Two Hand Mace': 'Two Handed Mace',
}
const ELE_COLOUR: Record<string, number> = { fire: 4, cold: 5, lightning: 6 }

const foilIndex = (f: string) => Math.max(1, Object.keys(generation.foilKinds ?? {}).indexOf(f) + 1)

function properties(it: Item): Prop[] {
  const p = it.props ?? {}
  const out: Prop[] = []
  const q = it.quality ?? 0
  if (p.dps !== undefined && it.class) out.push({ name: CLASS_NAME[it.class] ?? it.class, values: [], displayMode: 0 })
  if (q) out.push({ name: 'Quality', values: [[`+${q}%`, 1]], displayMode: 0, type: 6 })
  if (p.block) out.push({ name: 'Chance to Block', values: [[`${p.block}%`, 0]], displayMode: 0, type: 15 })
  if (p.ar) out.push({ name: 'Armour', values: [[String(p.ar), 1]], displayMode: 0, type: 16 })
  if (p.ev) out.push({ name: 'Evasion Rating', values: [[String(p.ev), 1]], displayMode: 0, type: 17 })
  if (p.es) out.push({ name: 'Energy Shield', values: [[String(p.es), 1]], displayMode: 0, type: 18 })
  if (p.ward) out.push({ name: 'Ward', values: [[String(p.ward), 1]], displayMode: 0, type: 54 })
  if (p.dps !== undefined) {
    if (p.pmax) out.push({ name: 'Physical Damage', values: [[`${p.pmin}-${p.pmax}`, 1]], displayMode: 0, type: 9 })
    if (p.ele?.length) out.push({ name: 'Elemental Damage', values: p.ele.map(([a, b, e]) => [`${a}-${b}`, ELE_COLOUR[e]] as [string, number]), displayMode: 0, type: 10 })
    if (p.chaos) out.push({ name: 'Chaos Damage', values: [[`${p.chaos[0]}-${p.chaos[1]}`, 7]], displayMode: 0, type: 11 })
    out.push({ name: 'Critical Strike Chance', values: [[`${p.crit!.toFixed(2)}%`, 0]], displayMode: 0, type: 12 })
    out.push({ name: 'Attacks per Second', values: [[p.aps!.toFixed(2), 0]], displayMode: 0, type: 13 })
    out.push({ name: 'Weapon Range', values: [[(p.range! / 10).toFixed(1) + ' metres', 0]], displayMode: 0, type: 14 })
  }
  // Special listings (specials.ts): the site's own line for what makes this copy different.
  if (it.special) out.push({ name: it.special.label, values: [], displayMode: 0 })
  if (it.foil) out.push({ name: `Foil: ${it.foil}`, values: [], displayMode: 0 })
  return out
}

function requirements(it: Item): Prop[] | undefined {
  const r = it.req
  if (!r) return undefined
  const out: Prop[] = [{ name: 'Level', values: [[String(r.level), 0]], displayMode: 0, type: 62 }]
  if (r.str) out.push({ name: 'Str', values: [[String(r.str), 0]], displayMode: 1, type: 63 })
  if (r.dex) out.push({ name: 'Dex', values: [[String(r.dex), 0]], displayMode: 1, type: 64 })
  if (r.int) out.push({ name: 'Int', values: [[String(r.int), 0]], displayMode: 1, type: 65 })
  return out
}

const ATTR: Record<string, string> = { R: 'S', G: 'D', B: 'I', W: 'G' }
function sockets(it: Item) {
  if (!it.sockets) return undefined
  return it.sockets.flatMap((g, group) => [...g].map(c => ({ group, attr: ATTR[c], sColour: c })))
}

const plain = explicitOf

function extendedMods(mods: ItemMod[]) {
  return mods.map(m => ({
    name: m.name, tier: m.kind === 'implicit' || !m.tier ? '' : `${m.kind === 'prefix' ? 'P' : 'S'}${m.tier}`, level: m.level,
    magnitudes: m.lines.filter(l => l.trade).map(l => ({ hash: l.trade!, min: l.value ?? 0, max: l.value ?? 0 })),
  }))
}
/** One entry per tooltip line, in the line order of explicitMods/craftedMods/… (displayLines): its stat id and the
 *  indexes of the mods behind it in extended.mods. Clients put a line's tier label (P6, S2) by this. */
function hashes(mods: ItemMod[], baseType: string) {
  const out: [string, number[]][] = []
  for (const l of displayLines(mods, baseType)) if (l.trade) out.push([l.trade, l.mods])
  return out
}
/** Enchants and implicits keep their order (no tier labels): one entry per line with a stat id. */
function plainHashes(mods: ItemMod[]) {
  const out: [string, number[]][] = []
  mods.forEach((m, i) => m.lines.forEach(l => { if (l.trade) out.push([l.trade, [i]]) }))
  return out
}

const SUPPORT_TEXT = 'This is a Support Gem. It does not grant a bonus to your character, but to skills in sockets connected to it. Place into an item socket connected to a socket containing the Skill Gem you wish to augment. Right click to remove from a socket.'
const SKILL_TEXT = 'Place into an item socket of the right colour to gain this skill. Right click to remove from a socket.'

/** A skill or support gem as the official API shows it: tags, level, quality, requirements and the gem's description. */
function gemJson(it: Item, league: string) {
  const g = gemByName.get(it.name)
  const level = it.gem?.level ?? 1, q = it.quality ?? 0
  const xpRange = gemXpRange(g, level)
  const props: Prop[] = [{ name: (g?.tags ?? []).join(', '), values: [], displayMode: 0 }]
  props.push({ name: 'Level', values: [[`${level}${g && level >= g.maxLevel ? ' (Max)' : ''}`, 0]], displayMode: 0, type: 5 })
  if (g?.castTime && !g.support) props.push({ name: 'Cast Time', values: [[`${g.castTime.toFixed(2)} sec`, 0]], displayMode: 0 })
  if (q) props.push({ name: 'Quality', values: [[`+${q}%`, 1]], displayMode: 0, type: 6 })
  return {
    verified: true, w: 1, h: 1, icon: it.icon || g?.icon || '', support: !!it.gem?.support, league, id: it.id,
    name: '', typeLine: it.name, baseType: it.name, rarity: 'Gem', frameType: 4, identified: true, ilvl: 0,
    properties: props,
    ...(requirements(it) ? { requirements: requirements(it) } : {}),
    ...(g?.description ? { secDescrText: g.description } : {}),
    descrText: it.gem?.support ? SUPPORT_TEXT : SKILL_TEXT,
    ...(it.corrupted ? { corrupted: true } : {}),
    // Below the maximum level: "Experience: have/next" with its progress bar (official additionalProperties, type 20).
    ...(xpRange && it.gem?.xp != null ? { additionalProperties: [{ name: 'Experience', values: [[`${fmt(it.gem.xp)}/${fmt(xpRange.to)}`, 0]], displayMode: 2,
      progress: Math.min(1, it.gem.xp / xpRange.to), type: 20 }] } : {}),
    extended: {},
  }
}
const fmt = (n: number) => n.toLocaleString('en-US')

/** Official API item JSON (loosely typed: fields differ by item kind). */
export type ApiItem = Record<string, any> & { icon: string }
export function itemJson(it: Item, league: string): ApiItem {
  if (it.rarity === 'gem') return gemJson(it, league)
  // Unidentified: the base only (no name for rares and uniques), implicits and enchants but no explicit mods.
  if (it.identified === false) {
    const full = itemJson({ ...it, identified: undefined }, league)
    const { explicitMods, fracturedMods, craftedMods, veiledMods, mutatedMods, ...rest } = full
    void explicitMods; void fracturedMods; void craftedMods; void veiledMods; void mutatedMods
    const ext = rest.extended as { mods: Record<string, unknown>; hashes: Record<string, unknown> }
    return { ...rest, icon: full.icon, name: '', identified: false, extended: { ...ext, mods: { ...(ext.mods.implicit ? { implicit: ext.mods.implicit } : {}) }, hashes: {
      ...(ext.hashes.enchant ? { enchant: ext.hashes.enchant } : {}), ...(ext.hashes.implicit ? { implicit: ext.hashes.implicit } : {}) } } }
  }
  const unique = it.rarity === 'unique', magic = it.rarity === 'magic', normal = it.rarity === 'normal'
  const p = it.props ?? {}
  const implicit = implicitLines(it)
  return {
    verified: true, w: it.w, h: it.h, icon: it.icon || baseByName.get(it.baseType)?.icon || '', league, id: it.id,
    ...(it.sockets ? { sockets: sockets(it) } : {}),
    name: magic || normal ? '' : it.name, typeLine: magic ? it.name : it.synthesised ? `Synthesised ${it.baseType}` : it.baseType, baseType: it.baseType,
    rarity: unique ? 'Unique' : magic ? 'Magic' : normal ? 'Normal' : 'Rare', frameType: unique ? 3 : magic ? 1 : normal ? 0 : 2,
    identified: true, ilvl: it.ilvl,
    ...(properties(it).length ? { properties: properties(it) } : {}),
    ...(requirements(it) ? { requirements: requirements(it) } : {}),
    ...(enchantLines(it).length ? { enchantMods: enchantLines(it) } : {}),
    ...(implicit.length ? { implicitMods: implicit } : {}),
    explicitMods: explicitLines(it),
    ...(fracturedLines(it).length ? { fracturedMods: fracturedLines(it) } : {}),
    ...(craftedLines(it).length ? { craftedMods: craftedLines(it) } : {}),
    ...(veiledLines(it).length ? { veiledMods: veiledLines(it) } : {}),
    ...(mutatedLines(it).length ? { mutatedMods: mutatedLines(it), mutated: true } : {}),
    ...(it.corrupted ? { corrupted: true } : {}),
    ...(it.mirrored ? { duplicated: true } : {}),
    ...(it.split ? { split: true } : {}),
    // Foil uniques: the official API's foilVariation (index of the finish in generation.json foilKinds, from 1).
    ...(it.foil ? { foilVariation: foilIndex(it.foil) } : {}),
    ...(it.fractured ? { fractured: true } : {}),
    ...(it.synthesised ? { synthesised: true } : {}),
    ...(it.influences ? { influences: it.influences } : {}),
    extended: {
      ...(p.dps !== undefined ? { dps: p.dps, pdps: p.pdps, edps: p.edps, dps_aug: true, pdps_aug: true } : {}),
      ...(p.ar ? { ar: p.ar, ar_aug: true } : {}), ...(p.ev ? { ev: p.ev, ev_aug: true } : {}), ...(p.es ? { es: p.es, es_aug: true } : {}),
      mods: {
        explicit: extendedMods(plain(it)), ...(it.implicits?.length ? { implicit: extendedMods(it.implicits) } : {}),
        ...(it.fractured ? { fractured: extendedMods(fracturedOf(it)) } : {}), ...(craftedOf(it).length ? { crafted: extendedMods(craftedOf(it)) } : {}),
      },
      hashes: {
        ...(it.enchants?.length ? { enchant: plainHashes(it.enchants) } : {}),
        explicit: hashes(plain(it), it.baseType), ...(it.implicits?.length ? { implicit: plainHashes(it.implicits) } : {}),
        ...(it.fractured ? { fractured: hashes(fracturedOf(it), it.baseType) } : {}), ...(craftedOf(it).length ? { crafted: hashes(craftedOf(it), it.baseType) } : {}),
      },
    },
  }
}
