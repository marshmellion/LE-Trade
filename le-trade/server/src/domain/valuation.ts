// Fair Value of an item in chaos at a League Phase.
// Rares: Valuation Matrix (ADR 0001). Uniques: real poe.ninja price at the phase's league day.
import { valuation as V } from './data.ts'
import { basePriceAt, clusterBasePriceAt, findUnique, forbiddenPriceAt, ninja, seriesAt, smoothedAt, uniquePriceAt } from './ninja.ts'
import { gemPriceAt } from './gems.ts'
import { league } from './league.ts'
import { baseByName, catalogBases, catalogMods, catalogUniques, searchStats, uniqueByName } from './catalog.ts'
import type { Grade, Item, Phase, Slot } from './types.ts'
import { buildTable, buildValueChaos } from './builds.ts'
import { curation, valueWithReasons } from './reasons.ts'

const hashOf = (id: string) => id.slice(id.indexOf('.') + 1)
/** Grades by stat hash per slot: gradeTexts resolved through the official stat list, then explicit grades. */
const gradeByHash = new Map<string, Map<string, Grade>>()
const byText = new Map<string, string[]>()
for (const g of searchStats) if (g.id === 'explicit') for (const e of g.entries) { if (!byText.has(e.text)) byText.set(e.text, []); byText.get(e.text)!.push(hashOf(e.id)) }
const X = V as any
/** Synergies (ADR 0001): each required part is a stat text (all its hashes, local or global) or a trade id. */
const synergies = (V.synergies as any[]).map(s => ({
  ...s, parts: ((s.requireTexts ?? s.require) as string[]).map(t => new Set(byText.get(t) ?? [hashOf(t)])),
}))
{
  for (const [slot, gs] of Object.entries((V as any).gradeTexts ?? {}) as [string, Record<string, string[]>][]) {
    const m = new Map<string, Grade>()
    for (const grade of ['C', 'A'] as Grade[]) for (const t of gs[grade] ?? []) for (const h of byText.get(t) ?? []) m.set(h, grade)
    gradeByHash.set(slot, m)
  }
  for (const [slot, g] of Object.entries(V.grades)) for (const [id, grade] of Object.entries(g)) {
    if (!gradeByHash.has(slot)) gradeByHash.set(slot, new Map())
    gradeByHash.get(slot)!.set(hashOf(id), grade)
  }
}

export function gradeOf(item: Item, statId: string): Grade {
  if (item.slot === 'unique') return 'B'
  return gradeByHash.get(item.slot)?.get(hashOf(statId)) ?? 'B'
}

/** Phase-dependent value of `table` for a category: the longest matching prefix, else 1. */
export function categoryFactor(table: Record<string, number> | undefined, category: string | undefined): number {
  if (!table || !category) return 1
  let best = '', v = 1
  for (const [k, x] of Object.entries(table)) if ((category === k || category.startsWith(k + '.')) && k.length > best.length) { best = k; v = x }
  return v
}

