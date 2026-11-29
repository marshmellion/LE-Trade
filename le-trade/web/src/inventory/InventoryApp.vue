<script setup lang="ts">
// The inventory page (/account/inventory?profile=<name>): the Profile's stash (tabs "Purchases" and "Shop")
// next to its equipment and 12x5 bag. Hover shows an item's tooltip; a click opens what can be done with it;
// dragging moves bag items, equips onto a slot, or unequips back into the bag.
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { api, postForm, profileUrl, tradeData, type ApiItem } from '../shared/api'
import ItemIcon from '../shared/ItemIcon.vue'
import ItemPopup from '../shared/ItemPopup.vue'
import Masthead from '../shared/Masthead.vue'
import NavTabs from '../shared/NavTabs.vue'
import ChatDock from '../shared/ChatDock.vue'
import Toasts from '../shared/Toasts.vue'
import { ago, requireProfile, onSales, refresh, session, startPolling, toast } from '../shared/session'
import ItemDialog from './ItemDialog.vue'
import { EQUIP_ROWS, SLOT_NAMES, SLOTS, type SlotBox } from './slots'

const CELL = 47
const BAG_W = 12, BAG_H = 5, STASH_W = 12, STASH_H = 12

const inv = reactive({ items: [] as ApiItem[], stash: [] as ApiItem[], tabs: [] as { n: string; i: number; merchant?: boolean; colour?: { r: number; g: number; b: number } }[], tab: 0, loading: false })
const currencies = ref<{ id: string; text: string }[]>([])
const dialog = ref<{ item: ApiItem; listing: boolean } | null>(null)
const showSales = ref(false)
const league = ref('')

/** The selected tab is a shop tab: the simulated "Shop" or, in LE mode, one of the Merchant Tabs from the game. */
const shopTab = computed(() => inv.tab >= 1 && (inv.tabs.find(t => t.i === inv.tab)?.merchant ?? inv.tab === 1))
const merchantTabs = computed(() => inv.tabs.some(t => t.merchant && t.n !== 'Shop'))
const equipped = computed(() => inv.items.filter(i => i.inventoryId && i.inventoryId !== 'MainInventory'))
const bag = computed(() => inv.items.filter(i => i.inventoryId === 'MainInventory'))

/** Where an equipped item sits: its slot box, the item centred inside. */
function slotOf(it: ApiItem): SlotBox | undefined {
  if (it.inventoryId === 'Flask') return SLOTS.find(s => s.id === 'Flask' && s.index === (it.x ?? 0))
  return SLOTS.find(s => s.id === it.inventoryId)
}
function equippedStyle(it: ApiItem) {
  const s = slotOf(it)
  if (!s) return { display: 'none' }
  const w = Math.min(it.w, s.w), h = Math.min(it.h, s.h)
  return { left: (s.x + (s.w - w) / 2) * CELL + 'px', top: (s.y + (s.h - h) / 2) * CELL + 'px', width: w * CELL + 'px', height: h * CELL + 'px' }
}
const gridStyle = (it: ApiItem) => ({ left: (it.x ?? 0) * CELL + 'px', top: (it.y ?? 0) * CELL + 'px', width: it.w * CELL + 'px', height: it.h * CELL + 'px' })
const RARITY = ['normal', 'magic', 'rare', 'unique', 'gem', 'currency']

async function load() {
  if (!session.profile) return
  inv.loading = true
  try {
    const p = { accountName: session.profile, character: session.profile }
    const [items, stash] = await Promise.all([
      postForm<{ items: ApiItem[] }>('/character-window/get-items', p),
      api<{ items: ApiItem[]; tabs?: { n: string; i: number }[] }>('GET', `/character-window/get-stash-items?accountName=${encodeURIComponent(session.profile)}&tabIndex=${inv.tab}&tabs=1`),
    ])
    inv.items = items.items
    inv.stash = stash.items
    if (stash.tabs) inv.tabs = stash.tabs
  } catch (e) { toast((e as Error).message, 'error') } finally { inv.loading = false }
}
function selectTab(i: number) { inv.tab = i; void load() }
function changed() { void load(); void refresh() }

// ---------- hover tooltip ----------
const hover = reactive({ item: null as ApiItem | null, x: 0, y: 0 })
const popup = ref<HTMLElement>()
function enter(it: ApiItem, e: MouseEvent) { if (!drag.ghost) { hover.item = it; place(e) } }
function place(e: MouseEvent) {
  hover.x = e.clientX; hover.y = e.clientY
}
const popupStyle = computed(() => {
  const w = 420, gap = 18
  const left = hover.x + gap + w > window.innerWidth ? Math.max(4, hover.x - gap - w) : hover.x + gap
  const top = Math.max(4, Math.min(hover.y - 40, window.innerHeight - (popup.value?.offsetHeight ?? 300) - 4))
  return { left: left + 'px', top: top + 'px', width: w + 'px' }
})

