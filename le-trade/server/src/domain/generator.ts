// Generates items for the Market Stock from the 3.29 catalog (ADR 0003), biased by the League Phase.
// Magic and rare affixes roll as in the game (LocalExile ItemRolls, Craft of Exile counts): each affix is drawn by
// spawn weight (x generation weight) from every mod still allowed, prefixes and suffixes competing; mod level <= item
// level, one mod per family. Magic: 1-2 affixes (50/50), at most one of each side. Rare: 4/5/6 affixes (8:3:1), at most
// 3 prefixes / 3 suffixes unless the base's implicit changes that (Composite Ring 6/0, Simplex Amulet 1/2); jewels 3/4
// (13:7), 2/2. Pools, weights and per-base tiers: import:affixes (client.db, checked against Craft of Exile 3.29.3.3). Players list their better items: the League Phase's qualityBias makes
// the market keep the best of 1+bias real rolls instead of bending mod weights. Uniques come from poe.ninja.
import { categoryFactor } from './valuation.ts'
import { randomUUID } from 'node:crypto'
import { affixRules, effectOf, withEffect, ascendancyNotables, baseByName, catalogBases, catalogMods, catalogUniques, computeProps, computeStats, pools, rareWords, renderMod, veiledMods, type AffixRules, type CatalogBase, type CatalogMod, type CatalogUnique } from './catalog.ts'
import { generation, listWeight } from './data.ts'
import { rollCollectorValue } from './reasons.ts'
import { basePriceAt, forbiddenNotables } from './ninja.ts'
import { league } from './league.ts'
import { AliasTable, type Rng } from './rng.ts'
import type { Item, ItemMod, ModLine, Phase, Slot } from './types.ts'

// Rare names: one Words.dat list-1 word and one list-2 word (leading space), drawn by the base's tags as the game does,
// so /item_give can name the item the same (words.json keys).
type Word = (typeof rareWords)[number]
const wordWeight = (w: Word, tags: string[]) => w.spawn?.find(([t]) => tags.includes(t))?.[1] ?? 0
const nameWords = new Map<string, Word[][]>()
function rareName(rng: Rng, base: CatalogBase): string {
  let lists = nameWords.get(base.id)
  if (!lists) {
    lists = [1, 2].map(l => rareWords.filter(w => w.list === l && wordWeight(w, base.tags) > 0))
    nameWords.set(base.id, lists)
  }
  const a = rng.weighted(lists[0], w => wordWeight(w, base.tags)), b = rng.weighted(lists[1], w => wordWeight(w, base.tags))
  return a && b ? a.text + b.text : base.name
}

/** How often each category appears in the market (equipment first). */
const CATEGORY_WEIGHT: Record<string, number> = {
  'armour.chest': 10, 'armour.boots': 10, 'armour.gloves': 10, 'armour.helmet': 10, 'armour.shield': 6, 'armour.quiver': 3,
  'accessory.amulet': 8, 'accessory.ring': 12, 'accessory.belt': 8, 'accessory.trinket': 1, jewel: 8, 'jewel.abyss': 3, 'jewel.cluster': 4, flask: 4,
}
const WEAPON_WEIGHT = 1.5

export function slotOf(category: string): Slot {
  const m: Record<string, Slot> = {
    'armour.boots': 'boots', 'armour.gloves': 'gloves', 'armour.helmet': 'helmet', 'armour.chest': 'body', 'armour.shield': 'shield',
    'armour.quiver': 'quiver', 'accessory.amulet': 'amulet', 'accessory.ring': 'ring', 'accessory.belt': 'belt', 'accessory.trinket': 'trinket', flask: 'flask',
  }
  if (m[category]) return m[category]
  if (category.startsWith('jewel')) return 'jewel'
  return 'weapon'
}

// Unique-only bases (Timeless Jewel, Talismans ...) never roll as Normal/Magic/Rare.
const byCategory = new Map<string, CatalogBase[]>()
for (const b of catalogBases) { if (b.rare === false) continue; if (!byCategory.has(b.category)) byCategory.set(b.category, []); byCategory.get(b.category)!.push(b) }
const categories = [...byCategory.keys()]

/** Supply feedback (ADR 0008 stage 2) as the generator sees it: weights per slot and per affix on a slot. */
export interface GenerationBias { readonly version: number; slotWeight(slot: string): number; affixWeight(slot: string, def: CatalogMod): number }
let bias: GenerationBias | null = null
export function setGenerationBias(b: GenerationBias | null): void { bias = b }
/** Slot of the item being rolled (for affix bias). */
let rollingSlot = ''

/** Category draw as an alias table, cached per phase and feedback version. */
const categoryTables = new WeakMap<Phase, { version: number; table: AliasTable<string> }>()
function categoryTable(phase: Phase): AliasTable<string> {
  const v = bias?.version ?? -1, hit = categoryTables.get(phase)
  if (hit && hit.version === v) return hit.table
  const table = new AliasTable(categories, categories.map(c =>
    (CATEGORY_WEIGHT[c] ?? (c.startsWith('weapon') ? WEAPON_WEIGHT : 0)) * categoryFactor(phase.categorySupply, c) * (bias?.slotWeight(slotOf(c)) ?? 1)))
  categoryTables.set(phase, { version: v, table })
  return table
}

/** Rolls a mod's values. `tier`: its tier on this base (pool entry); `effect`: the base's increased effect of this side's
 *  explicit mods in percent (Geodesic Ring +25% prefixes). `values` stay the raw rolls (what the game stores and
 *  item_give sends); the lines show and search the values with the effect applied, as the game's tooltip does. */