export function fairValueChaos(item: Item, phase: Phase): number {
  // Gems: poe.ninja price of their variant (level / quality / corrupted) at the league day.
  // League meta (league.ts): this league's builds make some gems, uniques and item categories dearer than in Allflame.
  if (item.rarity === 'gem') return Math.max(V.minPriceChaos, Math.round((gemPriceAt(item, phase.leagueDay) ?? V.minPriceChaos) * league().priceFactor(item.name)))
  // Unidentified uniques: the unique's own art shows (item-json.ts, as in the game), so buyers know which unique it is
  // and pay for its rolls' chance (curation.json gambleFactor x the unique's typical price). Valuing them as the mean of
  // every unique on the base listed unidentified Magebloods (Heavy Belt) for about 8c.
  if (item.rarity === 'unique' && item.identified === false) {
    const typical = baseFairValue({ ...item, identified: undefined }, phase) * league().priceFactor(item.name.replace(/^Foulborn /, ''))
    return Math.max(V.minPriceChaos, Math.round(typical * (curation.gambleFactor ?? 1)))
  }
  // Unidentified rares are bought as bases (a gamble on the hidden mods): the poe.ninja base price.
  if (item.rarity === 'rare' && item.identified === false) {
    const b = basePriceAt(item.baseType, Object.keys(item.influences ?? {}), item.ilvl, phase.leagueDay)
    if (b != null) return Math.max(V.minPriceChaos, Math.round(b * (X.unidRareFactor ?? 1)))
    return Math.max(V.minPriceChaos, Math.round(baseFairValue({ ...item, rarity: 'normal', mods: [] }, phase) * (X.unidRareFactor ?? 1)))
  }
  // Uniques carry real market prices already; the phase's category scale is for generated rares and bases.
  const scale = item.rarity === 'unique' ? league().priceFactor(item.name.replace(/^Foulborn /, '')) : categoryFactor(phase.categoryPriceScale, item.category) * league().categoryFactor(item.category)
  const base = baseFairValue(item, phase) * scale
  // poe.ninja prices a typical copy: its rolls, links and corruption move a unique's price from there.
  // Special listings (specials.ts): alternate art and bugged items sell to collectors above what their mods are worth.
  // Why it is listed (reasons.ts, curation.json): tier-1 affixes, fractures, Recombinator mods ... add to it; a rare with
  // nothing going for it is worth at most a few chaos, and boots without movement speed little.
  const own = item.rarity === 'unique' ? uniqueCopyValue(item, base, phase) : base
  return Math.max(V.minPriceChaos, Math.round(valueWithReasons(item, own) * (item.special?.factor ?? 1)))
}

// ---- a unique's own copy (valuation.json uniqueRolls, uniqueLinks, corruptionImplicits) ----

/** What this copy of a unique is worth against a typical one (`typical`, poe.ninja's price): roll quality, links, corruption. */
export function uniqueCopyValue(item: Item, typical: number, phase: Phase): number {
  let v = typical * rollFactor(item, typical) * corruptionFactor(item)
  v += linkValue(item, phase)
  return v
}

/** Where a unique's ranged rolls sit (0 = all lowest, 1 = all highest); null when it has none worth comparing. */
export function rollQuality(item: Item): number | null {
  const name = item.name.replace(/^Foulborn /, '')
  const u = catalogUniques.find(x => x.name === name && x.base === item.baseType)
  if (!u) return null
  // The unique's own ranges where it has them, else its mod's (unique mods carry the unique's ranges themselves).
  const ranges = new Map<string, Record<string, [number, number]> | undefined>()
  for (const r of [...u.implicits, ...u.mods]) ranges.set(r.mod, r.ranges)
  for (const g of u.groups ?? []) for (const o of g.options) ranges.set(o.mod, undefined)
  let sum = 0, n = 0
  for (const m of [...(item.implicits ?? []), ...(item.mods ?? [])]) {
    if (m.mutated || !ranges.has(m.id)) continue
    const r = ranges.get(m.id), def = catalogMods.get(m.id)
    m.values.forEach((v, i) => {
      const x = r?.[String(i)] ?? (def?.stats[i] ? [def.stats[i].min, def.stats[i].max] as [number, number] : undefined)
      if (!x) return
      const lo = Math.min(x[0], x[1]), hi = Math.max(x[0], x[1])
      // A range below zero is a drawback or a reduction: which end is better is not clear, so it does not count.
      if (hi - lo < 1 || hi <= 0) return
      sum += Math.min(1, Math.max(0, (v - lo) / (hi - lo))); n++
    })
  }
  return n ? sum / n : null
}