// ---------- click / drag ----------
type From = 'bag' | 'equip' | 'stash'
const drag = reactive({ item: null as ApiItem | null, from: '' as From | '', sx: 0, sy: 0, dx: 0, dy: 0, x: 0, y: 0, ghost: false })
const bagEl = ref<HTMLElement>()

function down(it: ApiItem, from: From, e: MouseEvent) {
  if (e.button !== 0) return
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  Object.assign(drag, { item: it, from, sx: e.clientX, sy: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, x: e.clientX, y: e.clientY, ghost: false })
  e.preventDefault()
}
function move(e: MouseEvent) {
  if (hover.item) place(e)
  if (!drag.item) return
  drag.x = e.clientX; drag.y = e.clientY
  if (!drag.ghost && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 6) { drag.ghost = true; hover.item = null }
}
async function up(e: MouseEvent) {
  if (!drag.item) return
  const it = drag.item, from = drag.from, wasDrag = drag.ghost
  drag.item = null; drag.ghost = false
  if (!wasDrag) { open(it, from as From); return }
  const target = (e.target as HTMLElement | null)?.closest?.('[data-slot], [data-bag]') as HTMLElement | null
  try {
    if (target?.dataset.slot) {
      if (from === 'stash' && shopTab.value) return
      await api('POST', profileUrl(session.profile, '/equip'), { itemId: it.id, slot: target.dataset.slot })
      toast(`Equipped ${it.name || it.typeLine}`)
    } else if (target?.dataset.bag !== undefined && bagEl.value) {
      if (from === 'stash' && shopTab.value) { toast('Remove the listing first (click the item)', 'info'); return }
      const r = bagEl.value.getBoundingClientRect()
      const x = Math.round((e.clientX - drag.dx - r.left) / CELL), y = Math.round((e.clientY - drag.dy - r.top) / CELL)
      if (from === 'equip') {
        await api('POST', profileUrl(session.profile, '/equip'), { itemId: it.id, slot: null })
        toast(`Unequipped ${it.name || it.typeLine}`)
      }
      if (x >= 0 && y >= 0 && x + it.w <= BAG_W && y + it.h <= BAG_H && !(from === 'bag' && x === it.x && y === it.y)) {
        await api('POST', profileUrl(session.profile, `/items/${it.id}/move`), { x, y }).catch(err => { if (from !== 'equip') throw err })
      }
    } else return
    changed()
  } catch (err) { toast((err as Error).message, 'error'); changed() }
}
function open(it: ApiItem, from: From) {
  hover.item = null
  dialog.value = { item: it, listing: from === 'stash' && shopTab.value }
}
const ghostStyle = computed(() => drag.item ? { left: drag.x - drag.dx + 'px', top: drag.y - drag.dy + 'px', width: drag.item.w * CELL + 'px', height: drag.item.h * CELL + 'px' } : {})

function key(e: KeyboardEvent) { if (e.key === 'Escape') { dialog.value = null; showSales.value = false } }

onMounted(async () => {
  startPolling(10000)
  onSales(() => void load())
  window.addEventListener('mousemove', move)
  window.addEventListener('mouseup', up)
  window.addEventListener('keydown', key)
  // Auto login (the character in game on this computer), else sign in / give a name.
  if (!(await requireProfile())) { location.href = '/trade'; return }
  history.replaceState(null, '', `/account/inventory?profile=${encodeURIComponent(session.profile)}`)
  tradeData<{ id: string }[]>('leagues').then(l => { league.value = l[0]?.id ?? '' })
  tradeData<{ id: string; entries: { id: string; text: string }[] }[]>('static').then(s => { currencies.value = s.find(x => x.id === 'Currency')?.entries ?? [] })
  await load()
})
onBeforeUnmount(() => {
  window.removeEventListener('mousemove', move)
  window.removeEventListener('mouseup', up)
  window.removeEventListener('keydown', key)
})

function sideTab(t: string) { location.href = t === 'search' ? '/trade' : `/trade/${t}` }
</script>

