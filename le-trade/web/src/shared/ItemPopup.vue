<script setup lang="ts">
// An item's tooltip: header by rarity, then properties, requirements, enchants, implicits, explicits and flags,
// each block separated by a rule. With `sortable`, clicking a property or mod line asks to sort by it; `sortOf`
// tells which line the results are sorted by (it is highlighted with the sort direction).
import { computed } from 'vue'
import type { ApiItem, Property, SortDir, SortOf } from './api'

const props = defineProps<{ item: ApiItem; sortable?: boolean; sortOf?: SortOf }>()
const emit = defineEmits<{ sortMod: [section: string, text: string]; sortProp: [type: number] }>()

const modSort = (section: string, text: string): SortDir => props.sortOf?.({ section, text }) ?? null
const propSort = (p: Property): SortDir => (p.type !== undefined ? props.sortOf?.({ prop: p.type }) ?? null : null)
const ARROW = { asc: '▲', desc: '▼' } as const
const sortTitle = (d: SortDir) => (d === 'desc' ? 'Sorted by this, highest first (click to reverse)' : 'Sorted by this, lowest first (click to reverse)')

const RARITY = ['normal', 'magic', 'rare', 'unique', 'gem', 'currency']
const rarity = computed(() => RARITY[props.item.frameType] ?? 'normal')
const double = computed(() => !!props.item.name && (props.item.frameType === 2 || props.item.frameType === 3))

const INFLUENCE: Record<string, { label: string; mark: string }> = {
  shaper: { label: 'Shaper', mark: 'S' }, elder: { label: 'Elder', mark: 'E' }, crusader: { label: 'Crusader', mark: 'C' },
  redeemer: { label: 'Redeemer', mark: 'R' }, hunter: { label: 'Hunter', mark: 'H' }, warlord: { label: 'Warlord', mark: 'W' },
}
const influences = computed(() => Object.keys(props.item.influences ?? {}).filter(k => props.item.influences![k] && INFLUENCE[k]))

const VALUE_CLASS = ['v-default', 'v-augmented', 'v-unmet', 'v-physical', 'v-fire', 'v-cold', 'v-lightning', 'v-chaos']
type Part = { text: string; cls?: string }

/** A property line as parts: "Name: value, value" (mode 0), "value Name" (1), or values put into "{0}" (3). */
function propertyParts(p: Property): Part[] {
  const vals = p.values.map(([t, c]) => ({ text: t, cls: VALUE_CLASS[c] ?? 'v-default' }))
  if (!vals.length) return [{ text: p.name }]
  if (p.displayMode === 1) return [...joinParts(vals), { text: ' ' + p.name }]
  if (p.displayMode === 3) {
    const out: Part[] = []
    p.name.split(/(\{\d+\})/).forEach(s => {
      const m = /^\{(\d+)\}$/.exec(s)
      if (m) { if (vals[Number(m[1])]) out.push(vals[Number(m[1])]) } else if (s) out.push({ text: s })
    })
    return out
  }
  return [{ text: p.name + ': ' }, ...joinParts(vals)]
}
function joinParts(vals: Part[]): Part[] {
  return vals.flatMap((v, i) => (i ? [{ text: ', ' }, v] : [v]))
}

const requirementParts = computed<Part[]>(() => {
  const reqs = props.item.requirements ?? []
  if (!reqs.length) return []
  const out: Part[] = [{ text: 'Requires ' }]
  reqs.forEach((r, i) => {
    if (i) out.push({ text: ', ' })
    const v = r.values[0]
    const val = { text: v?.[0] ?? '', cls: VALUE_CLASS[v?.[1] ?? 0] }
    if (r.displayMode === 1) out.push(val, { text: ' ' + r.name })
    else out.push({ text: r.name + ' ' }, val)
  })
  return out
})

interface ModLine { text: string; cls: string; section: string; sort?: SortDir }
const explicitBlock = computed<ModLine[]>(() => {
  const it = props.item
  const lines: ModLine[] = [
    ...(it.fracturedMods ?? []).map(text => ({ text, cls: 'mod-fractured', section: 'fractured' })),
    ...(it.explicitMods ?? []).map(text => ({ text, cls: 'mod-explicit', section: 'explicit' })),
    ...(it.mutatedMods ?? []).map(text => ({ text, cls: 'mod-mutated', section: 'explicit' })),
    ...(it.craftedMods ?? []).map(text => ({ text, cls: 'mod-crafted', section: 'crafted' })),
    ...(it.veiledMods ?? []).map(text => ({ text, cls: 'mod-veiled', section: 'veiled' })),
  ]
  if (props.sortOf) for (const l of lines) if (l.section !== 'veiled') l.sort = modSort(l.section, l.text)
  return lines
})

const PROP_SORT = new Set([6, 9, 10, 12, 13, 15, 16, 17, 18, 54])
const canSortProp = (p: Property) => props.sortable && p.type !== undefined && PROP_SORT.has(p.type)
</script>