export function rollMod(rng: Rng, def: CatalogMod, kind: ItemMod['kind'], tier?: { tier?: number; tierCount?: number }, effect = 0): ItemMod {
  const values = def.stats.map(s => rng.int(Math.min(s.min, s.max), Math.max(s.min, s.max)))
  const t = tier?.tier ?? def.tier, tc = tier?.tier ? tier.tierCount : def.tierCount
  return { id: def.id, name: def.name, kind, tier: t, ...(tc ? { tierCount: tc } : {}), level: def.level, values, lines: sectionLines(renderMod(def, withEffect(values, effect)), kind) }
}
/** An affix from a pool entry: prefix/suffix by generation, its tier on the base, the base's mod effect for that side. */
const rollAffix = (rng: Rng, e: PoolEntry, rules: AffixRules): ItemMod => {
  const prefix = e.def.generation === 1
  return rollMod(rng, e.def, prefix ? 'prefix' : 'suffix', e, prefix ? rules.prefixEffect : rules.suffixEffect)
}

/** A mod's trade ids follow where it sits on this item: implicit.stat_… or explicit.stat_… (crafted stays crafted). */
export function sectionLines(lines: ModLine[], kind: ItemMod['kind']): ModLine[] {
  return lines.map(l => {
    if (!l.trade) return l
    if (kind === 'implicit' && l.trade.startsWith('explicit.')) return { ...l, trade: 'implicit' + l.trade.slice(8) }
    if (kind !== 'implicit' && l.trade.startsWith('implicit.')) return { ...l, trade: 'explicit' + l.trade.slice(8) }
    return l
  })
}

export type PoolEntry = { def: CatalogMod; weight: number; tier?: number; tierCount?: number }
const poolCache = new Map<string, PoolEntry[]>()
/** Affixes of a mod pool up to an item level (cached: the pools are fixed; callers never change the array). */
export const poolOf = (key: string | undefined, ilvl: number): PoolEntry[] => {
  if (!key) return []
  const k = key + '|' + ilvl
  let p = poolCache.get(k)
  if (!p) {
    p = (pools[key] ?? []).map(e => ({ def: catalogMods.get(e.mod)!, weight: e.weight, tier: e.tier, tierCount: e.tierCount }))
      .filter(e => e.def && e.def.level <= ilvl && (e.def.generation === 1 || e.def.generation === 2))
    poolCache.set(k, p)
  }
  return p
}

/** Prefix/suffix limits of an item: the base's (3/3, Composite Ring 6/0 ...), at most 2/2 on jewels, 1/1 on magic items. */
type Caps = { pre: number; suf: number }
/** One affix drawn by weight from `pool`: open prefix/suffix slot, no mod family the item already has. */
function pickAffix(rng: Rng, pool: PoolEntry[], mods: ItemMod[], families: Set<number>, cap: Caps): PoolEntry | undefined {
  const pre = mods.filter(m => m.kind === 'prefix').length, suf = mods.length - pre
  const open = pool.filter(e => !e.def.families.some(f => families.has(f)) && (e.def.generation === 1 ? pre < cap.pre : suf < cap.suf))
  return bias ? rng.weighted(open, e => e.weight * bias!.affixWeight(rollingSlot, e.def)) : rng.weighted(open, e => e.weight)
}

/** Rare affix count as the game rolls it: 4/5/6 at 8:3:1, jewels 3/4 at 13:7. */
export const rareAffixCount = (rng: Rng, jewel: boolean): number => (jewel ? (rng.next() < 0.65 ? 3 : 4) : rng.weighted([4, 5, 6], n => (n === 4 ? 8 : n === 5 ? 3 : 1))!)

/** How good a roll is to its owner: tier position of each affix (T1 = 1), summed. Only picks which real roll is listed. */
const rollScore = (mods: ItemMod[]) => mods.reduce((s, m) => s + (m.tierCount ? (m.tierCount - m.tier + 1) / m.tierCount : 0.5), 0)

/** Marks a mod's lines as another trade section (fractured.stat_…, crafted.stat_…). */
export const asSection = (m: ItemMod, section: string): ItemMod => ({ ...m, lines: m.lines.map(l => (l.trade ? { ...l, trade: section + l.trade.slice(l.trade.indexOf('.')) } : l)) })

// 3.29 sockets. Count weights by class capacity and their item-level gates: poedb Item_socket. Colours (3.29 "Gem Socket
// Changes"): white by default, each socket non-white at 5% + 0.25%/item level, coloured by attribute requirement + 12
// (LocalExile SocketColours). Links: each adjacent pair 50% (LocalExile's rule; GGG publishes none).
const SOCKET_WEIGHTS = { six: [50, 120, 100, 30, 5, 1], four: [100, 90, 80, 30] }
const SOCKET_ILVL = [1, 1, 2, 25, 35, 50]
export function rollSockets(rng: Rng, base: CatalogBase, ilvl: number): string[] | undefined {
  if (!base.sockets) return undefined
  const max = Math.min(base.sockets, base.w * base.h, 6)
  const table = max === 4 ? SOCKET_WEIGHTS.four : SOCKET_WEIGHTS.six
  const n = rng.weighted([...Array(max).keys()].map(i => i + 1).filter(k => SOCKET_ILVL[k - 1] <= ilvl), k => table[k - 1] ?? 0) ?? 1
  const nonWhite = Math.min(0.6, 0.05 + 0.0025 * Math.min(Math.max(ilvl, 0), 100))
  const r = base.req.str + 12, g = base.req.dex + 12, b = base.req.int + 12
  const colour = () => {
    if (rng.next() >= nonWhite) return 'W'
    const v = rng.next() * (r + g + b)
    return v < r ? 'R' : v < r + g ? 'G' : 'B'
  }
  const groups: string[] = []
  let cur = ''
  for (let i = 0; i < n; i++) {
    cur += colour()
    if (i < n - 1 && rng.next() < 0.5) { groups.push(cur); cur = '' }
  }
  groups.push(cur)
  return groups
}

/** Abyssal sockets the item's own mods give ("Has 2 Abyssal Sockets", Stygian Vise's implicit): added as `A` sockets,
 *  never linked, after the ordinary ones, which make room so the total stays within what the base can hold (a belt or
 *  "cannot have non-Abyssal sockets" keeps none). The game does the same (LocalExile AbyssJewels.EquipmentSockets). */
