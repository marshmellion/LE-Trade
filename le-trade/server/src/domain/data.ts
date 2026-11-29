// Loads the editable JSON tables in src/data (or LE_DATA_DIR). Edit and restart the server to apply.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from '../paths.ts'
import type { Grade, Phase, Slot } from './types.ts'

const dataDir = DATA_DIR
const load = <T>(file: string): T => JSON.parse(readFileSync(join(dataDir, file), 'utf8')) as T

export interface ValuationTable {
  gradeWeights: Record<Grade, number>
  tierFactor: number[]
  scoreExponent: number
  baseValueChaos: Record<Slot, number>
  metaBaseFactor: number
  /** Base types buyers pay more for (best defences / implicit). */
  metaBases: string[]
  ilvlFactors: { minIlvl: number; factor: number }[]
  openAffixBonus: number
  minPriceChaos: number
  grades: Record<Slot, Record<string, Grade>>
  synergies: { name: string; slot: Slot; requireMaxTier: number; require: string[]; factor: number }[]
  /** Awakened supports poe.ninja has no rows for: the template gem's series x a factor per gem (gems.ts). */
  awakenedGems?: { template: string; factor: [number, number] }
}

export interface SellingTable {
  baseMinutes: number; k: number; kBelow: number; minMinutes: number; expiryHours: number; minPriceChaos: number
  gradeADemandBonus: number; tickSeconds: number
  barSigma: number; wealthSigma: number; uniqueBarFactor: number; maxMinutes: number
  /** How long Travel to Hideout reserves an item for the traveller. */
  reserveMinutes?: number
  /** Living market: listed offers follow their Fair Value (Market.revalue). */
  living?: { revalueMinutes: number; threshold: number; raiseChance: number }
}

export interface CurrencyTable {
  currencies: { id: string; text: string; metadata: string; fallbackChaos: number; image?: string }[]
  divineDisplayThresholdChaos: number
  startingWallet: Record<string, number>
}

export const valuation = load<ValuationTable>('valuation.json')
export const phaseTable = scaled(load<{ default: string; phases: Phase[] }>('phases.json'))

/** The mod's "Market size" (LE_STOCK_SCALE, 1-10): every phase lists that many times its offers, restocks that much
 *  faster and lists that many more copies of each unique; the mix and the turnover stay the phase's. Unset: 1. */
function scaled(t: { default: string; phases: Phase[] }): { default: string; phases: Phase[] } {
  const raw = Number(process.env.LE_STOCK_SCALE ?? '')
  const k = Number.isFinite(raw) && raw > 0 ? Math.min(10, Math.max(1, raw)) : 1
  if (k !== 1) for (const p of t.phases) { p.stockSize = Math.round(p.stockSize * k); p.restockPerMinute *= k; p.uniqueCopies *= k }
  return t
}
export const selling = tuned(load<SellingTable>('selling.json'))

/** A whole number from the environment within [min, max], or undefined when unset or not a number. */
export function envInt(name: string, min: number, max: number): number | undefined {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Math.round(Number(raw))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined
}

/** The mod's performance settings (settings.json, LeTradeServer.cs) override selling.json: LE_TICK_SECONDS (market tick)
 *  and LE_REVALUE_MINUTES (living market round; 0 = off). Unset: the table's values. */
function tuned(t: SellingTable): SellingTable {
  const tick = envInt('LE_TICK_SECONDS', 1, 60)
  if (tick !== undefined) t.tickSeconds = tick
  const revalue = envInt('LE_REVALUE_MINUTES', 0, 240)
  if (revalue !== undefined && t.living) t.living.revalueMinutes = revalue
  return t
}
export const currencyTable = load<CurrencyTable>('currencies.json')