<template>
  <div class="ip" :class="'ip-' + rarity">
    <div class="ip-header" :class="double ? 'ip-header-double' : 'ip-header-single'">
      <span v-if="influences[0]" class="ip-influence ip-influence-left" :class="'inf-' + influences[0]" :title="INFLUENCE[influences[0]].label + ' Item'">{{ INFLUENCE[influences[0]].mark }}</span>
      <div v-if="double" class="ip-name">{{ item.name }}</div>
      <div class="ip-name">{{ item.typeLine }}</div>
      <span v-if="influences.length" class="ip-influence ip-influence-right" :class="'inf-' + influences[influences.length - 1]" :title="INFLUENCE[influences[influences.length - 1]].label + ' Item'">{{ INFLUENCE[influences[influences.length - 1]].mark }}</span>
    </div>
    <div class="ip-body">
      <template v-if="item.properties?.length">
        <div v-for="(p, i) in item.properties" :key="'p' + i" class="ip-line ip-prop"
          :class="{ clickable: canSortProp(p), sorted: propSort(p) }" :title="propSort(p) ? sortTitle(propSort(p)) : undefined"
          @click="canSortProp(p) && emit('sortProp', p.type!)">
          <span v-for="(part, j) in propertyParts(p)" :key="j" :class="part.cls">{{ part.text }}</span>
          <span v-if="propSort(p)" class="ip-sort">{{ ARROW[propSort(p)!] }}</span>
        </div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.ilvl || requirementParts.length">
        <div v-if="item.ilvl" class="ip-line ip-prop">Item Level: <span class="v-default">{{ item.ilvl }}</span></div>
        <div v-if="requirementParts.length" class="ip-line ip-prop">
          <span v-for="(part, j) in requirementParts" :key="j" :class="part.cls">{{ part.text }}</span>
        </div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.secDescrText">
        <div class="ip-line ip-gemdescr">{{ item.secDescrText }}</div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.additionalProperties?.length">
        <div v-for="(p, i) in item.additionalProperties" :key="'a' + i" class="ip-line ip-prop">
          {{ p.name }}: <span class="v-default">{{ p.values[0]?.[0] }}</span>
          <div v-if="p.progress != null" class="ip-progress"><div :style="{ width: Math.round(p.progress * 100) + '%' }" /></div>
        </div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.enchantMods?.length">
        <div v-for="(m, i) in item.enchantMods" :key="'e' + i" class="ip-line mod-enchant" :class="{ clickable: sortable, sorted: modSort('enchant', m) }"
          :title="modSort('enchant', m) ? sortTitle(modSort('enchant', m)) : undefined"
          @click="sortable && emit('sortMod', 'enchant', m)">{{ m }}<span v-if="modSort('enchant', m)" class="ip-sort">{{ ARROW[modSort('enchant', m)!] }}</span></div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.implicitMods?.length">
        <div v-for="(m, i) in item.implicitMods" :key="'i' + i" class="ip-line mod-implicit" :class="{ clickable: sortable, sorted: modSort('implicit', m) }"
          :title="modSort('implicit', m) ? sortTitle(modSort('implicit', m)) : undefined"
          @click="sortable && emit('sortMod', 'implicit', m)">{{ m }}<span v-if="modSort('implicit', m)" class="ip-sort">{{ ARROW[modSort('implicit', m)!] }}</span></div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.identified === false">
        <div class="ip-line ip-flag">Unidentified</div>
        <div class="ip-sep" />
      </template>
      <template v-else-if="explicitBlock.length">
        <div v-for="(m, i) in explicitBlock" :key="'x' + i" class="ip-line"
          :class="[m.cls, { clickable: sortable && m.section !== 'veiled', sorted: m.sort }]" :title="m.sort ? sortTitle(m.sort) : undefined"
          @click="sortable && m.section !== 'veiled' && emit('sortMod', m.section, m.text)">{{ m.text }}<span v-if="m.sort" class="ip-sort">{{ ARROW[m.sort] }}</span></div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.split || item.duplicated || item.corrupted">
        <div v-if="item.split" class="ip-line ip-flag">Split</div>
        <div v-if="item.duplicated" class="ip-line ip-flag">Mirrored</div>
        <div v-if="item.corrupted" class="ip-line ip-flag">Corrupted</div>
        <div class="ip-sep" />
      </template>

      <template v-if="item.descrText">
        <div class="ip-line ip-descr">{{ item.descrText }}</div>
        <div class="ip-sep" />
      </template>

      <div v-if="item.note" class="ip-line ip-note">Note: {{ item.note }}</div>
    </div>
  </div>
</template>

