// Skill and support gems (gems.json from client.db; prices per variant from poe.ninja). A listed gem is one of the
// variants poe.ninja trades at the phase's league day (level / quality / corrupted), cheap ones listed far more often.
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import { gemVariants, seriesAt, type NinjaGem } from './ninja.ts'
import type { Rng } from './rng.ts'
import { league } from './league.ts'
import { valuation } from './data.ts'
import type { Item, Phase } from './types.ts'

export interface CatalogGem {
  name: string; base: string; id: string; icon: string; support: boolean; awakened: boolean; vaal: boolean; transfigured: boolean
  disc?: string; maxLevel: number; colour: string; attr: { str: number; dex: number; int: number }; tags: string[]
  req: (number | null)[]; castTime?: number; description: string
  /** Total experience on reaching gem level 1, 2, … up to maxLevel (client.db ItemExperiencePerLevel). */
  xp?: number[]
}
const file = join(DATA_DIR, 'items', 'gems.json')
export const catalogGems: CatalogGem[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
export const gemByName = new Map(catalogGems.map(g => [g.name, g]))

/** Trade category: awakened supports have their own. */
export const gemCategory = (g: CatalogGem) => (g.support ? (g.awakened ? 'gem.supportgemplus' : 'gem.supportgem') : 'gem.activegem')
/** poe.ninja's variant text: level, "/quality" when set, "c" when corrupted. */
export const gemVariantOf = (level: number, quality: number, corrupted: boolean) => `${level}${quality ? `/${quality}` : ''}${corrupted ? 'c' : ''}`

/** Attribute requirement of a gem at a player level requirement: (5 + 2.25 * (level - 3)) * attribute share (the
 *  game's formula as documented by the community; approximate). */
const attrReq = (level: number, pct: number) => (pct ? Math.floor((5 + 2.25 * Math.max(0, level - 3)) * pct / 100) : 0)

/** Experience a gem needs for its next level, and what it has at the start of this one; null at the maximum level. */
export function gemXpRange(g: CatalogGem | undefined, level: number): { from: number; to: number } | null {
  const xp = g?.xp
  if (!xp || level < 1 || level >= xp.length) return null
  return { from: xp[level - 1], to: xp[level] }
}
/** Gem Experience % as the official site filters it: experience / experience for the next level, 0-100. */
export function gemXpPercent(it: Item): number {
  const r = gemXpRange(gemByName.get(it.name), it.gem?.level ?? 0)
  return r && it.gem?.xp != null ? Math.floor((it.gem.xp / r.to) * 100) : 0
}
/** A listed gem's experience: most level 1 gems are fresh, the others somewhere between this level and the next. */
function rollXp(rng: Rng, g: CatalogGem, level: number): number | undefined {
  const r = gemXpRange(g, level)
  if (!r) return undefined
  if (level === 1 && rng.next() < 0.6) return 0
  return Math.round(r.from + (r.to - r.from) * rng.next())
}

export function gemItem(g: CatalogGem, level: number, quality: number, corrupted: boolean, xp?: number): Item {
  const lv = g.req[Math.min(level, g.req.length) - 1] ?? g.req.filter((x): x is number => x != null).pop() ?? 1
  return {
    id: randomUUID(), name: g.name, baseType: g.name, slot: 'gem', rarity: 'gem', category: gemCategory(g), ilvl: 0, w: 1, h: 1, meta: false,
    icon: g.icon, quality, ...(corrupted ? { corrupted: true } : {}),
    gem: { level, support: g.support, transfigured: g.transfigured, variant: gemVariantOf(level, quality, corrupted), ...(xp != null ? { xp } : {}) },
    req: { level: lv, str: attrReq(lv, g.attr.str), dex: attrReq(lv, g.attr.dex), int: attrReq(lv, g.attr.int) },
  }
}

/** A gem for the Market Stock: a priced poe.ninja variant, cheap variants more often (price^-0.3). */
type GemOption = { g: CatalogGem; v: NinjaGem; price: number; weight: number }
const optionCache = new Map<string, { options: GemOption[]; total: number }>()
export function generateGem(rng: Rng, phase: Phase): Item | null {
  const L = league()
  const key = `${L.seed}|${phase.leagueDay}`
  let cached = optionCache.get(key)
  // The League Clock moves the day in small steps: keep the last few days only (each holds every gem variant).
  if (!cached) { if (optionCache.size >= 4) optionCache.clear(); cached = gemOptions(phase); optionCache.set(key, cached) }
  // Weighted pick over the cached cumulative weights.
  let r = rng.next() * cached.total
  const o = cached.options.find(x => (r -= x.weight) <= 0) ?? cached.options[cached.options.length - 1]
  return o ? gemItem(o.g, o.v.level, o.v.quality, o.v.corrupted, rollXp(rng, o.g, o.v.level)) : null
}

function gemOptions(phase: Phase): { options: GemOption[]; total: number } {
  const options: GemOption[] = []
  const L = league()
  for (const g of catalogGems) for (const v of variantsOf(g)) {
    // A variant exists from the day poe.ninja first listed it (shifted per league): no 21/23c gems on day 1.
    const first = v.prices.findIndex(p => p != null)
    if (first < 0 || !L.gemAvailable(g.name, v.variant, first, phase.leagueDay)) continue
    const price = seriesAt(v.prices, phase.leagueDay)
    if (price != null && price > 0) options.push({ g, v, price, weight: Math.pow(Math.max(1, price), -0.3) * L.supplyFactor(g.name) })
  }
  return { options, total: options.reduce((s, x) => s + x.weight, 0) }
}

/**
 * poe.ninja's variants of a gem. The 3.29 dump has rows for three Awakened supports only (Empower, Enhance, Enlighten:
 * Uber boss drops); the other 35 drop from the Maven and are traded too rarely for poe.ninja. Those get the template
 * gem's variants (valuation.json awakenedGems.template) at a fixed factor per gem, drawn from awakenedGems.factor by
 * the gem's name (log-uniform, the same in every league). Levels follow the gem's own maximum: the template's level 4
 * (its maximum) is level 5 for a gem that goes to 5, 5c is 6c. An estimate, not a market price.
 */
const synthetic = new Map<string, NinjaGem[]>()
export function variantsOf(g: CatalogGem): NinjaGem[] {
  const own = gemVariants(g.name)
  const A = valuation.awakenedGems
  if (own.length || !g.awakened || !A) return own
  let out = synthetic.get(g.name)
  if (!out) {
    const tpl = gemByName.get(A.template)
    const shift = Math.max(0, g.maxLevel - (tpl?.maxLevel ?? g.maxLevel))
    const f = A.factor[0] * Math.pow(A.factor[1] / A.factor[0], unitHash(g.name))
    out = gemVariants(A.template).map(v => {
      const level = v.level === 1 ? 1 : v.level + shift
      return { ...v, name: g.name, level, variant: gemVariantOf(level, v.quality, v.corrupted), prices: v.prices.map(p => (p == null ? null : Math.max(1, Math.round(p * f)))) }
    })
    synthetic.set(g.name, out)
  }
  return out
}
/** A stable number in [0, 1) from a text (FNV-1a). */
function unitHash(text: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h >>> 0) / 4294967296
}

/** poe.ninja price of a gem item's variant at a league day; the nearest variant of the same gem when that one is
 *  not traded (same corruption, closest level, then quality). */
export function gemPriceAt(it: Item, day: number): number | null {
  if (!it.gem) return null
  const g = gemByName.get(it.name)
  const vs = g ? variantsOf(g) : gemVariants(it.name)
  if (!vs.length) return null
  const q = it.quality ?? 0, c = !!it.corrupted
  const exact = vs.find(v => v.level === it.gem!.level && v.quality === q && v.corrupted === c)
  const v = exact ?? vs.slice().sort((a, b) => (Number(a.corrupted !== c) - Number(b.corrupted !== c)) * 1000
    + (Math.abs(a.level - it.gem!.level) - Math.abs(b.level - it.gem!.level)) * 10 + Math.abs(a.quality - q) / 10 - Math.abs(b.quality - q) / 10)[0]
  return seriesAt(v.prices, day)
}
