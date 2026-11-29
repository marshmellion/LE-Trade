// Builds server/src/data/items/gems.json (skill and support gems, transfigured included) and forbidden.json (the
// ascendancy notables Forbidden Flame / Flesh allocate) from LocalExile's client.db (read only) and APT's item list (icons).
// Usage: npm run import:gems -w server -- "<LocalExile>\data" [apt items.ndjson]
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [leData, aptItems = join(here, '..', '..', '..', 'awakened-poe-trade-master', 'renderer', 'public', 'data', 'en', 'items.ndjson')] = process.argv.slice(2)
if (!leData) { console.error('usage: import-gems <LocalExile data folder> [items.ndjson]'); process.exit(1) }
const db = new DatabaseSync(join(leData, 'client.db'), { readOnly: true })
type Row = Record<string, any>
const q = (sql: string) => db.prepare(sql).all() as Row[]
const json = (v: string | null | undefined) => (v ? JSON.parse(v) : []) as number[]

// APT: every gem the trade site knows, with its icon, max level and transfigured discriminator.
const apt = readFileSync(aptItems, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(i => i.namespace === 'GEM')
const aptByName = new Map(apt.map(i => [i.name as string, i]))

const tagText = new Map(q('SELECT _row, Tag FROM GemTags').map(r => [r._row as number, (r.Tag as string) || '']))
const effects = new Map(q('SELECT _row, Id, Name, GemTags, GrantedEffect, SupportText FROM GemEffects').map(r => [r._row as number, r]))
const granted = new Map(q('SELECT _row, ActiveSkill, CastTime FROM GrantedEffects').map(r => [r._row as number, r]))
const active = new Map(q('SELECT _row, Description FROM ActiveSkills').map(r => [r._row as number, r]))
// Level requirement per gem level from the granted effect's level table.
const levels = new Map<number, Map<number, number>>()
for (const r of q('SELECT GrantedEffect, Level, PlayerLevelReq FROM GrantedEffectsPerLevel')) {
  if (!levels.has(r.GrantedEffect)) levels.set(r.GrantedEffect, new Map())
  levels.get(r.GrantedEffect)!.set(r.Level, r.PlayerLevelReq)
}

// Experience per gem level (ItemExperiencePerLevel: the total a gem has on reaching that level), by experience type.
const xpTables = new Map<number, number[]>()
for (const r of q('SELECT ItemExperienceType, ItemCurrentLevel, Experience FROM ItemExperiencePerLevel ORDER BY ItemCurrentLevel')) {
  if (!xpTables.has(r.ItemExperienceType)) xpTables.set(r.ItemExperienceType, [])
  xpTables.get(r.ItemExperienceType)![r.ItemCurrentLevel - 1] = r.Experience
}

const COLOUR = ['', 'R', 'G', 'B', 'W']
const out: Row[] = []
const seen = new Set<string>()
for (const g of q(`SELECT sg.*, b.Name AS BaseName, b.Id AS BaseId FROM SkillGems sg JOIN BaseItemTypes b ON b._row = sg.BaseItemTypesKey`)) {
  for (const ev of json(g.GemVariants)) {
    const e = effects.get(ev)
    if (!e) continue
    // A transfigured gem carries its own name; the base gem's effect has none.
    const name = (e.Name as string) || (g.BaseName as string)
    const a = aptByName.get(name)
    if (!a || seen.has(name)) continue
    seen.add(name)
    const ge = granted.get(e.GrantedEffect)
    const lv = levels.get(e.GrantedEffect) ?? new Map()
    const support = !!g.IsSupport
    const maxLevel = a.gem?.maxLevel ?? 20
    const xp = (xpTables.get(g.ItemExperienceType) ?? []).slice(0, maxLevel)
    out.push({
      name, base: g.BaseName, id: g.BaseId, icon: (a.icon as string).replace('https://web.poecdn.com', ''),
      support, awakened: name.startsWith('Awakened '), vaal: !!a.gem?.vaal || name.startsWith('Vaal '), transfigured: !!a.tradeDisc,
      ...(a.tradeDisc ? { disc: a.tradeDisc } : {}),
      maxLevel, colour: COLOUR[g.GemColour] ?? 'W',
      attr: { str: g.StrengthRequirementPercent, dex: g.DexterityRequirementPercent, int: g.IntelligenceRequirementPercent },
      tags: json(e.GemTags).map(t => tagText.get(t)).filter(Boolean),
      // Player level needed at gem level 1, 2, … (the effect's level table).
      req: [...Array(25).keys()].map(i => lv.get(i + 1) ?? null),
      // Total experience on reaching gem level 1, 2, … up to the maximum (the next level's entry is what the tooltip shows).
      ...(xp.length > 1 && xp.every(x => typeof x === 'number') ? { xp } : {}),
      ...(ge?.CastTime ? { castTime: ge.CastTime / 1000 } : {}),
      description: support ? (e.SupportText as string) || '' : (active.get(ge?.ActiveSkill)?.Description as string) || '',
    })
  }
}
out.sort((a, b) => a.name.localeCompare(b.name))
writeFileSync(join(here, '..', 'src', 'data', 'items', 'gems.json'), JSON.stringify(out))

// Forbidden Flame / Flesh: unique_jewel_grants_notable_hash_part_1 is the PassiveSkillGraphId of an ascendancy notable
// (not a starting node); every notable can roll on both jewels.
const forbidden = q(`SELECT p.Name, p.PassiveSkillGraphId AS hash, a.Name AS ascendancy FROM PassiveSkills p JOIN Ascendancy a ON a._row = p.AscendancyKey
  WHERE p.IsNotable = 1 AND p.IsAscendancyStartingNode = 0 AND p.AscendancyKey IS NOT NULL AND p.Name != ''`)
  .map(r => ({ name: r.Name as string, hash: r.hash as number, ascendancy: r.ascendancy as string }))
writeFileSync(join(here, '..', 'src', 'data', 'items', 'forbidden.json'), JSON.stringify(forbidden))
console.log(`gems.json: ${out.length} gems (${out.filter(g => g.support).length} supports, ${out.filter(g => g.transfigured).length} transfigured); forbidden.json: ${forbidden.length} notables; APT gems without client data: ${apt.filter(a => !seen.has(a.name)).map(a => a.name).slice(0, 10).join(', ')}`)