export function withAbyssSockets(item: Item, base: CatalogBase | undefined): Item {
  let abyss = 0, onlyAbyss = false
  for (const m of [...(item.implicits ?? []), ...(item.mods ?? [])]) {
    const def = catalogMods.get(m.id)
    def?.stats.forEach((st, i) => {
      if (st.id === 'local_has_X_abyss_sockets') abyss += m.values?.[i] ?? st.min ?? 0
      if (st.id === 'local_cannot_have_non_abyssal_sockets') onlyAbyss = true
    })
  }
  abyss = Math.max(0, Math.min(6, abyss))
  if (!abyss) return item
  const room = onlyAbyss ? 0 : Math.max(0, Math.min(6, base?.sockets ?? 0) - abyss)
  const ordinary: string[] = []
  let left = room
  for (const g of (item.sockets ?? []).filter(g => !g.includes('A'))) {
    if (left <= 0) break
    const kept = g.slice(0, left); ordinary.push(kept); left -= kept.length
  }
  item.sockets = [...ordinary, ...Array(abyss).fill('A')]
  return item
}

const G = generation
type Forced = { category: string; ilvl: number; normal: boolean; magic: boolean; base?: string }
/** `forced`: a crafting base (Normal/Magic) re-rolled at high item level on the top bases of its category. */
export function generateItem(rng: Rng, phase: Phase, forced?: Forced): Item {
  const category = forced?.category ?? categoryTable(phase).sample(rng)!
  rollingSlot = slotOf(category)
  const ilvl = forced?.ilvl ?? rng.int(phase.minIlvl, phase.maxIlvl)
  const candidates = byCategory.get(category)!.filter(b => b.dropLevel <= ilvl)
  // Late bases are what players keep; early ones are vendor fodder. Crafting bases are the top bases.
  // Crafting bases: the more poe.ninja pays for a base, the fewer are listed (a 50k chaos Focused Amulet is rare).
  const scarcity = (b: CatalogBase) => { const p = basePriceAt(b.name, [], 84, phase.leagueDay); return (p && p > 20 ? Math.sqrt(20 / p) : 1) * listWeight(b.name) }
  const base = (forced?.base ? baseByName.get(forced.base) : undefined) ?? rng.weighted(candidates.length ? candidates : byCategory.get(category)!, b => (forced ? (b.dropLevel >= 60 ? b.dropLevel ** 2 : 1) * scarcity(b) : (1 + b.dropLevel / 10) * listWeight(b.name)))!

  const craft = phase.craftScale ?? 1
  // Flasks are at most Magic. Other equipment (not jewels) is sometimes listed as a crafting base: Normal (no mods)
  // or Magic (one prefix and/or one suffix), mostly at item level 82-86. Neither gets influence/fracture/craft/corruption/eldritch.
  const flask = category === 'flask'
  const plain = forced ? undefined : flask || category.startsWith('jewel') ? 'rare'
    : rng.weighted(['rare', 'magic', 'normal'], r => (r === 'magic' ? G.magicChance : r === 'normal' ? G.normalChance : 1 - G.magicChance - G.normalChance))!
  if (plain && plain !== 'rare' && rng.next() < 0.7) return generateItem(rng, phase, { category, ilvl: rng.int(Math.max(ilvl, 82), 86), normal: plain === 'normal', magic: plain === 'magic' })
  const normal = forced ? forced.normal : plain === 'normal', magic = forced ? forced.magic : flask || plain === 'magic'
  let implicits = base.implicits.map(id => catalogMods.get(id)).filter((d): d is CatalogMod => !!d).map(d => rollMod(rng, d, 'implicit'))
  const mods: ItemMod[] = []
  const families = new Set<number>()
  const rules = affixRules(base.implicits)
  const add = (e: PoolEntry | undefined) => {
    if (!e) return false
    e.def.families.forEach(f => families.add(f))
    mods.push(rollAffix(rng, e, rules))
    return true
  }

  // Jewels and Heist trinkets hold at most 2 prefixes / 2 suffixes; other bases 3/3 unless their implicit says otherwise.
  // Cluster jewels: passive count, jewel sockets and a theme as enchants; the theme's tag opens its notables in the
  // explicit pool.
  const jewel = category.startsWith('jewel')
  const side = jewel || category === 'accessory.trinket' ? 2 : Infinity
  const cap: Caps = { pre: Math.min(side, rules.prefixes), suf: Math.min(side, rules.suffixes) }
  const magicCap: Caps = { pre: Math.min(1, cap.pre), suf: Math.min(1, cap.suf) }
  const enchants: ItemMod[] = []
  let theme: NonNullable<CatalogBase['cluster']>['themes'][number] | undefined
  /** Notables a cluster jewel can hold: Small 1, Medium 2, Large 3 (the rest of its affixes are ordinary jewel mods). */
  let notableCap = Infinity
  if (base.cluster) {
    const c = base.cluster
    theme = rng.weighted(c.themes, t => G.clusterThemes?.[t.tag] ?? 1)!
    notableCap = c.size === 'Small' ? 1 : c.size === 'Medium' ? 2 : 3
    const n = rng.weighted([...Array(c.max - c.min + 1).keys()].map(i => c.min + i), k => (k === c.min ? 3 : k === c.max ? 2 : 1))!
    // JewelExpansionPassiveNodes: stat 1 = PassiveTreeExpansionSkills row (the theme), stat 2 = passive count.
    enchants.push({ id: 'JewelExpansionPassiveNodes', name: '', kind: 'implicit', tier: 0, level: 1, values: [theme.row, n], lines: [
      { text: `Adds ${n} Passive Skills`, ...(c.passivesTrade ? { trade: c.passivesTrade, value: n } : {}) },
      ...theme.lines.map((l, i) => ({ text: l, ...(i === 0 && theme!.trade ? { trade: theme!.trade, value: 1 } : {}) })),
    ] })
    // JewelExpansionJewelNodesLarge2 / Medium: the jewel sockets (Small clusters have none).
    const sockets = c.size === 'Large' ? 2 : c.size === 'Medium' ? 1 : 0
    if (sockets && c.socketMod) enchants.push({ id: c.socketMod, name: '', kind: 'implicit', tier: 0, level: 1, values: [sockets], lines: [
      { text: sockets === 1 ? '1 Added Passive Skill is a Jewel Socket' : `${sockets} Added Passive Skills are Jewel Sockets`, ...(c.socketsTrade ? { trade: c.socketsTrade, value: sockets } : {}) },
    ] })
  }

  // Influence: its tag opens the influence's mods in the same pool (InfluenceTags); a single influence guarantees none
  // of them. Double influence comes from an Awakener's Orb, which keeps one influenced mod of each.
  let pool = poolOf(theme?.pool ?? base.pool, ilvl)
  let influences: Item['influences']
  const infNames = Object.keys(base.influence ?? {})
  if (!magic && !normal && infNames.length && rng.next() < G.influenceChance * craft) {
    const inf = rng.weighted(infNames, n => G.influences[n] ?? 1)!
    const extra = poolOf(base.influence![inf], ilvl)
    influences = { [inf]: true }
    pool = pool.concat(extra)
    const others = infNames.filter(n => n !== inf)
    if (others.length && rng.next() < G.doubleInfluenceChance) {
      const inf2 = rng.weighted(others, n => G.influences[n] ?? 1)!
      const extra2 = poolOf(base.influence![inf2], ilvl)
      if (add(pickAffix(rng, extra, mods, families, cap)) && add(pickAffix(rng, extra2, mods, families, cap))) { influences[inf2] = true; pool = pool.concat(extra2) }
      else { mods.length = 0; families.clear() }
    }
  }

  // The affixes: the best (rollScore) of 1 + qualityBias real rolls, the fractional part as a chance of one more.
  if (!normal) {
    const bias = Math.max(0, phase.qualityBias ?? 0)
    const tries = 1 + Math.floor(bias) + (rng.next() < bias % 1 ? 1 : 0)
    let best: { mods: ItemMod[]; families: Set<number>; score: number } | undefined
    for (let t = 0; t < tries; t++) {
      const ms = mods.slice(), fams = new Set(families)
      const push = (e: PoolEntry | undefined) => {
        if (!e) return false
        e.def.families.forEach(f => fams.add(f))
        ms.push(rollAffix(rng, e, rules))
        return true
      }
      if (magic) {
        const count = rng.int(1, 2)
        while (ms.length < count && push(pickAffix(rng, pool, ms, fams, magicCap))) { /* roll until full */ }
      } else {
        const count = Math.min(rareAffixCount(rng, jewel), cap.pre + cap.suf)
        const open = () => (ms.filter(m => m.id.startsWith('AfflictionNotable')).length >= notableCap ? pool.filter(e => !e.def.id.startsWith('AfflictionNotable')) : pool)
        while (ms.length < count && push(pickAffix(rng, open(), ms, fams, cap))) { /* roll until full */ }
      }
      const score = rollScore(ms)
      if (!best || score > best.score) best = { mods: ms, families: fams, score }
    }
    mods.splice(0, mods.length, ...best!.mods)
    families.clear()
    best!.families.forEach(f => families.add(f))
  }

  // Veiled (Betrayal): one affix is an unrevealed Veiled prefix/suffix (searched as veiled.mod_…).
  let veiled = false
  if (!magic && !normal && !jewel && mods.length && rng.next() < G.veiledChance * craft) {
    const i = rng.int(0, mods.length - 1), gen = mods[i].kind === 'prefix' ? 1 : 2
    // Generic "Veiled"/"of the Veil" or a Syndicate member's (Haku's Veiled, of Aisling's Veil …).
    const v = rng.weighted(veiledMods.filter(x => x.generation === gen), x => (/^Veiled(Prefix|Suffix)$/.test(x.id) ? G.veiledGenericWeight ?? 10 : 1))!
    mods[i] = { id: v.id, name: v.name, kind: mods[i].kind, tier: 0, level: 60, values: [1], veiled: true,
      lines: [{ text: gen === 1 ? 'Veiled Prefix' : 'Veiled Suffix', ...(v.trade ? { trade: v.trade, value: 1 } : {}) }] }
    veiled = true
  }

  // Fractured (Fracturing Orb): one random affix of a rare with at least 4 is locked (searched as fractured.stat_…);
  // influenced items cannot be fractured.
  let fractured = false
  if (!magic && !normal && !influences && mods.length >= 4 && mods.some(m => !m.veiled) && rng.next() < G.fracturedChance * craft) {
    const i = rng.pick(mods.map((m, k) => (m.veiled ? -1 : k)).filter(k => k >= 0))
    mods[i] = { ...asSection(mods[i], 'fractured'), fractured: true }
    fractured = true
  }
  // Bench craft in an open slot.
  if (!magic && !normal && mods.length < cap.pre + cap.suf && rng.next() < G.craftedChance * craft) {
    // Unveiled (Syndicate) crafts are a share of bench crafts, not most of the bench pool.
    const all = poolOf(base.crafted, ilvl), unveiled = rng.next() < (G.unveiledShare ?? 0.2)
    const crafted = all.filter(e => e.def.tags.includes('unveiled_mod') === unveiled)
    const e = pickAffix(rng, crafted.length ? crafted : all, mods, families, cap)
    // The base's mod effect applies to bench crafts too.
    if (e) { e.def.families.forEach(f => families.add(f)); mods.push({ ...asSection(rollAffix(rng, { def: e.def, weight: e.weight }, rules), 'crafted'), crafted: true }) }
  }
  mods.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'prefix' ? -1 : 1))

  // Corrupted: half of them got a corruption implicit (Vaal Orb) in place of the base's.
  let corrupted = false, doubleCorrupted = false
  // Eldritch implicits (Searing Exarch = generation 28, Eater of Worlds = 29) replace the base's; never on influenced items.
  let eldritch = false
  if (!magic && !normal && !influences && !rules.locked && base.eldritch && rng.next() < G.eldritchChance * craft) {
    const of = (gen: number) => rng.weighted((pools[base.eldritch!] ?? []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight }))
      .filter(x => x.def && x.def.generation === gen && x.def.level <= ilvl),
      x => x.weight * (x.def.tier === 1 ? 1 + phase.qualityBias : 1))
    const picks = [of(28), of(29)].filter((x): x is PoolEntry => !!x)
    if (picks.length) { implicits = picks.map(x => rollMod(rng, x.def, 'implicit')); eldritch = true }
  }

  // Synthesised: 1-3 synthesis implicits in place of the base's; not with influence or eldritch implicits.
  let synthesised = false
  if (!magic && !normal && !influences && !eldritch && !fractured && !rules.locked && base.synth && rng.next() < G.synthesisedChance * craft) {
    const left = (pools[base.synth] ?? []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight })).filter(x => x.def)
    const picked: ItemMod[] = [], fams = new Set<number>()
    for (let n = rng.weighted([1, 2, 3], k => 4 - k)!; n > 0; n--) {
      const e = rng.weighted(left.filter(x => !x.def.families.some(f => fams.has(f)) && !picked.some(p => p.id === x.def.id)), x => x.weight)
      if (!e) break
      e.def.families.forEach(f => fams.add(f)); picked.push(rollMod(rng, e.def, 'implicit'))
    }
    if (picked.length) { implicits = picked; synthesised = true }
  }

  // Labyrinth enchant on helmets/boots/gloves (only enchants the trade site still knows).
  if (!magic && !normal && base.enchant && rng.next() < G.enchantChance * craft) {
    const e = rng.weighted((pools[base.enchant] ?? []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight }))
      .filter(x => x.def && x.def.lines.length && x.def.lines.every(l => l.trade.every(Boolean))), x => x.weight)
    if (e) enchants.push(rollMod(rng, e.def, 'implicit'))
  }

  // Kingsmarch rune enchant on weapons (only those the trade site knows).
  if (!magic && !normal && base.rune && rng.next() < (G.runeEnchantChance ?? 0) * craft) {
    const e = rng.weighted((pools[base.rune] ?? []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight }))
      .filter(x => x.def && x.def.lines.length && x.def.lines.every(l => l.trade.every(Boolean))), x => x.weight)
    if (e) enchants.push(rollMod(rng, e.def, 'implicit'))
  }

  if (base.alwaysCorrupted) corrupted = true
  else if (!magic && !normal && rng.next() < G.corruptedChance * craft) {
    corrupted = true
    // "Implicit Modifiers Cannot Be Changed" (experimental bases): a Vaal Orb leaves the implicit.
    if (!rules.locked && rng.next() < G.corruptImplicitChance) {
      const e = rng.weighted((base.corrupted ? pools[base.corrupted] ?? [] : []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight })).filter(x => x.def), x => x.weight)
      if (e) implicits = [rollMod(rng, e.def, 'implicit')]
      // Double corrupted (two corruption implicits): generation.json rareDoubleCorruptChance of those.
      if (e && rng.next() < (G.rareDoubleCorruptChance ?? 0)) {
        const pool = (base.corrupted ? pools[base.corrupted] ?? [] : []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight })).filter(x => x.def && x.def.id !== e.def.id && !x.def.families.some(f => e.def.families.includes(f)))
        const e2 = rng.weighted(pool, x => x.weight)
        if (e2) { implicits = [...implicits, rollMod(rng, e2.def, 'implicit')]; doubleCorrupted = true }
      }
    }
  }

  const reqLevel = Math.max(base.dropLevel, ...mods.map(m => Math.floor(m.level * 0.8)))
  const scale = base.dropLevel ? reqLevel / base.dropLevel : 1
  const item: Item = {
    id: randomUUID(),
    name: normal ? base.name : magic ? [mods.find(m => m.kind === 'prefix')?.name, base.name, mods.find(m => m.kind === 'suffix')?.name].filter(Boolean).join(' ') : rareName(rng, base),
    baseType: base.name, class: base.class, category, slot: slotOf(category), rarity: normal ? 'normal' : magic ? 'magic' : 'rare',
    ilvl, w: base.w, h: base.h, meta: false, icon: base.icon,
    implicits, mods,
    ...(influences ? { influences } : {}), ...(fractured ? { fractured } : {}), ...(corrupted ? { corrupted } : {}), ...(doubleCorrupted ? { doubleCorrupted } : {}), ...(eldritch ? { eldritch } : {}),
    ...(synthesised ? { synthesised } : {}), ...(veiled ? { veiled } : {}), ...(enchants.length ? { enchants } : {}),
    quality: base.quality ? rng.weighted([0, 5, 10, 15, 20], q => (q === 0 ? 4 : q === 20 ? 2 : 1))! : undefined,
    sockets: rollSockets(rng, base, ilvl),
    ...(base.armour ? { basePercentile: rng.int(0, 100) } : {}),
    req: { level: reqLevel, str: Math.round(base.req.str * scale), dex: Math.round(base.req.dex * scale), int: Math.round(base.req.int * scale) },
  }
  // Unidentified (crafting gambles): high item level rares, mostly on influenced or top bases.
  // Recombined (generation.json recombinedChance): a Recombinator-only mod for the item's class.
  if (!magic && !normal && !jewel && !corrupted && ilvl >= 68 && rng.next() < (G.recombinedChance ?? 0) * craft) recombine(rng, item)
  if (!magic && !normal && !fractured && !synthesised && !veiled && !corrupted && !jewel && ilvl >= 82 && rng.next() < (G.unidRareChance ?? 0)) item.identified = false
  // Mirror service copies and Beastcrafting splits (generation.json mirroredRareChance / splitRareChance). A split item
  // cannot be split again, a mirrored one cannot be modified (so neither can be split after mirroring, nor the reverse).
  if (!magic && !normal && !corrupted && item.identified !== false) {
    if (rng.next() < (G.mirroredRareChance ?? 0)) item.mirrored = true
    else if (rng.next() < (G.splitRareChance ?? 0) * craft) item.split = true
  }
  withAbyssSockets(item, base)
  rollCollectorValue(rng, item)
  item.props = computeProps(item, base)
  item.stats = computeStats(item)
  return item
}

