// Builds server/src/data/items/*.json (ADR 0003) from:
//  - LocalExile's item crafter catalog (`GameServer.Gateway crafter` > crafter.jsonl): bases, mods, pools, stat descriptions
//  - LocalExile's client.db (read only): base defences/weapon stats, spawn weights, base tags
//  - LocalExile's world.db (read only): unique items with their mods, roll groups, variants and drop weights
//  - the client's stat_descriptions.txt (English, from LocalExile's `game-pack stat-descriptions`), next to crafter.jsonl
//  - Awakened PoE Trade's stats.ndjson / items.ndjson: official trade stat ids, base and unique icons
// Usage: npm run import:items -w server -- <crafter.jsonl> <LocalExile data folder> [apt data/en folder]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [crafterFile, leData, aptDir = join(here, '..', '..', '..', 'awakened-poe-trade-master', 'renderer', 'public', 'data', 'en')] = process.argv.slice(2)
if (!crafterFile || !leData) { console.error('usage: import-items <crafter.jsonl> <LocalExile data folder> [apt data/en]'); process.exit(1) }
// LE_IMPORT_OUT: write somewhere else (merge-trinkets.ts takes only the trinket parts from such a run).
const OUT = process.env.LE_IMPORT_OUT ?? join(here, '..', 'src', 'data', 'items')

// ---------- inputs ----------
type Line = Record<string, any>
const cat: Line[] = readFileSync(crafterFile, 'utf8').split(/\r?\n/).filter(l => l.startsWith('{')).map(l => JSON.parse(l))
const of = (t: string) => cat.filter(x => x.type === t)
const modById = new Map(of('mod').map(m => [m.id as string, m]))
const poolById = new Map(of('pool').map(p => [p.id as number, p.mods as string[]]))
type Desc = { stats: string[]; variants: { when: string[]; text: string; handlers: [string, number][] }[] }
/** Parses the client's stat_descriptions.txt (English only): "description", stat ids, then one variant per line. */
function parseDescriptions(text: string): Desc[] {
  const out: Desc[] = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== 'description') continue
    const head = lines[++i].trim().split(/\s+/)
    const stats = head.slice(1, 1 + Number(head[0]))
    const count = Number(lines[++i].trim())
    const variants: Desc['variants'] = []
    for (let k = 0; k < count; k++) {
      const l = lines[++i].trim()
      const q1 = l.indexOf('"'), q2 = l.lastIndexOf('"')
      const when = l.slice(0, q1).trim().split(/\s+/)
      const tokens = l.slice(q2 + 1).trim().split(/\s+/).filter(Boolean)
      const handlers: [string, number][] = []
      for (let t = 0; t < tokens.length; t++) {
        if (tokens[t] === 'reminderstring') { t++; continue }
        if (/^\d+$/.test(tokens[t + 1] ?? '')) { handlers.push([tokens[t], Number(tokens[t + 1])]); t++ }
      }
      variants.push({ when, text: l.slice(q1 + 1, q2), handlers })
    }
    out.push({ stats, variants })
  }
  return out
}
const descFile = join(dirname(crafterFile), 'stat-descriptions.txt')
let descs: Desc[]
try { descs = parseDescriptions(readFileSync(descFile, 'utf8')) } catch { descs = of('desc') as Desc[]; console.warn('no stat-descriptions.txt next to crafter.jsonl: unique mods may lack text') }
// Tinctures word their stats in their own file (`game-pack stat-descriptions metadata/statdescriptions/tincture_stat_descriptions.txt
// <target>`), placed next to crafter.jsonl as tincture-stat-descriptions.txt; its blocks come first so they win.
try { descs = [...parseDescriptions(readFileSync(join(dirname(crafterFile), 'tincture-stat-descriptions.txt'), 'utf8')), ...descs] } catch { console.warn('no tincture-stat-descriptions.txt: tincture mods lack text') }
const descByStat = new Map<string, number>()
descs.forEach((d, i) => d.stats.forEach(s => { if (!descByStat.has(s)) descByStat.set(s, i) }))

const db = new DatabaseSync(join(leData, 'client.db'), { readOnly: true })
const q = (sql: string) => db.prepare(sql).all() as Line[]
const tags = q('SELECT _row, Id FROM Tags').map(r => r.Id as string)
// A base's tags: inherited ones (item_types, from the .it files) plus its own TagsKeys, as LocalExile's ItemCatalog builds them.
const inherited = new Map(q('SELECT type, tags FROM item_types WHERE tags IS NOT NULL').map(r => [r.type as string, JSON.parse(r.tags) as string[]]))
const bit = new Map(q('SELECT _row, Id, TagsKeys FROM BaseItemTypes').map(r => [r.Id as string, {
  row: r._row as number, tags: [...new Set([...(inherited.get(r.Id) ?? []), ...(JSON.parse(r.TagsKeys) as number[]).map(t => tags[t])])],
}]))
const byRow = <T>(rows: Line[], f: (r: Line) => T) => new Map(rows.map(r => [r.BaseItemTypesKey as number, f(r)]))
const armourT = byRow(q('SELECT * FROM ArmourTypes'), r => r)
const weaponT = byRow(q('SELECT * FROM WeaponTypes'), r => r)
const shieldT = byRow(q('SELECT * FROM ShieldTypes'), r => r)
// Mods not in the crafter catalog (unique mods) come straight from client.db's Mods and Stats.
const statIds = q('SELECT _row, Id FROM Stats').map(r => r.Id as string)
for (const r of q('SELECT * FROM Mods')) {
  if (modById.has(r.Id)) continue
  const stats: Line[] = []
  for (let k = 1; k <= 8; k++) {
    const key = r[`StatsKey${k}`]
    if (key === null || key === undefined) continue
    stats.push({ id: statIds[key], min: r[`Stat${k}Min`], max: r[`Stat${k}Max`] })
  }
  modById.set(r.Id, { id: r.Id, name: r.Name, generation: r.GenerationType, domain: r.Domain, level: r.Level, families: JSON.parse(r.Families || '[]').map((f: number) => 100000 + f), tags: [], stats })
}
const modRows = new Map(q('SELECT Id, SpawnWeight_TagsKeys, SpawnWeight_Values, GenerationWeight_TagsKeys, GenerationWeight_Values FROM Mods').map(r => [r.Id as string, {
  tags: (JSON.parse(r.SpawnWeight_TagsKeys) as number[]).map(t => tags[t]), weights: JSON.parse(r.SpawnWeight_Values) as number[],
  genTags: (JSON.parse(r.GenerationWeight_TagsKeys || '[]') as number[]).map(t => tags[t]), genWeights: JSON.parse(r.GenerationWeight_Values || '[]') as number[],
}]))
/** A mod's weight on an item with these tags, as the game draws it: the first of its spawn tags the item has gives the
 *  weight, the first matching generation tag multiplies it by value / 100 (e.g. leech ×0.5 on some weapons). */