<style>
.ip {
  --tone: var(--c-normal); --hd-top: #2b2b2b; --hd-bottom: #151515; --hd-edge: #8a8a8a;
  position: relative; background: rgba(0, 0, 0, 0.95); color: var(--text-dim); text-align: center;
  font-family: var(--font-caps); font-size: 15px; line-height: 18px;
}
.ip-magic { --tone: var(--c-magic); --hd-top: #20204a; --hd-bottom: #0d0d22; --hd-edge: #6262c2; }
.ip-rare { --tone: var(--c-rare); --hd-top: #3d3713; --hd-bottom: #1a1707; --hd-edge: #b8a64e; }
.ip-unique { --tone: var(--c-unique); --hd-top: #40220c; --hd-bottom: #1d0f05; --hd-edge: #b5652c; }
.ip-gem { --tone: var(--c-gem); --hd-top: #0c3a37; --hd-bottom: #051816; --hd-edge: #1f9a93; }
.ip-currency { --tone: var(--c-currency); --hd-top: #2e2a21; --hd-bottom: #14120e; --hd-edge: #8f8468; }

.ip-header {
  position: relative; display: flex; flex-direction: column; justify-content: center; padding: 0 46px;
  color: var(--tone); font-size: 20px; line-height: 22px;
  background: linear-gradient(180deg, var(--hd-top), var(--hd-bottom));
  border-top: 1px solid var(--hd-edge); border-bottom: 1px solid var(--hd-edge);
  box-shadow: inset 0 0 0 2px rgba(0, 0, 0, 0.6), inset 0 0 14px rgba(0, 0, 0, 0.8);
}
.ip-header-single { min-height: 34px; }
.ip-header-double { min-height: 54px; }
/* corner ornaments: a small diamond on each side */
.ip-header::before, .ip-header::after {
  content: ''; position: absolute; top: 50%; width: 9px; height: 9px; margin-top: -5px;
  border: 1px solid var(--hd-edge); background: var(--hd-bottom); transform: rotate(45deg);
}
.ip-header::before { left: 12px; }
.ip-header::after { right: 12px; }
.ip-name { padding: 1px 0; }

.ip-influence {
  position: absolute; top: 50%; z-index: 1; width: 22px; height: 22px; margin-top: -11px; border-radius: 50%;
  font: 600 12px/20px var(--font-title); color: #fff; border: 1px solid rgba(255, 255, 255, 0.5);
}
.ip-influence-left { left: 26px; }
.ip-influence-right { right: 26px; }
.inf-shaper { background: #3a3aa8; } .inf-elder { background: #4a2a5c; } .inf-crusader { background: #a8901e; }
.inf-redeemer { background: #2a7a9a; } .inf-hunter { background: #3e7a2a; } .inf-warlord { background: #8a2a1e; }

.ip-body { padding: 6px 12px 7px; }
/* pre-line: one mod can span two lines ("Grants Immunity to Ignite …\nRemoves all Burning when used"), as in the official API */
.ip-line { padding: 0 4px; white-space: pre-line; }
.ip-progress { width: 60%; height: 4px; margin: 2px auto 0; background: #1b1b1b; border: 1px solid #3a3a3a; }
.ip-progress > div { height: 100%; background: var(--c-gem); }
.ip-line.clickable { cursor: pointer; }
.ip-line.clickable:hover { background: rgba(255, 255, 255, 0.06); }
/* the line the results are sorted by */
.ip-line.sorted {
  background: linear-gradient(90deg, transparent, rgba(200, 166, 90, 0.22) 15%, rgba(200, 166, 90, 0.22) 85%, transparent);
  box-shadow: inset 0 1px 0 rgba(200, 166, 90, 0.35), inset 0 -1px 0 rgba(200, 166, 90, 0.35);
}
.ip-line.sorted.clickable:hover { background: linear-gradient(90deg, transparent, rgba(200, 166, 90, 0.32) 15%, rgba(200, 166, 90, 0.32) 85%, transparent); }
.ip-sort { margin-left: 6px; color: var(--text-light); font-size: 11px; vertical-align: 1px; }
.ip-sep {
  height: 1px; margin: 5px auto; width: 82%;
  background: linear-gradient(90deg, transparent, var(--hd-edge) 30%, var(--hd-edge) 70%, transparent);
  opacity: 0.75;
}
.ip-sep:last-child { display: none; }

.v-default { color: #fff; }
.v-augmented { color: var(--c-mod); }
.v-unmet { color: var(--c-corrupted); }
.v-physical { color: #fff; }
.v-fire { color: var(--c-fire); }
.v-cold { color: var(--c-cold); }
.v-lightning { color: var(--c-lightning); }
.v-chaos { color: var(--c-chaos); }

.mod-implicit, .mod-explicit { color: var(--c-mod); }
.mod-enchant, .mod-crafted { color: var(--c-crafted); }
.mod-fractured { color: var(--c-fractured); }
.mod-mutated { color: var(--c-mutated); }
.mod-veiled { color: var(--c-veiled); font-style: italic; }
.ip-flag { color: var(--c-corrupted); }
.ip-gemdescr { color: var(--c-gem); }
.ip-descr { color: var(--text-dim); font-size: 13px; line-height: 16px; font-style: italic; }
.ip-note { color: var(--text-light); }
</style>