/** The Recombinator-only mods (items/extra-mods.json `recombinator`) a base can carry. */
export function recombinatorMods(base: CatalogBase | undefined, category: string | undefined): CatalogMod[] {
  if (!base || !category) return []
  const r = base.req, attr = r.str >= r.dex && r.str >= r.int ? 'str' : r.dex >= r.int ? 'dex' : 'int'
  const two = /two|2h|bow|staff|warstaff/i.test(category) || (base.w ?? 1) * (base.h ?? 1) >= 8 && category.startsWith('weapon')
  return [...catalogMods.values()].filter(m => {
    const c = (m as CatalogMod & { recombinator?: string }).recombinator
    if (!c) return false
    const [cat, need] = c.split(':')
    if (cat === 'weapon.one') return category.startsWith('weapon') && !two
    if (cat === 'weapon.two') return category.startsWith('weapon') && two
    return cat === category && (!need || need === attr)
  })
}

/** Puts a Recombinator-only mod on a rare (in place of a same-side one when full). Null when its class has none. */
export function recombine(rng: Rng, item: Item): Item | null {
  const opts = recombinatorMods(baseByName.get(item.baseType), item.category)
  const def = opts.length ? rng.pick(opts) : undefined
  return def ? withMod(rng, item, def.id) : null
}