function rollFactor(item: Item, typical: number): number {
  const R = X.uniqueRolls
  if (!R || typical < (R.minChaos ?? 0)) return 1
  const q = rollQuality(item)
  if (q == null) return 1
  const pts: [number, number][] = R.points
  let f = pts[pts.length - 1][1]
  for (let i = 1; i < pts.length; i++) if (q <= pts[i][0]) { const [a, fa] = pts[i - 1], [b, fb] = pts[i]; f = fa + (fb - fa) * (q - a) / Math.max(b - a, 1e-9); break }
  // Cheap uniques: buyers barely look at the rolls (full effect from fullChaos on).
  const weight = Math.min(1, Math.max(0, (Math.log(typical) - Math.log(R.minChaos ?? 1)) / Math.max(1e-9, Math.log(R.fullChaos ?? 100) - Math.log(R.minChaos ?? 1))))
  return 1 + (f - 1) * weight
}

/** Corruption: a valued corruption implicit (by its text), nothing to show for it, or two (double corruption). */
function corruptionFactor(item: Item): number {
  if (!item.corrupted) return 1
  const C = X.corruptionImplicits
  if (!C) return 1
  const name = item.name.replace(/^Foulborn /, '')
  const u = catalogUniques.find(x => x.name === name && x.base === item.baseType)
  // Always-corrupted uniques (Atziri's, Vaal) are priced as poe.ninja has them.
  if (u?.corrupted) return 1
  const own = new Set(u?.implicits.map(r => r.mod) ?? [])
  const corruption = (item.implicits ?? []).filter(m => !own.has(m.id))
  if (!corruption.length) return C.none ?? 1
  let f = 1
  for (const m of corruption) {
    const text = m.lines.map(l => l.text).join(' ')
    const hit = (C.rules as { match: string; factor: number }[]).find(r => new RegExp(r.match, 'i').test(text))
    f *= hit?.factor ?? C.other ?? 1
  }
  return f * (item.doubleCorrupted ? C.double ?? 1 : 1)
}

/** Five and six links on items that take six sockets: what the links cost to make (in chaos at price scale 1). */
function linkValue(item: Item, phase: Phase): number {
  const L = X.uniqueLinks
  const most = Math.max(0, ...(item.sockets ?? []).map(g => g.length))
  const v = L?.[String(most)]
  return v ? v * phase.priceScale : 0
}