function modWeight(id: string, itemTags: string[]): number {
  const r = modRows.get(id)
  if (!r) return 0
  const i = r.tags.findIndex(t => itemTags.includes(t))
  let weight = i >= 0 ? r.weights[i] : 0
  const g = r.genTags.findIndex(t => itemTags.includes(t))
  if (weight > 0 && g >= 0) weight = Math.floor(weight * r.genWeights[g] / 100)
  return weight
}

const ndjson = (f: string) => readFileSync(join(aptDir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const aptStats = ndjson('stats.ndjson')
const aptItems = ndjson('items.ndjson')
const iconOf = new Map<string, string>()
const uniqueIconOf = new Map<string, string>()
for (const i of aptItems) {
  if (!i.icon) continue
  const icon = String(i.icon).replace('https://web.poecdn.com', '')
  if (i.namespace === 'ITEM') iconOf.set(i.refName, icon)
  if (i.namespace === 'UNIQUE') uniqueIconOf.set(i.refName, icon)
}

// ---------- trade stat ids ----------
// Matcher text ("# to maximum Life") -> candidates. A "resolve" group holds global (test null) and local (test "WEAPON") stats.
interface Cand { ids: Record<string, string[]>; local: boolean | null; value?: number; negate?: boolean; twoValues: boolean }
const norm = (s: string) => s.trim().replace(/^\+/, '').replace(/\s+/g, ' ')
const byText = new Map<string, Cand[]>()
function addStat(s: Line, local: boolean | null) {
  for (const m of s.matchers ?? []) {
    const k = norm(m.string)
    if (!byText.has(k)) byText.set(k, [])
    byText.get(k)!.push({ ids: s.trade?.ids ?? {}, local, value: m.value, negate: m.negate, twoValues: (s.ref.match(/#/g) ?? []).length > 1 })
  }
}
// Stats APT only lists as pseudo, with their official explicit/implicit ids.
const OVERRIDES: Line[] = [
  { ref: '#% increased Rarity of Items found', matchers: [{ string: '#% increased Rarity of Items found' }, { string: '#% reduced Rarity of Items found', negate: true }],
    trade: { ids: { explicit: ['explicit.stat_3917489142'], implicit: ['implicit.stat_3917489142'] } } },
]
for (const s of [...OVERRIDES, ...aptStats]) {
  if (s.resolve) s.stats.forEach((x: Line, i: number) => addStat(x, s.resolve.test?.[i] ? true : s.resolve.test ? false : null))
  else addStat(s, null)
}

// ---------- stat lines ----------
// A desc variant's condition: '#' any, '5' exactly, '1|#' at least, '#|-1' at most, '1|5' range, '!0' not.
function holds(cond: string, v: number): boolean {
  if (cond === '#') return true
  if (cond.startsWith('!')) return v !== Number(cond.slice(1))
  const [a, b] = cond.split('|')
  if (b === undefined) return v === Number(a)
  return (a === '#' || v >= Number(a)) && (b === '#' || v <= Number(b))
}
/** Template of a variant with every value as '#' (the form trade stats are named in). */
const generic = (text: string) => norm(text.replace(/\{(\d*)(?::[^}]*)?\}/g, '#'))

/** Line break inside a description text (a backslash and an n). */
const BREAK = String.fromCharCode(92) + 'n'
const missing = new Map<string, number>()
/** Trade stat id of one rendered line for a section ('explicit' | 'implicit'), plus whether values are averaged. */
function tradeIdFor(text: string, section: string, local: boolean): { id: string; avg: boolean; negate: boolean } | null {
  const cands = byText.get(generic(text)) ?? []
  const pick = cands.find(c => c.ids[section] && c.local === local) ?? cands.find(c => c.ids[section] && c.local === null) ?? cands.find(c => c.ids[section])
  if (pick) return { id: pick.ids[section][0], avg: pick.twoValues, negate: !!pick.negate }
  // Known in another section only (a unique's implicit that rolls as explicit elsewhere): same stat hash.
  const other = cands.find(c => c.ids.explicit || c.ids.implicit)
  if (other) { const id = (other.ids.explicit ?? other.ids.implicit)[0]; return { id: section + id.slice(id.indexOf('.')), avg: other.twoValues, negate: !!other.negate } }
  missing.set(generic(text), (missing.get(generic(text)) ?? 0) + 1)
  return null
}

// ---------- bases ----------
const CATEGORY: Record<string, string> = {
  'Body Armour': 'armour.chest', Boots: 'armour.boots', Gloves: 'armour.gloves', Helmet: 'armour.helmet', Shield: 'armour.shield',
  Quiver: 'armour.quiver', Amulet: 'accessory.amulet', Ring: 'accessory.ring', Belt: 'accessory.belt',
  Bow: 'weapon.bow', Claw: 'weapon.claw', Dagger: 'weapon.dagger', 'Rune Dagger': 'weapon.runedagger', Wand: 'weapon.wand',
  Sceptre: 'weapon.sceptre', Staff: 'weapon.staff', Warstaff: 'weapon.warstaff',
  'One Hand Sword': 'weapon.onesword', 'Thrusting One Hand Sword': 'weapon.onesword', 'One Hand Axe': 'weapon.oneaxe',
  'One Hand Mace': 'weapon.onemace', 'Two Hand Sword': 'weapon.twosword', 'Two Hand Axe': 'weapon.twoaxe', 'Two Hand Mace': 'weapon.twomace',
  Jewel: 'jewel', AbyssJewel: 'jewel.abyss', FishingRod: 'weapon.rod', Tincture: 'tincture', LifeFlask: 'flask', ManaFlask: 'flask', HybridFlask: 'flask', UtilityFlask: 'flask',
}

const usedMods = new Set<string>()
const pools = new Map<string, { mod: string; weight: number }[]>()
const craftedUse = new Set<string>()
// InfluenceTags: the tag an influence gives an item class (boots_shaper …), which opens that influence's mods.
const INFLUENCES = ['shaper', 'elder', 'crusader', 'redeemer', 'hunter', 'warlord']
const classRow = new Map(q('SELECT _row, Id FROM ItemClasses').map(r => [r.Id as string, r._row as number]))
const influenceTag = new Map(q('SELECT ItemClass, Influence, Tag FROM InfluenceTags').map(r => [`${r.ItemClass}|${r.Influence}`, tags[r.Tag]]))
/** Pool with spawn weights for a base's tags: the first of each mod's spawn tags the item has decides. */
function weighted(poolId: number, itemTags: string[]): { mod: string; weight: number }[] {
  const entries: { mod: string; weight: number }[] = []
  for (const id of poolById.get(poolId) ?? []) {
    const weight = modWeight(id, itemTags)
    if (weight > 0) { entries.push({ mod: id, weight }); usedMods.add(id) }
  }
  return entries
}
const bases: Line[] = []
const seenNames = new Set<string>()
for (const b of of('base')) {
  const category = CATEGORY[b.class]
  const icon = iconOf.get(b.name)
  // Only bases the trade site knows (has an icon for) and no dev/duplicate rows.
  if (!category || !icon || /Dev$|Royale|Demigod/.test(b.id) || seenNames.has(b.name)) continue
  const info = bit.get(b.id)
  if (!info) continue
  seenNames.add(b.name)
  const base: Line = {
    id: b.id, name: b.name, class: b.class, category, w: b.width, h: b.height, dropLevel: b.dropLevel,
    req: { str: b.requirements[0], dex: b.requirements[1], int: b.requirements[2] }, sockets: b.sockets, quality: b.quality,
    implicits: b.implicits, pool: b.pool, icon, tags: info.tags,
  }
  const a = armourT.get(info.row)
  if (a) base.armour = { ar: [a.ArmourMin, a.ArmourMax], ev: [a.EvasionMin, a.EvasionMax], es: [a.EnergyShieldMin, a.EnergyShieldMax], ward: [a.WardMin, a.WardMax] }
  const s = shieldT.get(info.row)
  if (s) base.block = s.Block
  const w = weaponT.get(info.row)
  if (w) base.weapon = { crit: w.Critical / 100, aps: Math.round(100000 / w.Speed) / 100, min: w.DamageMin, max: w.DamageMax, range: w.RangeMax }
  b.implicits.forEach((m: string) => usedMods.add(m))
  if (!pools.has(String(b.pool))) pools.set(String(b.pool), weighted(b.pool, info.tags))
  // Influenced pools: the base's pool for that influence, weighted with the influence tag added.
  const influence: Record<string, string> = {}
  INFLUENCES.forEach((name, i) => {
    const poolId = b.influence?.[name]
    const tag = influenceTag.get(`${classRow.get(b.class)}|${i}`)
    if (poolId === undefined || !tag) return
    const k = `${poolId}:${name}`
    if (!pools.has(k)) pools.set(k, weighted(poolId, [...info.tags, tag]))
    if (pools.get(k)!.length) influence[name] = k
  })
  if (Object.keys(influence).length) base.influence = influence
  // Crafting bench mods (equal chance) and corruption implicits (spawn weights).
  if (b.crafted !== undefined) {
    const k = `crafted:${b.crafted}`
    if (!pools.has(k)) pools.set(k, (poolById.get(b.crafted) ?? []).filter(id => modById.has(id)).map(id => { usedMods.add(id); craftedUse.add(id); return { mod: id, weight: 1 } }))
    if (pools.get(k)!.length) base.crafted = k
  }
  if (b.corrupted !== undefined) {
    const k = `${b.corrupted}`
    if (!pools.has(k)) pools.set(k, weighted(b.corrupted, info.tags))
    if (pools.get(k)!.length) base.corrupted = k
  }
  // Eldritch implicits (Searing Exarch = generation 28, Eater of Worlds = 29): only body armour, helmets, gloves, boots.
  if (b.eldritch !== undefined && ['armour.chest', 'armour.helmet', 'armour.gloves', 'armour.boots'].includes(category)) {
    const k = `eldritch:${b.eldritch}`
    if (!pools.has(k)) pools.set(k, weighted(b.eldritch, info.tags))
    if (pools.get(k)!.length) base.eldritch = k
  }
  base.pool = String(b.pool)
  bases.push(base)
}

// ---------- Heist trinkets (client.db only: the crafter export has no Trinket base) ----------
// Thief's Trinket: item class Trinket, mod domain 24 (Heist trinket), always corrupted; its prefixes and suffixes are the
// domain's generation 1/2 mods, spawn-weighted by the base's tags like every other pool.
for (const r of q("SELECT b.Id, b.Name, b.Width, b.Height, b.DropLevel, b.ModDomain FROM BaseItemTypes b JOIN ItemClasses c ON c._row = b.ItemClassesKey WHERE c.Id = 'Trinket'")) {
  const icon = iconOf.get(r.Name), info = bit.get(r.Id)
  if (!icon || !info || seenNames.has(r.Name)) continue
  seenNames.add(r.Name)
  const k = `domain:${r.ModDomain}`
  if (!pools.has(k)) {
    const ids = q(`SELECT Id FROM Mods WHERE Domain = ${r.ModDomain} AND GenerationType IN (1, 2)`).map(m => m.Id as string)
    const entries: { mod: string; weight: number }[] = []
    for (const id of ids) { const weight = modWeight(id, info.tags); if (weight > 0 && modById.has(id)) { entries.push({ mod: id, weight }); usedMods.add(id) } }
    pools.set(k, entries)
    // Tiers as the crafter catalog numbers them: per family, highest level = tier 1.
    const byFamily = new Map<string, Line[]>()
    for (const e of entries) { const m = modById.get(e.mod)!; const f = String(m.families[0] ?? m.id); if (!byFamily.has(f)) byFamily.set(f, []); byFamily.get(f)!.push(m) }
    for (const list of byFamily.values()) list.sort((a, b) => b.level - a.level).forEach((m, i) => { m.tier = i + 1; m.tierCount = list.length })
  }
  bases.push({ id: r.Id, name: r.Name, class: 'Trinket', category: 'accessory.trinket', w: r.Width, h: r.Height, dropLevel: r.DropLevel,
    req: { str: 0, dex: 0, int: 0 }, sockets: 0, quality: false, implicits: [], pool: k, icon, tags: info.tags, alwaysCorrupted: true })
}

// ---------- client.db extras: lab enchants, synthesis implicits, cluster jewels ----------
const enchantUse = new Set<string>()
/** Spawn-weighted list of client.db mods for a set of item tags (first matching spawn tag decides, as in the game). */
function weightedIds(ids: string[], itemTags: string[]): { mod: string; weight: number }[] {
  const out: { mod: string; weight: number }[] = []
  for (const id of ids) {
    if (!modById.has(id)) continue
    const weight = modWeight(id, itemTags)
    if (weight > 0) { out.push({ mod: id, weight }); usedMods.add(id) }
  }
  return out
}
const modMeta = q('SELECT Id, GenerationType, Domain FROM Mods') as Line[]
// Labyrinth enchants: generation 10, item domain; helmets (skill enchants), boots and gloves.
const enchantIds = modMeta.filter(r => r.GenerationType === 10 && r.Domain === 1).map(r => r.Id as string)
// Synthesis implicits: generation 3, item domain, Synthesis* ids.
const synthIds = modMeta.filter(r => r.GenerationType === 3 && r.Domain === 1 && /^SynthesisImplicit/.test(r.Id)).map(r => r.Id as string)
for (const b of bases) {
  if (['armour.helmet', 'armour.boots', 'armour.gloves'].includes(b.category)) {
    const k = `enchant:${b.class}`
    if (!pools.has(k)) pools.set(k, weightedIds(enchantIds, b.tags))
    if (pools.get(k)!.length) { b.enchant = k; pools.get(k)!.forEach(e => enchantUse.add(e.mod)) }
  }
  if (!b.category.startsWith('flask') && b.category !== 'tincture' && b.category !== 'accessory.trinket' && !/Cluster/.test(b.name)) {
    const k = `synth:${b.tags.slice().sort().join(',')}`
    // Synthesis implicits have no spawn weights: those whose stats the base's own explicit pool can roll, lower tiers likelier.
    const own = new Set((pools.get(b.pool) ?? []).flatMap(e => (modById.get(e.mod)?.stats ?? []).map((s: Line) => s.id)))
    if (!pools.has(k)) pools.set(k, synthIds.filter(id => modById.get(id)!.stats.length && modById.get(id)!.stats.every((s: Line) => own.has(s.id)))
      .map(id => { usedMods.add(id); return { mod: id, weight: Math.max(10, 120 - 20 * Number(/(\d+)_*$/.exec(id)?.[1] ?? 1)) } }))
    if (pools.get(k)!.length) b.synth = k
  }
}

// Kingsmarch runesmithing enchants (Village*, generation 3): weapons only. The client has no rune -> item class table; the
// ids name the hand: where X and XTwoHand (or …OnTwoHandWeapon…) both exist, one-handers get X and two-handers the other.
const villageIds = modMeta.filter(r => /^Village/.test(r.Id) && r.Domain === 1 && !/Old$|TripleEnchant/.test(r.Id)).map(r => r.Id as string)
const twoHandOf = (id: string) => id.replace(/TwoHand|OnTwoHandWeapon/, m => (m === 'TwoHand' ? '' : 'OnWeapon'))
const twoHandIds = new Set(villageIds.filter(id => /TwoHand/.test(id)))
const pairedOne = new Set([...twoHandIds].map(twoHandOf).filter(id => villageIds.includes(id)))
const TWO_HANDED = ['weapon.twosword', 'weapon.twoaxe', 'weapon.twomace', 'weapon.staff', 'weapon.warstaff', 'weapon.bow']
for (const hand of ['one', 'two']) {
  const ids = villageIds.filter(id => (hand === 'two' ? !pairedOne.has(id) : !twoHandIds.has(id)) && modById.has(id))
  pools.set(`rune:${hand}`, ids.map(id => { usedMods.add(id); enchantUse.add(id); return { mod: id, weight: 1 } }))
}
for (const b of bases) if (b.category.startsWith('weapon.') && b.category !== 'weapon.rod') b.rune = TWO_HANDED.includes(b.category) ? 'rune:two' : 'rune:one'
console.log(`rune enchants: one-hand ${pools.get('rune:one')!.length}, two-hand ${pools.get('rune:two')!.length}`)

// Cluster jewels: size (passive count range) from PassiveTreeExpansionJewels, themes ("Added Small Passive Skills grant: …")
// from PassiveTreeExpansionSkills; the explicit pool is the base's pool plus the notables, weighted with the theme's tag.
const pSkill = new Map(q('SELECT _row, Name, Stats, Stat1Value, Stat2Value FROM PassiveSkills').map(r => [r._row as number, r]))
const baseRowId = new Map(q('SELECT _row, Id FROM BaseItemTypes').map(r => [r._row as number, r.Id as string]))
const sizes = new Map(q('SELECT * FROM PassiveTreeExpansionJewels').map(r => [baseRowId.get(r.BaseItemTypesKey)!, r]))
const notableIds = modMeta.filter(r => /^AfflictionNotable/.test(r.Id) && (r.GenerationType === 1 || r.GenerationType === 2)).map(r => r.Id as string)
const enchantStats = (aptStats as Line[]).flatMap(s => (s.resolve ? s.stats : [s]))
/** Renders one stat line with a value through the stat descriptions (text only). */
function statText(statIds_: string[], values: number[]): string | null {
  const di = descByStat.get(statIds_[0]); if (di === undefined) return null
  const d = descs[di]
  const vals = d.stats.map(s => { const i = statIds_.indexOf(s); return i >= 0 ? values[i] : 0 })
  const v = d.variants.find(x => x.when.every((c, i) => holds(c, vals[i]))); if (!v) return null
  let next = 0
  return v.text.split(BREAK)[0].replace(/\{(\d*)(?::([^}]*))?\}/g, (_m, idx: string, spec = '') => {
    const i = idx === '' ? next++ : Number(idx); const val = vals[i]
    return (spec.includes('+') && val > 0 ? '+' : '') + String(val)
  })
}
// Trade option ids of "Added Small Passive Skills grant: …" (enchant.stat_3948993189|N) by option text.
const themeTrade = new Map<string, string>()
/** Order- and "Global"-independent key of a theme's lines (the trade site words some without "Global"). */
const themeKey = (lines: string[]) => lines.map(l => l.replace('Added Small Passive Skills grant: ', '').replace(/Global /g, '')).sort().join('|')
for (const s of enchantStats) if (/^Added Small Passive Skills grant: /.test(s.ref ?? '') && s.trade?.ids?.enchant) themeTrade.set(themeKey(s.ref.split('\n')), s.trade.ids.enchant[0])
const findTrade = (ref: string) => enchantStats.find(s => s.ref === ref)?.trade?.ids?.enchant?.[0] ?? null
const SIZE_NAME = ['Small', 'Medium', 'Large']
for (const b of bases) {
  const sz = sizes.get(b.id); if (!sz) continue
  b.category = 'jewel.cluster'
  const themes: Line[] = []
  for (const t of q(`SELECT * FROM PassiveTreeExpansionSkills WHERE PassiveTreeExpansionJewelSizesKey = ${sz.PassiveTreeExpansionJewelSizesKey}`)) {
    const tag = tags[t.TagsKey]; if (/^old_do_not_use/.test(tag)) continue
    const ps = pSkill.get(t.PassiveSkillsKey)!
    const ids = (JSON.parse(ps.Stats) as number[]).map(k => statIds[k])
    const lines = ids.map((id, i) => statText([id], [ps[`Stat${i + 1}Value`]])).filter(Boolean) as string[]
    const text = 'Added Small Passive Skills grant: ' + lines.join('\nAdded Small Passive Skills grant: ')
    if (!lines.length) continue // no wording for this theme's stat
    const first = 'Added Small Passive Skills grant: ' + lines[0]
    const trade = themeTrade.get(themeKey(lines)) ?? themeTrade.get(themeKey([first])) ?? null
    const k = `cluster:${b.pool}:${tag}`
    if (!pools.has(k)) pools.set(k, [...(pools.get(b.pool) ?? []), ...weightedIds(notableIds, [...b.tags, tag])])
    themes.push({ name: ps.Name, tag, row: t._row, lines: text.split('\n'), trade, pool: k })
  }
  const size = SIZE_NAME[sz.PassiveTreeExpansionJewelSizesKey]
  b.cluster = {
    size, min: sz.MinNodes, max: sz.MaxNodes, themes,
    // Real enchant mods: JewelExpansionPassiveNodes (theme row + passive count), JewelExpansionJewelNodes* (sockets).
    socketMod: size === 'Large' ? 'JewelExpansionJewelNodesLarge2___' : size === 'Medium' ? 'JewelExpansionJewelNodesMedium' : null,
    passivesTrade: findTrade('Adds # Passive Skills'), socketsTrade: findTrade('# Added Passive Skills are Jewel Sockets'),
  }
}

// ---------- veiled mods (Betrayal) ----------
// Unrevealed Veiled prefixes/suffixes: the generic one and one per Immortal Syndicate member; trade id by name (veiled.mod_…).
const veiledTrade = new Map<string, string>()
for (const s of aptStats as Line[]) for (const id of s.trade?.ids?.veiled ?? []) veiledTrade.set(s.ref, id)
const veiled = modMeta.filter(r => /VeiledPrefix|VeiledSuffix/.test(r.Id) && !/Unique/.test(r.Id) && r.Domain === 26)
  .map(r => ({ id: r.Id as string, name: (q(`SELECT Name FROM Mods WHERE Id = '${r.Id}'`)[0].Name) as string, generation: r.GenerationType as number }))
  .map(v => ({ ...v, trade: veiledTrade.get(v.name) ?? null }))
console.log(`veiled: ${veiled.length} mods, ${veiled.filter(v => v.trade).length} with trade id`)

// ---------- uniques (world.db) ----------
// Icons poe.ninja knows for uniques APT has none for.
const ninjaIcon = new Map<string, string>()
try {
  const nj = JSON.parse(readFileSync(join(here, '..', 'src', 'data', 'ninja', 'allflame.json'), 'utf8'))
  for (const x of nj.uniques ?? []) if (x.icon && !ninjaIcon.has(x.name)) ninjaIcon.set(x.name, x.icon)
} catch { /* no ninja data */ }
const wdb = new DatabaseSync(join(leData, 'world.db'), { readOnly: true })
const wq = (sql: string) => wdb.prepare(sql).all() as Line[]
const baseInfo = new Map(q('SELECT Id, Name, ItemClassesKey, Width, Height, DropLevel FROM BaseItemTypes').map(r => [r.Id as string, r]))
const classIds = q('SELECT _row, Id FROM ItemClasses').map(r => r.Id as string)
const baseOfName = new Map(bases.map(b => [b.name as string, b]))
const dropWeight = new Map(wq('SELECT name, weight FROM unique_weights').map(r => [r.name as string, r.weight as number]))
const key = (r: Line) => `${r.name}|${r.base_type}`
const group = <T>(rows: Line[], k: (r: Line) => string, f: (r: Line) => T) => {
  const m = new Map<string, T[]>()
  for (const r of rows) { const x = k(r); if (!m.has(x)) m.set(x, []); m.get(x)!.push(f(r)) }
  return m
}
const uMods = group(wq('SELECT * FROM unique_item_mods ORDER BY ord'), key, r => r)
const uRanges = group(wq('SELECT * FROM unique_item_ranges'), key, r => r)
const uGroups = group(wq('SELECT * FROM unique_item_roll_groups ORDER BY grp'), key, r => r)
const uOptions = group(wq('SELECT * FROM unique_item_roll_options ORDER BY grp, ord'), key, r => r)
const uVariants = group(wq('SELECT * FROM unique_item_variants'), key, r => r)
const uVariantMods = group(wq('SELECT * FROM unique_item_variant_mods ORDER BY ord'), r => `${key(r)}|${r.variant}`, r => r.mod as string)
const implicitUse = new Set<string>(), explicitUse = new Set<string>()
for (const b of bases) b.implicits.forEach((m: string) => implicitUse.add(m))
for (const b of bases) {
  pools.get(b.pool)?.forEach(e => explicitUse.add(e.mod))
  for (const k of Object.values(b.influence ?? {}) as string[]) pools.get(k)?.forEach(e => explicitUse.add(e.mod))
  if (b.corrupted) pools.get(b.corrupted)?.forEach(e => implicitUse.add(e.mod))
  if (b.eldritch) pools.get(b.eldritch)?.forEach(e => implicitUse.add(e.mod))
  if (b.synth) pools.get(b.synth)?.forEach(e => implicitUse.add(e.mod))
  for (const t of b.cluster?.themes ?? []) pools.get(t.pool)?.forEach(e => explicitUse.add(e.mod))
}
const catalogModIds = new Set(usedMods)
const useMod = (id: string, implicit: boolean) => { if (!modById.has(id)) return false; usedMods.add(id); (implicit ? implicitUse : explicitUse).add(id); return true }

const uniques: Line[] = []
for (const u of wq('SELECT * FROM unique_items WHERE enabled = 1')) {
  const bi = baseInfo.get(u.base_type)
  if (!bi) continue
  const catBase = bases.find(b => b.id === u.base_type) ?? baseOfName.get(bi.Name)
  const category = catBase?.category ?? CATEGORY[classIds[bi.ItemClassesKey]]
  const icon = uniqueIconOf.get(u.name) ?? ninjaIcon.get(u.name) ?? iconOf.get(bi.Name)
  if (!category || !icon) continue // not an equippable
  const rows = uMods.get(key(u)) ?? []
  const ranges = uRanges.get(key(u)) ?? []
  const roll = (r: Line) => {
    const out: Line = { mod: r.mod }
    const own = ranges.filter(x => x.ord === r.ord && x.mod === r.mod && !!x.implicit === !!r.implicit)
    if (own.length) out.ranges = Object.fromEntries(own.map(x => [x.stat, [x.min, x.max]]))
    return out
  }
  const implicits = u.own_implicits ? rows.filter(r => r.implicit).filter(r => useMod(r.mod, true)).map(roll)
    : (catBase?.implicits ?? []).filter((m: string) => useMod(m, true)).map((m: string) => ({ mod: m }))
  const mods = rows.filter(r => !r.implicit).filter(r => useMod(r.mod, false)).map(roll)
  const groups = (uGroups.get(key(u)) ?? []).map(g => ({
    count: g.count,
    options: (uOptions.get(key(u)) ?? []).filter(o => o.grp === g.grp && useMod(o.mod, false)).map(o => ({ mod: o.mod, weight: o.weight })),
  })).filter(g => g.options.length)
  const variants = (uVariants.get(key(u)) ?? []).map(v => ({
    name: v.variant, weight: v.weight, mods: (uVariantMods.get(`${key(u)}|${v.variant}`) ?? []).filter(m => useMod(m, false)),
  }))
  uniques.push({
    name: u.name, base: bi.Name, baseId: u.base_type, category, w: bi.Width, h: bi.Height, icon, level: u.item_level,
    dropLevel: bi.DropLevel, corrupted: !!u.corrupted, implicits, mods, ...(groups.length ? { groups } : {}), ...(variants.length ? { variants } : {}),
    weight: dropWeight.get(u.name) ?? null,
  })
}
// Unique jewels with fixed mods (world.db unique_jewels).
const jewelMods = group(wq('SELECT * FROM unique_jewel_mods ORDER BY ord'), r => `${r.kind}|${r.name}`, r => r)
for (const j of wq('SELECT * FROM unique_jewels WHERE enabled = 1')) {
  if (uniques.some(u => u.name === j.name)) continue
  const b = baseOfName.get(j.base)
  const icon = uniqueIconOf.get(j.name) ?? ninjaIcon.get(j.name) ?? b?.icon
  if (!b || !icon) continue
  const mods = (jewelMods.get(`${j.kind}|${j.name}`) ?? []).filter(r => useMod(r.mod, false))
    .map(r => ({ mod: r.mod, ...(r.value !== null ? { ranges: { 0: [r.value, r.value] } } : {}) }))
  uniques.push({ name: j.name, base: j.base, baseId: b.id, category: b.category, w: b.w, h: b.h, icon, level: j.level, dropLevel: b.dropLevel, corrupted: !!j.corrupted, implicits: [], mods, weight: dropWeight.get(j.name) ?? null })
}
// Foulborn (mutated) uniques: MutatedUnique<art><Mod> mods, where Unique<art> is the unique's ItemVisualIdentity
// (Words -> UniqueStashLayout -> ItemVisualIdentity). A Foulborn unique has one of its mods replaced by one of these.
const wordRow = new Map(q('SELECT _row, Text FROM Words WHERE Wordlist = 6').map(r => [r.Text as string, r._row as number]))
const visualOfWord = new Map(q('SELECT WordsKey, ItemVisualIdentityKey FROM UniqueStashLayout').map(r => [r.WordsKey as number, r.ItemVisualIdentityKey as number]))
const visualId = q('SELECT _row, Id FROM ItemVisualIdentity').map(r => r.Id as string)
const mutated = modMeta.filter(r => r.Domain === 1 && /^MutatedUnique/.test(r.Id)).map(r => r.Id as string)
let foulborn = 0
for (const u of uniques) {
  const w = wordRow.get(u.name as string)
  // Art name: the unique's ItemVisualIdentity; when that has no mutated mods, the most common "Unique<Art>" suffix of its
  // own mod ids (IncreasedLifeUniqueBelt13). Shared mods carry other uniques' suffixes, so only the most common one counts.
  const mutatedOf = (art: string) => mutated.filter(id => id.startsWith('MutatedUnique' + art) && !/^\d/.test(id.slice(('MutatedUnique' + art).length)))
  const visual = w !== undefined && visualOfWord.has(w) ? visualId[visualOfWord.get(w)!]?.replace(/^Unique/, '') : undefined
  const count = new Map<string, number>()
  for (const r of [...u.mods, ...u.implicits] as Line[]) { const m = /Unique([A-Za-z]+\d+)_*$/.exec(r.mod); if (m) count.set(m[1], (count.get(m[1]) ?? 0) + 1) }
  const common = [...count].sort((a, b) => b[1] - a[1])[0]?.[0]
  const art = visual && mutatedOf(visual).length ? visual : common
  const ids = art ? mutatedOf(art).filter(id => useMod(id, false)) : []
  if (!ids.length) continue
  // Which mod each mutated mod replaces: same mod family, else a shared stat, else unknown (the generator picks one).
  const own = (u.mods as Line[]).map(r => modById.get(r.mod)).filter(Boolean) as Line[]
  const replaces: Record<string, string> = {}
  for (const id of ids) {
    const mm = modById.get(id)!
    const hit = own.find(o => o.families.some((f: number) => mm.families.includes(f))) ?? own.find(o => o.stats.some((st: Line) => mm.stats.some((x: Line) => x.id === st.id)))
    if (hit) replaces[id] = hit.id
  }
  u.foulborn = ids; if (Object.keys(replaces).length) u.foulbornReplaces = replaces
  foulborn++
}
console.log(`foulborn: ${foulborn} uniques with mutated mods`)

// ---------- mods ----------
// Tier: among mods of the same family, generation and stats, the highest level is tier 1.
const tierKey = (m: Line) => `${m.generation}|${m.families.join(',')}|${m.stats.map((s: Line) => s.id).join(',')}`
const tierGroups = new Map<string, Line[]>()
for (const id of catalogModIds) { const m = modById.get(id)!; const k = tierKey(m); if (!tierGroups.has(k)) tierGroups.set(k, []); tierGroups.get(k)!.push(m) }
for (const g of tierGroups.values()) g.sort((a, b) => b.level - a.level).forEach((m, i) => { m.tier = i + 1; m.tierCount = g.length })

const usedDescs = new Set<number>()
const mods: Line[] = []
let lineCount = 0, mapped = 0
for (const id of usedMods) {
  const m = modById.get(id)!
  const section = craftedUse.has(id) ? 'crafted' : enchantUse.has(id) ? 'enchant' : explicitUse.has(id) ? 'explicit' : 'implicit'
  const statIds: string[] = m.stats.map((s: Line) => s.id)
  // One line per description covering the mod's stats; values taken at the top of the roll range to pick the variant.
  const lines: Line[] = []
  const done = new Set<string>()
  // Eldritch Presence implicits: the game prefixes their lines ("While a Unique Enemy is in your Presence, …").
  const presence = statIds.includes('local_influence_mod_requires_unique_monster_presence') ? 'While a Unique Enemy is in your Presence, '
    : statIds.includes('local_influence_mod_requires_celestial_boss_presence') ? 'While a Pinnacle Atlas Boss is in your Presence, ' : ''
  for (const sid of statIds) {
    if (done.has(sid)) continue
    const di = descByStat.get(sid)
    if (di === undefined) continue
    const d = descs[di]
    d.stats.forEach(s => done.add(s))
    const values = d.stats.map(s => { const st = m.stats.find((x: Line) => x.id === s); return st ? st.max : 0 })
    const vi = d.variants.findIndex(v => v.when.every((c, i) => holds(c, values[i])))
    if (vi < 0) continue
    usedDescs.add(di)
    lineCount++
    const local = statIds.some(s => s.startsWith('local_'))
    // A description can be several lines (BREAK); each gets its own trade stat.
    const parts = d.variants[vi].text.split(BREAK).map(t => tradeIdFor(presence + t, section, local))
    lineCount += parts.length - 1
    mapped += parts.filter(Boolean).length
    lines.push({ desc: di, trade: parts.map(t => t?.id ?? null), avg: parts.map(t => !!t?.avg) })
  }
  mods.push({
    id, name: m.name, generation: m.generation, level: m.level, tier: m.tier ?? 0, ...(m.tierCount > 1 ? { tierCount: m.tierCount } : {}), families: m.families, tags: m.tags,
    stats: m.stats, lines, ...(presence ? { prefix: presence } : {}),
  })
}

// Descriptions are re-indexed to the ones used.
const descIndex = new Map([...usedDescs].sort((a, b) => a - b).map((d, i) => [d, i]))
for (const m of mods) for (const l of m.lines) l.desc = descIndex.get(l.desc)
const descOut = [...descIndex.keys()].map(i => descs[i])

// ---------- searchable stats (official data/stats) ----------
const LABEL: Record<string, string> = { pseudo: 'Pseudo', explicit: 'Explicit', implicit: 'Implicit', fractured: 'Fractured', enchant: 'Enchant', crafted: 'Crafted', veiled: 'Veiled', imbued: 'Imbued' }
const statGroups = new Map<string, Map<string, string>>()
for (const s of [...OVERRIDES, ...aptStats]) for (const x of (s.resolve ? s.stats : [s])) {
  for (const [type, ids] of Object.entries(x.trade?.ids ?? {}) as [string, string[]][]) {
    if (!statGroups.has(type)) statGroups.set(type, new Map())
    for (const id of ids) if (!statGroups.get(type)!.has(id)) statGroups.get(type)!.set(id, x.ref)
  }
}
const stats = Object.keys(LABEL).filter(t => statGroups.has(t)).map(t => ({
  id: t, label: LABEL[t], entries: [...statGroups.get(t)!].map(([id, text]) => ({ id, text, type: t })),
}))

// ---------- write ----------
mkdirSync(OUT, { recursive: true })
const write = (f: string, v: unknown) => writeFileSync(join(OUT, f), JSON.stringify(v))
write('bases.json', bases)
write('mods.json', mods)
write('pools.json', Object.fromEntries(pools))
write('uniques.json', uniques)
write('descs.json', descOut)
write('stats.json', stats)
write('veiled.json', veiled)
// Rare name words (Words.dat HASH32 keys) for /item_give's `name`: list 1 prefix, 2 suffix.
// Lists 1/2 carry spawn weights by item tag (Words.dat): the generator draws a rare's name words by its base's tags.
const wordWeights = new Map(q('SELECT HASH32, SpawnWeight_Tags, SpawnWeight_Values FROM Words').map(r => [Number(r.HASH32) >>> 0,
  (JSON.parse(r.SpawnWeight_Tags || '[]') as number[]).map((t, i) => [tags[t], (JSON.parse(r.SpawnWeight_Values || '[]') as number[])[i]] as [string, number])]))
write('words.json', (of('word') as unknown as { list: number; key: number; text: string }[]).map(w => ({ list: w.list, key: w.key, text: w.text,
  ...(w.list <= 2 && wordWeights.get(w.key >>> 0)?.length ? { spawn: wordWeights.get(w.key >>> 0) } : {}) })))
console.log(`uniques ${uniques.length}, bases ${bases.length}, mods ${mods.length}, pools ${pools.size}, descs ${descOut.length}, lines ${lineCount} (${mapped} with trade id), search stats ${stats.reduce((n, g) => n + g.entries.length, 0)}`)
console.log('top unmapped lines:', [...missing].sort((a, b) => b[1] - a[1]).slice(0, 25))