const INFLUENCE_WORDS: [string, RegExp][] = [['shaper', /shap/i], ['elder', /elder/i], ['crusader', /crusader|conquest/i],
  ['redeemer', /redeemer|eyrie/i], ['hunter', /hunter|basilisk/i], ['warlord', /warlord/i]]
const influenceOf = (name: string) => INFLUENCE_WORDS.find(([, re]) => re.test(name))?.[0]
let elevatedBy: Map<string, CatalogMod[]> | undefined
/** Elevated influence mods (Maven's Orb) by the influence mod they replace (items/extra-mods.json `elevates`). */
function elevatedFor(modId: string): CatalogMod[] {
  if (!elevatedBy) {
    elevatedBy = new Map()
    for (const m of catalogMods.values()) for (const id of (m as CatalogMod & { elevates?: string[] }).elevates ?? []) {
      const l = elevatedBy.get(id) ?? []; l.push(m); elevatedBy.set(id, l)
    }
  }
  return elevatedBy.get(modId) ?? []
}
/** Elevates up to `n` of an influenced rare's influence mods (Maven's Orb): each becomes its Elevated version, of the
 *  same influence. Returns how many were elevated. */
export function elevate(rng: Rng, item: Item, n: number): number {
  const rules = rulesOf(item)
  let done = 0
  const open = () => (item.mods ?? []).filter(m => !m.fractured && !m.crafted && !catalogMods.get(m.id)?.tags.includes('elevated')
    && elevatedFor(m.id).some(e => influenceOf(e.name) === influenceOf(m.name)))
  for (let c = open(); done < n && c.length; c = open()) {
    const m = rng.pick(c)
    const e = rng.pick(elevatedFor(m.id).filter(x => influenceOf(x.name) === influenceOf(m.name)))
    item.mods![item.mods!.indexOf(m)] = rollMod(rng, e, m.kind, { tier: 1, tierCount: 1 }, effectOf(rules, m.kind))
    done++
  }
  if (done) refresh(item)
  return done
}