<template>
  <div class="page">
    <Masthead page="inventory" @show-sales="showSales = true" />
    <NavTabs active="inventory" search-href="/trade" @tab="sideTab" />
    <main class="inv-main">
      <div class="char-card">
        <div class="char-portrait" aria-hidden="true">{{ session.profile.slice(0, 1).toUpperCase() }}</div>
        <div class="char-info">
          <div class="char-name">{{ session.profile }}</div>
          <div class="char-league">{{ league }} League</div>
        </div>
        <button type="button" class="btn char-refresh" :disabled="inv.loading" title="Reload" @click="changed">Refresh</button>
      </div>

      <div class="inv-panels">
        <section class="panel">
          <header class="panel-title">Stash</header>
          <div class="stash-tabs">
            <button v-for="t in inv.tabs" :key="t.i" type="button" class="stash-tab" :class="{ active: inv.tab === t.i, shop: t.merchant }"
              :style="t.merchant && t.colour && t.n !== 'Shop' ? { borderColor: `rgb(${t.colour.r},${t.colour.g},${t.colour.b})` } : undefined" @click="selectTab(t.i)">{{ t.n }}</button>
          </div>
          <div class="grid stash-grid" :style="{ width: STASH_W * CELL + 'px', height: STASH_H * CELL + 'px' }">
            <div v-for="it in inv.stash" :key="it.id" class="grid-item" :class="'r-' + RARITY[it.frameType]" :style="gridStyle(it)"
              @mouseenter="enter(it, $event)" @mouseleave="hover.item = null" @mousedown="down(it, 'stash', $event)">
              <ItemIcon :item="it" :cell="CELL" />
              <span v-if="it.note" class="grid-note">{{ it.note.replace(/^~(price|b\/o) /, '') }}</span>
            </div>
            <div v-if="!inv.stash.length" class="grid-empty">{{ !shopTab ? 'Empty. Purchases that do not fit your bag land here.' : merchantTabs ? 'Empty, as in game. Put items here at Faustus → Manage Shop.' : 'No listings. Click an item in your bag to list it for sale.' }}</div>
          </div>
        </section>

        <section class="panel">
          <header class="panel-title">Inventory</header>
          <div class="equip" :style="{ width: BAG_W * CELL + 'px', height: EQUIP_ROWS * CELL + 'px' }">
            <div v-for="(s, i) in SLOTS" :key="i" class="slot" :data-slot="s.id"
              :style="{ left: s.x * CELL + 'px', top: s.y * CELL + 'px', width: s.w * CELL + 'px', height: s.h * CELL + 'px' }">
              <span class="slot-label">{{ s.id === 'Flask' ? '' : SLOT_NAMES[s.id] }}</span>
            </div>
            <div v-for="it in equipped" :key="it.id" class="grid-item equipped" :class="'r-' + RARITY[it.frameType]" :style="equippedStyle(it)" :data-slot="it.inventoryId"
              @mouseenter="enter(it, $event)" @mouseleave="hover.item = null" @mousedown="down(it, 'equip', $event)">
              <ItemIcon :item="it" :cell="CELL" />
            </div>
          </div>
          <div ref="bagEl" class="grid bag-grid" data-bag :style="{ width: BAG_W * CELL + 'px', height: BAG_H * CELL + 'px' }">
            <div v-for="it in bag" :key="it.id" class="grid-item" :class="'r-' + RARITY[it.frameType]" :style="gridStyle(it)"
              @mouseenter="enter(it, $event)" @mouseleave="hover.item = null" @mousedown="down(it, 'bag', $event)">
              <ItemIcon :item="it" :cell="CELL" />
            </div>
          </div>
          <p class="panel-hint">Click an item to list, equip or unequip it. Drag to rearrange, onto a slot to equip, or back into the bag to unequip.</p>
        </section>
      </div>
    </main>
    <footer class="page-footer">LE.trade · local market for LocalExile</footer>

    <div v-if="hover.item && !dialog" ref="popup" class="hover-popup" :style="popupStyle"><ItemPopup :item="hover.item" /></div>
    <div v-if="drag.item && drag.ghost" class="drag-ghost" :style="ghostStyle"><ItemIcon :item="drag.item" :cell="CELL" /></div>

    <ItemDialog v-if="dialog" :item="dialog.item" :listing="dialog.listing" :currencies="currencies" :rates="session.state?.rates ?? {}"
      @close="dialog = null" @changed="changed" />

    <div v-if="showSales" class="modal-backdrop" @mousedown.self="showSales = false">
      <div class="dlg sales">
        <div class="ip ip-normal"><div class="ip-header ip-header-single"><div class="ip-name">Sales History</div></div></div>
        <div class="dlg-body">
          <table class="sales-table">
            <tr v-for="(s, i) in session.data?.sales ?? []" :key="i">
              <td>{{ s.item }}</td><td class="num">{{ s.price.amount }} {{ s.price.currency }}</td><td class="num dim">{{ ago(s.at) }}</td>
            </tr>
            <tr v-if="!session.data?.sales.length"><td class="dim">No sales yet.</td></tr>
          </table>
          <div class="dlg-buttons"><button type="button" class="btn" @click="showSales = false">Close</button></div>
        </div>
      </div>
    </div>
    <ChatDock />
    <Toasts />
  </div>