export interface GenerationTable {
  influenceChance: number; influences: Record<string, number>
  corruptedChance: number; corruptImplicitChance: number; fracturedChance: number; craftedChance: number
  doubleInfluenceChance: number; eldritchChance: number; enchantChance: number; synthesisedChance: number; veiledChance: number; foulbornChance: number; magicChance: number; normalChance: number
  unidRareChance?: number; unidUniqueChance?: number; gemShare?: number
  /** Uniques: share corrupted (x the phase's craftScale), what the Vaal Orb did, and the share of those corrupted twice. */
  uniqueCorruptedChance?: number; uniqueCorruptOutcomes?: { implicit: number; nothing: number; sockets: number }; doubleCorruptChance?: number
  veiledGenericWeight?: number; runeEnchantChance?: number; unveiledShare?: number; clusterThemes?: Record<string, number>
  rareDoubleCorruptChance?: number
  recombinedChance?: number
  /** Rares (identified, not corrupted) listed as a Mirror of Kalandra copy / as one half of a Beastcrafting split. */
  mirroredRareChance?: number; splitRareChance?: number
  foilChance?: number
  foilKinds?: Record<string, number>
  influencedUniqueChance?: number
}
export const generation = load<GenerationTable>('generation.json')

export interface SupplyTable {
  playerCurve: [number, number][]; campaignDays: number; uniqueRefWeight: number
  roll: { priceSigma: number; supplySigma: number; categorySigma: number; firstSeenSigma: number; retention: [number, number] }
}
export const supply = load<SupplyTable>('supply.json')


// ---- Agent-based market (ADR 0008): Buyer Types, Seller Types, supply feedback, Market Targets ----
/** [league day, value] points, linear between, flat outside. */
export type DayCurve = [number, number][]
export interface BuyerTypeDef {
  id: string; label: string; share: DayCurve; fromDay?: number; activity?: number
  require?: string[]; requireAny?: string[]; exclude?: string[]; tagWeights?: Record<string, number>
  wtp: { mu: number; sigma: number }; upgradeBar: number | null; wealth: number; strategy?: string
}
export interface BuyerTable { baseRatePerMinute: number; resaleMinutes?: number; types: BuyerTypeDef[] }
export interface SellerTypeDef {
  id: string; label: string; share: DayCurve; factor: { mu: number; sigma: number }
  reprice: { afterHours: number; step: number; floor: number } | null
}
export interface SellerTable {
  knownMarketSigma: number; types: SellerTypeDef[]
  demandPricing?: { refMinutes: number; elasticity: number; clamp: [number, number]; relative?: boolean }
}
export interface FeedbackTable {
  enabled: boolean; cycleMinutes: number; alpha: number; elasticity: number; maxStep: number
  weightClamp: [number, number]; scarcityExponent: number; scarcityClamp: [number, number]; minDemand: number
  /** Oversupply: sellers reprice faster (interval x scarcity^repriceSpeedExponent) and give up (exit) on slots whose
   *  weight is under exitBelowWeight, each offer with chance exitRate x (1 - weight) per cycle. */
  oversupply?: { repriceSpeedExponent: number; exitRate: number; exitBelowWeight: number }
}
export const buyerTable = load<BuyerTable>('buyers.json')
export const sellerTable = load<SellerTable>('sellers.json')
export const feedbackTable = load<FeedbackTable>('feedback.json')
type Range = [number, number]
export interface SpecialsTable {
  premiumBases: Record<string, { listWeight?: number; minDivines?: number }>
  modFloors: Record<string, number>
  altArt: { chance: number; rarities: string[]; factor: Range; minDivines: Range; label: string }
  reflected: { chance: number; magnitude: Range; negativeChance: number; keepUniformChance: number; label: string }
  bugged: { chance: number; factor: Range; minDivines: Range; overRoll: Range; kinds: Record<string, number>; labels: Record<string, string> }
}
/** Special listings (specials.json, domain/specials.ts). The mod's settings (LE_*_ONE_IN, 0 = none) override the chances. */
export const specialsTable = load<SpecialsTable>('specials.json')
for (const [env, t] of [['LE_ALTART_ONE_IN', specialsTable.altArt], ['LE_REFLECTED_ONE_IN', specialsTable.reflected], ['LE_BUGGED_ONE_IN', specialsTable.bugged]] as const) {
  const n = envInt(env, 0, 1e8)
  if (n !== undefined) t.chance = n > 0 ? 1 / n : 0
}
/** How often a base is listed against others (specials.json premiumBases; 1 = as usual). */
export const listWeight = (base: string) => specialsTable.premiumBases[base]?.listWeight ?? 1
export const loadData = load