/** Movement speed for boots a seller would not list without it: a natural movement speed affix by item level (it takes
 *  a prefix; a full side loses one). Null when the base has none. */
export function addMovementSpeed(rng: Rng, item: Item): Item | null {
  const base = baseByName.get(item.baseType)
  const e = rng.weighted(poolOf(base?.pool, item.ilvl).filter(x => x.def.id.startsWith('MovementVelocity')), x => x.weight)
  return e ? withMod(rng, item, e.def.id) : null
}

/** The base's affix rules (affixRules) for an item. */
export const rulesOf = (item: Item) => affixRules(baseByName.get(item.baseType)?.implicits ?? [])

/** A mod rendered again from its raw values, with the base's mod effect as rollMod shows it (keeps a fractured. /
 *  crafted. trade section). */
export function rerender(m: ItemMod, values: number[], rules?: AffixRules): ModLine[] | null {
  const def = catalogMods.get(m.id)
  if (!def) return null
  const shown = rules && m.kind !== 'implicit' ? withEffect(values, effectOf(rules, m.kind)) : values
  const sec = m.lines.find(l => l.trade)?.trade?.split('.')[0]
  const lines = sectionLines(renderMod(def, shown), m.kind)
  return sec && sec !== 'explicit' && sec !== 'implicit' ? lines.map(l => (l.trade ? { ...l, trade: sec + l.trade.slice(l.trade.indexOf('.')) } : l)) : lines
}