function baseFairValue(item: Item, phase: Phase): number {
  // Forbidden Flame / Flesh: priced by the ascendancy notable they allocate.
  if (item.rarity === 'unique' && /^Forbidden (Flame|Flesh)$/.test(item.name) && item.variant) {
    const p = forbiddenPriceAt(item.name, item.variant, phase.leagueDay)
    if (p != null) return Math.max(V.minPriceChaos, Math.round(p))
  }
  if (item.rarity === 'unique') {
    const legacy = findUnique(item.name, item.baseType, item.variant)
    const radius = X.uniqueSmoothingDays ?? 0
    const ninjaPrice = legacy ? smoothedAt(legacy.prices, phase.leagueDay, radius) : uniquePriceAt(item.name, item.baseType, phase.leagueDay, [...(item.implicits ?? []), ...(item.mods ?? [])].flatMap(m => m.lines.map(l => l.text)), radius)
    // Chase uniques stay inside their typical league range (uniqueRangesDiv, in divines at this league day).
    const range = X.uniqueRangesDiv?.[item.name]
    const r: [number | null, number | null] | undefined = range?.[phase.rangeId ?? phase.id] ?? range?.all
    const divChaos = seriesAt(ninja?.currency.divine, phase.leagueDay) ?? 180
    const floor = r?.[0] != null ? r[0] * divChaos : 0
    const ceil = r?.[1] != null ? r[1] * divChaos : Infinity
    if (ninjaPrice != null || floor) return Math.max(V.minPriceChaos, Math.round(Math.min(ceil, Math.max(ninjaPrice ?? 0, floor))))
    // Not on poe.ninja: estimate from rarity (drop weight); encounter-only uniques count as rare.
    const w = uniqueByName.get(item.name)?.weight ?? 0.02
    // Kept low: an unpriced unique has no proven demand (unpricedUniqueCapChaos, before the phase scale).
    return Math.max(V.minPriceChaos, Math.round(Math.min(X.unpricedUniqueCapChaos ?? 300, 1.5 / Math.pow(w, 1.1)) * phase.priceScale))
  }
  if (item.slot === 'unique') return V.minPriceChaos
  // Normal crafting bases: by item level on the best bases (ilvl 86 > 85 > 84), else vendor value.
  if (item.rarity === 'normal') {
    // poe.ninja's crafting base price (item level 82-86, by influence) when it lists the base.
    const ninjaBase = basePriceAt(item.baseType, Object.keys(item.influences ?? {}), item.ilvl, phase.leagueDay)
    if (ninjaBase != null) return Math.max(V.minPriceChaos, Math.round(ninjaBase))
    const cb = X.craftBase ?? {}
    const base = baseByName.get(item.baseType)
    const top = (base?.dropLevel ?? 0) >= 60
    const f = (cb.ilvlFactors ?? []).find((x: { minIlvl: number }) => item.ilvl >= x.minIlvl)?.factor ?? 0
    // Within its category, the highest bases (by drop level) are the ones crafters buy: rank 1, 2, 3 … get rankFactors.
    const rank = base ? catalogBases.filter(b => b.category === base.category && b.dropLevel > base.dropLevel).length : 99
    const rf = (cb.rankFactors ?? [])[rank] ?? 1
    return Math.max(V.minPriceChaos, Math.round((top ? (cb.chaos ?? 1) * f * rf : 0) * (V.metaBases.includes(item.baseType) ? V.metaBaseFactor : 1) * phase.priceScale))
  }
  // Cluster jewels: number of notables, fewer passives on Large (8) / Medium (4) are the sought ones.
  if (item.category === 'jewel.cluster') {
    const cj = X.cluster ?? {}
    // Each notable multiplies the value; the notables builds look for (metaNotables, by mod id without the
    // AfflictionNotable prefix) count more.
    const meta = new Set<string>(cj.metaNotables ?? [])
    const notableValue = (item.mods ?? []).filter(m => m.id.startsWith('AfflictionNotable'))
      .reduce((v, m) => v * (meta.has(m.id.slice(17).replace(/_+$/, '')) ? cj.metaNotableFactor ?? cj.notableFactor ?? 3 : cj.notableFactor ?? 3), 1)
    // JewelExpansionPassiveNodes holds [theme row, passive count] (older items: [count]).
    const pn = item.enchants?.find(e => e.id === 'JewelExpansionPassiveNodes') ?? item.enchants?.[0]
    const passives = pn ? pn.values[pn.values.length - 1] : 0
    const size = item.baseType.split(' ')[0]
    const low = (size === 'Large' && passives === 8) || (size === 'Medium' && passives === 4)
    // The enchanted base is worth what poe.ninja paid for it (theme, size, passives at this league day); notables add to it.
    const themeLine = pn?.lines.find(l => l.text.startsWith('Added Small Passive Skills grant: '))?.text
    const basePrice = themeLine ? clusterBasePriceAt(themeLine, item.baseType, passives, phase.leagueDay) : null
    const mods = (cj.baseChaos?.[size] ?? 1) * notableValue * (low ? cj.lowPassivesFactor ?? 1 : 1) * phase.priceScale
    return Math.max(V.minPriceChaos, Math.round((basePrice ?? 0) + mods))
  }
  const affixes = affixesOf(item)
  let price: number
  // Build Demand (builds.ts, valuation.json rareModel "builds"): what the builds that would wear it pay, from its totals,
  // key mods and weapon DPS. Slots builds.json does not price (jewels, flasks) and legacy items use the Valuation Matrix.
  const builds = X.rareModel === 'builds' && item.mods && buildTable.baseChaos[item.slot as Slot] ? buildValueChaos(item).chaos : 0
  if (builds > 0) price = builds
  else {
    let score = 0
    for (const a of affixes) {
      const tf = V.tierFactor[a.tier - 1] ?? V.tierFactor[V.tierFactor.length - 1]
      // Hybrid mods (two stats) count by their best line, a little more than a single stat.
      score += V.gradeWeights[a.grade ?? gradeOf(item, a.id)] * tf * (a.crafted ? X.craftedFactor ?? 0.35 : 1) * (a.hashes.length > 1 ? X.hybridFactor ?? 1 : 1)
    }
    price = (V.baseValueChaos[item.slot as Slot] ?? 0) * Math.pow(score, V.scoreExponent)
    for (const syn of synergies) {
      if (syn.slot !== item.slot) continue
      const ok = syn.parts.every((hs: Set<string>) => affixes.some(a => a.hashes.some(h => hs.has(h)) && a.tier <= syn.requireMaxTier))
      if (ok) price *= syn.factor
    }
  }
  if (item.meta || V.metaBases.includes(item.baseType)) price *= V.metaBaseFactor
  const ilvl = V.ilvlFactors.find(f => item.ilvl >= f.minIlvl)
  if (ilvl) price *= ilvl.factor
  const prefixes = affixes.filter(a => a.kind === 'prefix').length
  const suffixes = affixes.length - prefixes
  if (prefixes < 3 || suffixes < 3) price *= V.openAffixBonus

    if (item.influences) price *= Math.pow(X.influenceFactor ?? 1, Object.keys(item.influences).length)
  if (item.fractured && affixes.some(a => a.fractured && a.tier <= 2 && gradeOf(item, a.id) === 'A')) price *= X.fracturedFactor ?? 1
  if (item.corrupted) price *= X.corruptedFactor ?? 1
  // Implicits players pay for: eldritch (by tier), synthesis (by grade), a Labyrinth enchant, an unrevealed Veiled affix.
  const implicits = item.implicits ?? []
  if (item.eldritch) for (const m of implicits) price *= (X.eldritchTierFactor ?? [])[m.tier - 1] ?? 1
  if (item.synthesised) for (const m of implicits) price *= m.lines.some(l => l.trade && gradeOf(item, 'explicit' + l.trade.slice(l.trade.indexOf('.'))) === 'A') ? X.synthesisedAFactor ?? 1 : X.synthesisedFactor ?? 1
  if (item.enchants?.length) price *= X.enchantFactor ?? 1
  if (item.veiled) price *= X.veiledFactor ?? 1
  price *= phase.priceScale
  return Math.max(V.minPriceChaos, Math.round(price))
}