</template>

<style>
.inv-main { padding: 14px 8px 8px; background: rgba(0, 0, 0, 0.55); user-select: none; }
.char-card { display: flex; align-items: center; gap: 12px; max-width: 1180px; margin: 0 auto 14px; padding: 8px 12px; border: 1px solid #3b3428; background: linear-gradient(90deg, rgba(60, 40, 20, 0.55), rgba(0, 0, 0, 0.4)); }
.char-portrait {
  width: 56px; height: 56px; display: flex; align-items: center; justify-content: center;
  color: var(--text-light); font: 800 28px var(--font-title); border: 1px solid var(--brown-border);
  background: radial-gradient(circle at 50% 40%, #4a3518, #120c05 75%);
}
.char-name { color: var(--text-light); font-family: var(--font-caps); font-size: 20px; }
.char-league { color: var(--text); font-family: var(--font-caps); font-size: 15px; }
.char-refresh { margin-left: auto; }

.inv-panels { display: flex; flex-wrap: wrap; justify-content: center; gap: 18px; }
.panel { padding: 0 12px 12px; border: 1px solid #4a3f2c; background: linear-gradient(180deg, #17130d, #0b0907); box-shadow: inset 0 0 0 3px #000, inset 0 0 0 4px #2c2519, 0 6px 24px rgba(0, 0, 0, 0.7); }
.panel-title {
  margin: 0 -12px 10px; padding: 6px 0; text-align: center; color: var(--text-light); font: 600 20px var(--font-title); letter-spacing: 0.1em;
  background: linear-gradient(180deg, #3a2c16, #1a130a); border-bottom: 1px solid #6b5a3a;
}
.panel-hint { max-width: 564px; margin: 8px 0 0; color: #6e6352; font-size: 12px; }

.stash-tabs { display: flex; gap: 2px; margin-bottom: 4px; }
.stash-tab { padding: 4px 16px; color: #c9b38a; background: linear-gradient(180deg, #4b3520, #2a1d10); border: 1px solid #6b4a2a; border-bottom: 0; font-family: var(--font-caps); font-size: 15px; }
.stash-tab.shop { background: linear-gradient(180deg, #5a2020, #2c0e0e); border-color: #8a3030; }
.stash-tab.active { color: #fff; filter: brightness(1.35); }

.grid {
  position: relative; border: 1px solid #2a2a2a;
  background-color: #06080c;
  background-image: linear-gradient(#1c2230 1px, transparent 1px), linear-gradient(90deg, #1c2230 1px, transparent 1px);
  background-size: 47px 47px;
}
.grid-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; padding: 40px; text-align: center; color: #4d4d4d; font-family: var(--font-caps); font-size: 16px; }
.grid-item { position: absolute; cursor: pointer; }
.grid-item:hover { outline: 1px solid rgba(255, 255, 255, 0.35); }
.grid-item.r-normal { background: rgba(200, 200, 200, 0.06); }
.grid-item.r-magic { background: rgba(80, 80, 200, 0.18); }
.grid-item.r-rare { background: rgba(200, 200, 60, 0.12); }
.grid-item.r-unique { background: rgba(175, 96, 37, 0.2); }
.grid-item.r-gem { background: rgba(27, 162, 155, 0.15); }
.grid-note { position: absolute; left: 1px; bottom: 1px; padding: 0 3px; color: #fff; background: rgba(0, 0, 0, 0.75); font-size: 10px; line-height: 13px; pointer-events: none; }

.equip { position: relative; margin-bottom: 10px; background: radial-gradient(ellipse at 50% 40%, rgba(60, 70, 90, 0.25), transparent 70%); }
.slot { position: absolute; display: flex; align-items: center; justify-content: center; border: 1px solid #3d3a33; background: rgba(8, 10, 14, 0.9); box-shadow: inset 0 0 12px #000; }
.slot-label { color: #3b3830; font-family: var(--font-caps); font-size: 13px; text-align: center; pointer-events: none; }
.grid-item.equipped { z-index: 1; }

.hover-popup { position: fixed; z-index: 800; pointer-events: none; box-shadow: 0 6px 24px #000; }
.drag-ghost { position: fixed; z-index: 850; pointer-events: none; opacity: 0.85; }

.sales { width: 520px; }
.sales-table { width: 100%; border-spacing: 8px 3px; color: var(--text); text-align: left; }
.sales-table .num { text-align: right; white-space: nowrap; }
.sales-table .dim { color: #777; }
</style>