// ---- uniques (Item Catalog, LocalExile world.db) ----
/** Rolls a unique: its fixed mods (with the unique's own ranges), random roll groups and a variant. */
export function rollUnique(rng: Rng, u: CatalogUnique, phase: Phase, foulborn = false): Item {
  const ranged = (r: { mod: string; ranges?: Record<string, [number, number]> }, kind: ItemMod['kind']) => {
    const def = catalogMods.get(r.mod)
    if (!def) return null
    if (!r.ranges) return rollMod(rng, def, kind)
    const values = def.stats.map((s, i) => { const x = r.ranges![i] ?? [s.min, s.max]; return rng.int(Math.min(x[0], x[1]), Math.max(x[0], x[1])) })
    return { id: def.id, name: def.name, kind, tier: 0, level: def.level, values, lines: sectionLines(renderMod(def, values), kind) } as ItemMod
  }
  const implicits = u.implicits.map(r => ranged(r, 'implicit')).filter((m): m is ItemMod => !!m)
  const mods = u.mods.map(r => ranged(r, 'prefix')).filter((m): m is ItemMod => !!m)
  for (const g of u.groups ?? []) {
    const left = g.options.slice()
    for (let i = 0; i < g.count && left.length; i++) {
      const o = rng.weighted(left, x => x.weight) ?? rng.pick(left) // weight 0 everywhere: equal chance
      left.splice(left.indexOf(o), 1)
      const m = ranged({ mod: o.mod }, 'prefix')
      if (m) mods.push(m)
    }
  }
  let variant = ''
  if (u.variants?.length) {
    const v = rng.weighted(u.variants, x => x.weight) ?? rng.pick(u.variants)
    variant = v.name
    for (const id of v.mods) { const m = ranged({ mod: id }, 'prefix'); if (m) mods.push(m) }
  }
  // Forbidden Flame / Flesh: the mod's value is the allocated ascendancy notable's passive hash (one poe.ninja prices).
  if (u.name === 'Forbidden Flame' || u.name === 'Forbidden Flesh') {
    const priced = new Set(forbiddenNotables(u.name))
    const options = ascendancyNotables.filter(p => priced.has(p.name))
    const n = options.length ? rng.pick(options) : null
    const i = mods.findIndex(m => catalogMods.get(m.id)?.stats.some(st => st.id === 'unique_jewel_grants_notable_hash_part_1'))
    if (n && i >= 0) {
      const def = catalogMods.get(mods[i].id)!
      mods[i] = { ...mods[i], values: [n.hash], lines: sectionLines(renderMod(def, [n.hash]), 'prefix') }
      variant = n.name
    }
  }
  // Foulborn: one of its explicit mods is replaced by a mutated one.
  const mutated = foulborn && u.foulborn?.length ? ranged({ mod: rng.pick(u.foulborn) }, 'prefix') : null
  if (mutated) {
    const target = u.foulbornReplaces?.[mutated.id]
    const known = target ? mods.findIndex(m => m.id === target) : -1
    const at = known >= 0 ? known : mods.length ? rng.int(0, mods.length - 1) : 0
    mods.splice(at, mods.length ? 1 : 0, { ...mutated, mutated: true })
  }
  // Unique mods are neither prefix nor suffix; 'prefix' only marks them explicit.
  const base = baseByName.get(u.base)
  const ilvl = Math.max(u.level, rng.int(phase.minIlvl, phase.maxIlvl))
  const item: Item = {
    id: randomUUID(), name: mutated ? `Foulborn ${u.name}` : u.name, baseType: u.base, class: base?.class, slot: 'unique', rarity: 'unique', category: u.category,
    variant, ilvl, w: u.w, h: u.h, meta: false, icon: u.icon, implicits, mods,
    ...(base?.armour ? { basePercentile: rng.int(0, 100) } : {}),
    quality: base?.quality ? rng.weighted([0, 10, 20], q => (q === 20 ? 2 : 1))! : undefined,
    sockets: base && !mods.some(m => catalogMods.get(m.id)?.stats.some(st => st.id === 'local_has_no_sockets')) ? rollSockets(rng, base, ilvl) : undefined,
    req: base ? { level: Math.max(base.dropLevel, ...mods.map(m => Math.floor(m.level * 0.8))), ...base.req } : undefined,
    ...(u.corrupted ? { corrupted: true } : {}), ...(mutated ? { foulborn: true } : {}),
  }
  // Corrupted by a player (generation.json uniqueCorruptedChance): a corruption implicit in place of the base's, nothing,
  // or new sockets and links; a few were corrupted twice (two corruption implicits).
  if (!u.corrupted && !mutated && base && rng.next() < (G.uniqueCorruptedChance ?? 0) * (phase.craftScale ?? 1)) {
    item.corrupted = true
    const outcomes = G.uniqueCorruptOutcomes ?? { implicit: 0.45, nothing: 0.35, sockets: 0.2 }
    const outcome = rng.weighted(Object.keys(outcomes) as (keyof typeof outcomes)[], k => outcomes[k]) ?? 'nothing'
    const corruption = () => {
      const e = rng.weighted((base.corrupted ? pools[base.corrupted] ?? [] : []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight })).filter(x => x.def), x => x.weight)
      return e ? rollMod(rng, e.def, 'implicit') : null
    }
    if (rng.next() < (G.doubleCorruptChance ?? 0)) {
      const a = corruption(), b = corruption()
      const two = [a, b].filter((m): m is ItemMod => !!m && !!m.lines.length)
      if (two.length === 2 && two[0].id !== two[1].id) { item.implicits = two; item.doubleCorrupted = true }
    } else if (outcome === 'implicit') {
      const m = corruption()
      if (m) item.implicits = [m]
    } else if (outcome === 'sockets' && item.sockets) item.sockets = rollSockets(rng, base, ilvl)
  }
  // Foil (Relic Vault) copies and influenced uniques (generation.json foilChance, influencedUniqueChance).
  if (rng.next() < (G.foilChance ?? 0) && G.foilKinds) item.foil = rng.weighted(Object.keys(G.foilKinds), k => G.foilKinds![k])
  if (!mutated && rng.next() < (G.influencedUniqueChance ?? 0)) item.influences = { [rng.weighted(Object.keys(G.influences), k => G.influences[k])!]: true }
  rollCollectorValue(rng, item)
  // Unidentified: only the base shows (players sell drops without identifying them); not Foulborn or corrupted ones.
  if (!mutated && !u.corrupted && !item.corrupted && !item.foil && rng.next() < (G.unidUniqueChance ?? 0)) item.identified = false
  withAbyssSockets(item, base)
  if (base) item.props = computeProps(item, base)
  item.stats = computeStats(item)
  return item
}

