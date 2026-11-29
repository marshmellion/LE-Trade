// An item as plain text in the game's clipboard layout (for pasting into tools such as Path of Building).
import type { ApiItem, Property } from '../shared/api'

const RARITY = ['Normal', 'Magic', 'Rare', 'Unique', 'Gem', 'Currency']

function prop(p: Property): string {
  const vals = p.values.map(v => v[0])
  if (!vals.length) return p.name
  if (p.displayMode === 1) return `${vals.join(', ')} ${p.name}`
  if (p.displayMode === 3) return p.name.replace(/\{(\d+)\}/g, (_, i) => vals[Number(i)] ?? '')
  return `${p.name}: ${vals.join(', ')}`
}

export function itemText(it: ApiItem): string {
  const blocks: string[][] = []
  blocks.push([`Rarity: ${RARITY[it.frameType] ?? 'Normal'}`, ...(it.name ? [it.name] : []), it.typeLine])
  if (it.properties?.length) blocks.push(it.properties.map(prop))
  if (it.requirements?.length) blocks.push(['Requirements:', ...it.requirements.map(r => `${r.name}: ${r.values[0]?.[0] ?? ''}`)])
  if (it.additionalProperties?.length) blocks.push(it.additionalProperties.map(prop))
  if (it.sockets?.length) {
    const groups: string[] = []
    it.sockets.forEach((s, i) => { groups.push((i && s.group === it.sockets![i - 1].group ? '-' : i ? ' ' : '') + s.sColour) })
    blocks.push([`Sockets: ${groups.join('')}`])
  }
  if (it.ilvl) blocks.push([`Item Level: ${it.ilvl}`])
  if (it.enchantMods?.length) blocks.push(it.enchantMods.map(m => `${m} (enchant)`))
  if (it.implicitMods?.length) blocks.push(it.implicitMods.map(m => `${m} (implicit)`))
  if (it.identified === false) blocks.push(['Unidentified'])
  else {
    const mods = [...(it.fracturedMods ?? []).map(m => `${m} (fractured)`), ...(it.explicitMods ?? []), ...(it.mutatedMods ?? []),
      ...(it.craftedMods ?? []).map(m => `${m} (crafted)`), ...(it.veiledMods ?? [])]
    if (mods.length) blocks.push(mods)
  }
  const flags = [...(it.split ? ['Split'] : []), ...(it.duplicated ? ['Mirrored'] : []), ...(it.corrupted ? ['Corrupted'] : [])]
  if (flags.length) blocks.push(flags)
  if (it.fractured) blocks.push(['Fractured Item'])
  if (it.synthesised) blocks.push(['Synthesised Item'])
  return blocks.map(b => b.join('\n')).join('\n--------\n')
}