/** Rares buyers want: a strong core affix (uniques have no affixes and use the base demand). */
export function hasStrongCoreAffix(item: Item): boolean {
  return affixesOf(item).some(a => a.tier <= 2 && gradeOf(item, a.id) === 'A')
}

/** Explicit affixes as (trade stat id, kind, tier); legacy items carry them directly. */
type Affix = { id: string; hashes: string[]; grade?: Grade; kind: string; tier: number; crafted?: boolean; fractured?: boolean }
function affixesOf(item: Item): Affix[] {
  if (item.mods) return item.mods.filter(m => !m.veiled).map(m => {
    const traded = m.lines.filter(l => l.trade).map(l => l.trade!)
    const hashes = [...new Set(traded.map(hashOf))]
    // The line with the best grade decides (a hybrid "Life + Armour" counts as Life).
    const order: Grade[] = ['A', 'B', 'C']
    const best = traded.slice().sort((a, b) => order.indexOf(gradeOf(item, a)) - order.indexOf(gradeOf(item, b)))[0]
    return { id: best ?? m.id, hashes, grade: best ? gradeOf(item, best) : undefined, kind: m.kind, tier: m.tier, crafted: m.crafted, fractured: m.fractured }
  })
  return (item.affixes ?? []).map(a => ({ ...a, hashes: [hashOf(a.id)] }))
}