/** A random unique for the Market Stock: common drops far more often than rare ones. */
const uniqueWeights = new Map<string, Map<CatalogUnique, number>>()
export function generateUnique(rng: Rng, phase: Phase): Item | null {
  // Only uniques that have turned up by this league day (league.ts), in proportion to how likely that is.
  const L = league(), key = `${L.seed}|${phase.leagueDay}`
  let weights = uniqueWeights.get(key)
  if (!weights) {
    weights = new Map(catalogUniques.map(x => [x, Math.sqrt(x.weight ?? 0.01) * L.supplyFactor(x.name) * L.uniqueAvailability(x.name, x.weight, phase.leagueDay)]))
    if (uniqueWeights.size >= 4) uniqueWeights.clear() // the League Clock: only the last few days
    uniqueWeights.set(key, weights)
  }
  const u = rng.weighted(catalogUniques, x => weights!.get(x)!)
  return u ? rollUnique(rng, u, phase, !!u.foulborn?.length && rng.next() < G.foulbornChance) : null
}

// ---- farmers (farmers.ts): items made to order ----
export type { Forced }

/** A rare (or normal / magic) of a given category or base, as generateItem makes it. */
export function generateForced(rng: Rng, phase: Phase, forced: Forced): Item { return generateItem(rng, phase, forced) }

export function refresh(item: Item): Item {
  const base = baseByName.get(item.baseType)
  if (base) item.props = computeProps(item, base)
  item.stats = computeStats(item)
  return item
}

/** Puts a mod on an item (an essence, a fossil, a targeted craft): it takes the place of a mod of the same family, or of a
 *  random affix of its kind when that side is full. An influence mod brings its influence. */
export function withMod(rng: Rng, item: Item, modId: string): Item | null {
  const def = catalogMods.get(modId)
  if (!def || !item.mods) return null
  const kind = def.generation === 1 ? 'prefix' : 'suffix'
  const mods = item.mods.filter(m => !(catalogMods.get(m.id)?.families.some(f => def.families.includes(f))))
  const rules = rulesOf(item)
  const cap = Math.min(item.slot === 'jewel' ? 2 : Infinity, kind === 'prefix' ? rules.prefixes : rules.suffixes)
  const same = mods.filter(m => m.kind === kind && !m.fractured)
  if (same.length >= cap && same.length) mods.splice(mods.indexOf(rng.pick(same)), 1)
  mods.push(rollMod(rng, def, kind, undefined, effectOf(rules, kind)))
  if (def.tags.includes('influence_mod')) {
    const base = baseByName.get(item.baseType)
    const inf = Object.entries(base?.influence ?? {}).find(([, pool]) => (pools[pool] ?? []).some(x => x.mod === modId))?.[0]
    if (inf) item.influences = { ...(item.influences ?? {}), [inf]: true }
  }
  item.mods = mods
  return refresh(item)
}

/** Replaces an item's implicits with `n` synthesis implicits (a mirror-tier crafter's base); influences go (an item is
 *  one or the other). Null when the base cannot be synthesised. */
export function synthesise(rng: Rng, item: Item, n: number, keepInfluence = false): Item | null {
  const base = baseByName.get(item.baseType)
  if (!base?.synth || (!keepInfluence && affixRules(base.implicits).locked)) return null
  const left = (pools[base.synth] ?? []).map(x => ({ def: catalogMods.get(x.mod)!, weight: x.weight })).filter(x => x.def)
  const picked: ItemMod[] = [], fams = new Set<number>()
  for (; n > 0; n--) {
    const e = rng.weighted(left.filter(x => !x.def.families.some(f => fams.has(f)) && !picked.some(p => p.id === x.def.id)), x => x.weight)
    if (!e) break
    e.def.families.forEach(f => fams.add(f)); picked.push(rollMod(rng, e.def, 'implicit'))
  }
  if (!picked.length) return null
  item.implicits = picked; item.synthesised = true
  if (!keepInfluence) delete item.influences
  delete item.eldritch
  item.name = item.name.replace(/^Synthesised /, '')
  return refresh(item)
}

/** One more influence (an Awakener's Orb / a Conqueror's exalt): one of its mods takes a slot. Null when none is left. */
export function addInfluence(rng: Rng, item: Item): Item | null {
  const base = baseByName.get(item.baseType)
  const names = Object.keys(base?.influence ?? {}).filter(n => !item.influences?.[n])
  const inf = names.length ? rng.weighted(names, n => G.influences[n] ?? 1) : undefined
  if (!base || !inf) return null
  const fams = new Set((item.mods ?? []).flatMap(m => catalogMods.get(m.id)?.families ?? []))
  const e = rng.weighted(poolOf(base.influence![inf], item.ilvl).filter(x => !x.def.families.some(f => fams.has(f))), x => x.weight)
  if (!e || !withMod(rng, item, e.def.id)) return null
  item.influences = { ...(item.influences ?? {}), [inf]: true }
  delete item.synthesised; delete item.fractured
  return item
}

/** Every mod at the top of its range (a crafter who divined and re-rolled until perfect). */
export function perfectRolls(item: Item): Item {
  for (const m of item.mods ?? []) {
    const def = catalogMods.get(m.id)
    if (!def || m.mutated) continue
    m.values = def.stats.map(s => Math.max(s.min, s.max))
    m.lines = rerender(m, m.values, rulesOf(item)) ?? m.lines
  }
  return refresh(item)
}
