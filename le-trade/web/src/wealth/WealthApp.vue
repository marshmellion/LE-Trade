<script setup lang="ts">
// The Wealth page (/account/wealth?profile=<name>): the net worth of what the player owns, live from the game's stash
// (le-trade-bridge's stash snapshot) or, without the game, from the simulated Profile. Priced as LE.trade prices
// everything: currency and stackables at Faustus's exchange for the league day, equipment and gems at Fair Value.
// Header card (worth, session, per hour), history chart, tabs (tick to leave one out), items by category, unpriced items.
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { startWealthSession, stopWealthSession, wealthHistory, wealthReport, type ApiItem, type WealthPoint, type WealthReport, type WealthRow } from '../shared/api'
import ItemPopup from '../shared/ItemPopup.vue'
import Masthead from '../shared/Masthead.vue'
import NavTabs from '../shared/NavTabs.vue'
import ChatDock from '../shared/ChatDock.vue'
import Toasts from '../shared/Toasts.vue'
import { ago, requireProfile, session, startPolling, toast } from '../shared/session'
import WealthChart from './WealthChart.vue'

const REPORT_MS = 5000, HISTORY_MS = 60_000
const report = ref<WealthReport | null>(null)
const points = ref<WealthPoint[]>([])
const loading = ref(false)
const error = ref('')

// Per-viewer choices, remembered in this browser only.
const PREFS = 'le.wealth.prefs'
interface Prefs { hours: number; unit: 'auto' | 'divine' | 'chaos'; min: number; hidden: Record<string, string[]>; showUnpriced: boolean }
function readPrefs(): Prefs {
  const d: Prefs = { hours: 24, unit: 'auto', min: 0, hidden: {}, showUnpriced: false }
  try { return { ...d, ...(JSON.parse(localStorage.getItem(PREFS) || '{}') as Partial<Prefs>) } } catch { return d }
}
const prefs = reactive(readPrefs())
function savePrefs() { try { localStorage.setItem(PREFS, JSON.stringify(prefs)) } catch { /* private mode */ } }
const search = ref('')
const collapsed = reactive(new Set<string>())

// ---------- loading ----------
async function load() {
  if (!session.profile) return
  loading.value = true
  try { report.value = await wealthReport(session.profile); error.value = '' } catch (e) { error.value = (e as Error).message } finally { loading.value = false }
}
async function loadHistory() {
  if (!session.profile) return
  try { points.value = (await wealthHistory(session.profile, prefs.hours)).points } catch { /* next round */ }
}
function range(h: number) { prefs.hours = h; savePrefs(); void loadHistory() }

// ---------- tabs left out ----------
const hiddenTabs = computed(() => new Set(report.value ? prefs.hidden[report.value.owner] ?? [] : []))
function toggleTab(id: string) {
  const owner = report.value?.owner
  if (!owner) return
  const now = new Set(prefs.hidden[owner] ?? [])
  if (now.has(id)) now.delete(id); else now.add(id)
  prefs.hidden[owner] = [...now]
  savePrefs()
}
const allTabsShown = computed(() => hiddenTabs.value.size === 0)

/** A row counted over the tabs that are shown only. */
function shownQty(r: WealthRow) { return Object.entries(r.byTab).reduce((s, [t, n]) => s + (hiddenTabs.value.has(t) ? 0 : n), 0) }
const shownRows = computed(() => (report.value?.rows ?? []).map(r => { const qty = shownQty(r); return { ...r, qty, total: qty * r.each } }).filter(r => r.qty > 0))
const shownTotal = computed(() => shownRows.value.reduce((s, r) => s + r.total, 0))
const tabTotal = computed(() => (report.value?.tabs ?? []).reduce((s, t) => s + (hiddenTabs.value.has(t.id) ? 0 : t.value), 0))

// ---------- items table ----------
const visibleRows = computed(() => {
  const q = search.value.trim().toLowerCase()
  return shownRows.value.filter(r => r.total >= prefs.min && (!q || r.name.toLowerCase().includes(q)))
})
const groups = computed(() => {
  const order = (report.value?.categories ?? []).map(c => c.name)
  const by = new Map<string, typeof visibleRows.value>()
  for (const r of visibleRows.value) { const g = by.get(r.category) ?? []; g.push(r); by.set(r.category, g) }
  return [...by].map(([name, rows]) => ({ name, rows: rows.sort((a, b) => b.total - a.total), total: rows.reduce((s, r) => s + r.total, 0) }))
    .sort((a, b) => (order.indexOf(a.name) + 1 || 99) - (order.indexOf(b.name) + 1 || 99))
})
const hiddenByMin = computed(() => shownRows.value.length - visibleRows.value.length)
const tabName = computed(() => new Map((report.value?.tabs ?? []).map(t => [t.id, t.name])))

// ---------- numbers ----------
const divine = computed(() => Math.max(1, report.value?.divine ?? 1))
/** Divines from 1 div up (auto), chaos below; or always one of them. */
function money(chaos: number, digits = 1): string {
  if (Math.abs(chaos) < 0.5) chaos = 0 // no "-0c"
  const unit = prefs.unit === 'auto' ? (Math.abs(chaos) >= divine.value ? 'divine' : 'chaos') : prefs.unit
  if (unit === 'divine') return `${(chaos / divine.value).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })} div`
  return `${Math.round(chaos).toLocaleString()}c`
}
const each = (chaos: number) => (chaos >= divine.value ? money(chaos, 2) : chaos >= 10 ? `${Math.round(chaos)}c` : `${chaos.toFixed(chaos < 1 ? 3 : 1)}c`)
const chartUnit = computed<'divine' | 'chaos'>(() => (prefs.unit === 'chaos' ? 'chaos' : prefs.unit === 'divine' ? 'divine' : (report.value?.total ?? 0) >= divine.value * 2 ? 'divine' : 'chaos'))

// ---------- session ----------
const now = ref(Date.now())
const sessionGain = computed(() => (report.value?.session ? report.value.total - report.value.session.total : 0))
const sessionHours = computed(() => (report.value?.session ? Math.max(1 / 60, (now.value - report.value.session.at) / 3_600_000) : 0))
const perHour = computed(() => (report.value?.session ? sessionGain.value / sessionHours.value : 0))
const sessionLength = computed(() => {
  const m = Math.round(sessionHours.value * 60)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`
})
async function startSession() {
  try { await startWealthSession(session.profile); toast('Session started: gains are counted from now'); await load() } catch (e) { toast((e as Error).message, 'error') }
}
async function stopSession() {
  try { await stopWealthSession(session.profile); await load() } catch (e) { toast((e as Error).message, 'error') }
}
/** Change over the chart's range: from its first point to now. */
const rangeChange = computed(() => {
  if (points.value.length < 2 || !report.value) return null
  const d = report.value.total - points.value[0].total
  return Math.abs(d) >= 0.5 ? d : null
})
/** "DivinationCardStash" -> "Divination Card". */
const typeLabel = (t: string) => t.replace(/Stash$/, '').replace(/([a-z])([A-Z])/g, '$1 $2')

// ---------- hover tooltip ----------
const hover = reactive({ item: null as ApiItem | null, x: 0, y: 0 })
const popup = ref<HTMLElement>()
function enter(r: WealthRow, e: MouseEvent) { if (r.item) { hover.item = r.item; hover.x = e.clientX; hover.y = e.clientY } }
function move(e: MouseEvent) { if (hover.item) { hover.x = e.clientX; hover.y = e.clientY } }
const popupStyle = computed(() => {
  const w = 420, gap = 18
  const left = hover.x + gap + w > window.innerWidth ? Math.max(4, hover.x - gap - w) : hover.x + gap
  const top = Math.max(4, Math.min(hover.y - 40, window.innerHeight - (popup.value?.offsetHeight ?? 300) - 4))
  return { left: left + 'px', top: top + 'px', width: w + 'px' }
})

const RARITY_CLASS: Record<string, string> = { unique: 'c-unique', rare: 'c-rare', magic: 'c-magic', gem: 'c-gem', currency: 'c-currency', normal: 'c-normal' }
const tabColour = (c?: { r: number; g: number; b: number } | null) => (c ? `rgb(${c.r},${c.g},${c.b})` : '#6b4a2a')
const share = (v: number) => (tabTotal.value > 0 ? Math.round((v / tabTotal.value) * 100) : 0)
/** Phone width: the Tabs column is left out (CSS), so a group row spans one column less. */
const narrow = ref(window.matchMedia('(max-width: 700px)').matches)
window.matchMedia('(max-width: 700px)').addEventListener('change', e => { narrow.value = e.matches })
const RANGES = [{ h: 1, label: '1 h' }, { h: 24, label: '24 h' }, { h: 168, label: '7 days' }, { h: 0, label: 'League' }]

let timers: number[] = []
onMounted(async () => {
  startPolling(10000)
  window.addEventListener('mousemove', move)
  // Auto login (the character in game on this computer), else sign in / give a name.
  if (!(await requireProfile())) { location.href = '/trade'; return }
  history.replaceState(null, '', `/account/wealth?profile=${encodeURIComponent(session.profile)}`)
  await Promise.all([load(), loadHistory()])
  timers = [
    window.setInterval(() => { now.value = Date.now(); void load() }, REPORT_MS),
    window.setInterval(() => void loadHistory(), HISTORY_MS),
  ]
})
onBeforeUnmount(() => { timers.forEach(clearInterval); window.removeEventListener('mousemove', move) })

function sideTab(t: string) { location.href = t === 'search' ? '/trade' : `/trade/${t}` }
</script>

<template>
  <div class="page">
    <Masthead page="wealth" />
    <NavTabs active="wealth" search-href="/trade" @tab="sideTab" />
    <main class="wl-main">
      <div v-if="error && !report" class="wl-error">{{ error }}</div>
      <template v-if="report">
        <!-- worth, session, source -->
        <div class="wl-card">
          <div class="char-portrait" aria-hidden="true">{{ session.profile.slice(0, 1).toUpperCase() }}</div>
          <div class="wl-who">
            <div class="char-name">{{ report.character }}</div>
            <div class="char-league">{{ report.league || 'Standard' }} League · day {{ Math.floor(report.day) }}</div>
            <div class="wl-source" :class="report.source">
              <template v-if="report.source === 'game'">Live from the game · updated {{ ago(report.updated) }}</template>
              <template v-else>Simulated profile · in game, the stash shows once the character is online</template>
            </div>
          </div>
          <div class="wl-worth">
            <div class="wl-label">{{ allTabsShown ? 'Net worth' : 'Net worth (shown tabs)' }}</div>
            <div class="wl-big">{{ money(allTabsShown ? report.total : tabTotal, 1) }}</div>
            <div class="wl-small">
              {{ Math.round(allTabsShown ? report.total : tabTotal).toLocaleString() }}c · 1 div = {{ Math.round(report.divine) }}c
              <span v-if="rangeChange !== null" :class="rangeChange >= 0 ? 'wl-up' : 'wl-down'"> · {{ rangeChange >= 0 ? '+' : '' }}{{ money(rangeChange) }} over {{ RANGES.find(r => r.h === prefs.hours)?.label }}</span>
            </div>
          </div>
          <div class="wl-session">
            <div class="wl-label">Session</div>
            <template v-if="report.session">
              <div class="wl-mid" :class="sessionGain >= 0 ? 'wl-up' : 'wl-down'">{{ sessionGain >= 0 ? '+' : '' }}{{ money(sessionGain) }}</div>
              <div class="wl-small">{{ perHour >= 0 ? '+' : '' }}{{ money(perHour) }} / hour · {{ sessionLength }}</div>
              <div class="wl-buttons">
                <button type="button" class="btn btn-small" title="Count from now" @click="startSession">Restart</button>
                <button type="button" class="btn btn-small" @click="stopSession">End</button>
              </div>
            </template>
            <template v-else>
              <div class="wl-small">Count what you earn from now on, and per hour.</div>
              <div class="wl-buttons"><button type="button" class="btn btn-brown" @click="startSession">Start session</button></div>
            </template>
          </div>
          <div v-if="report.gold !== null" class="wl-gold">
            <div class="wl-label">Gold</div>
            <div class="wl-mid wl-gold-n">{{ report.gold.toLocaleString() }}</div>
            <div class="wl-small">not part of the worth</div>
          </div>
        </div>

        <div class="wl-panels">
          <!-- history -->
          <section class="panel wl-history">
            <header class="panel-title">History</header>
            <div class="wl-toolbar">
              <span class="wl-ranges">
                <button v-for="r in RANGES" :key="r.h" type="button" class="btn btn-small" :class="{ 'wl-on': prefs.hours === r.h }" @click="range(r.h)">{{ r.label }}</button>
              </span>
              <span class="wl-ranges">
                <span class="wl-dim">Show in</span>
                <button v-for="u in (['auto', 'chaos', 'divine'] as const)" :key="u" type="button" class="btn btn-small" :class="{ 'wl-on': prefs.unit === u }"
                  @click="prefs.unit = u; savePrefs()">{{ u === 'auto' ? 'Auto' : u === 'chaos' ? 'Chaos' : 'Divine' }}</button>
              </span>
            </div>
            <WealthChart :points="points" :now="now" :total="report.total" :divine="report.divine" :unit="chartUnit" :hours="prefs.hours" :session-at="report.session?.at" />
            <div class="wl-cats">
              <span v-for="c in report.categories" :key="c.name" class="wl-cat"><b>{{ c.name }}</b> {{ money(c.value) }}</span>
            </div>
          </section>

          <!-- tabs -->
          <section class="panel wl-tabs">
            <header class="panel-title">Tabs</header>
            <ul class="wl-tablist">
              <li v-for="t in report.tabs" :key="t.id" :class="{ off: hiddenTabs.has(t.id) }" @click="toggleTab(t.id)">
                <input type="checkbox" :checked="!hiddenTabs.has(t.id)" :aria-label="`Count ${t.name}`" @click.stop="toggleTab(t.id)">
                <span class="wl-swatch" :style="{ background: tabColour(t.colour) }" />
                <span class="wl-tabname">{{ t.name }}<small v-if="t.type">{{ typeLabel(t.type) }}</small></span>
                <span class="wl-tabval">{{ money(t.value) }}</span>
                <span class="wl-bar"><span :style="{ width: (hiddenTabs.has(t.id) ? 0 : share(t.value)) + '%' }" /></span>
                <span class="wl-tabinfo">{{ t.items }} item{{ t.items === 1 ? '' : 's' }}<template v-if="t.unpriced"> · {{ t.unpriced }} unpriced</template></span>
              </li>
              <li v-if="!report.tabs.length" class="wl-dim">No tabs.</li>
            </ul>
            <p class="panel-hint">Untick a tab to leave it out of the worth and the items below. Equipped items are not counted.</p>
          </section>
        </div>

        <!-- items -->
        <section class="panel wl-items">
          <header class="panel-title">Items</header>
          <div class="wl-toolbar">
            <input v-model="search" class="field" type="search" placeholder="Search items" aria-label="Search items">
            <label class="wl-dim">Worth at least
              <input v-model.number="prefs.min" class="field wl-min" type="number" min="0" step="1" @change="savePrefs"> c
            </label>
            <span v-if="hiddenByMin" class="wl-dim">{{ hiddenByMin }} line{{ hiddenByMin === 1 ? '' : 's' }} hidden</span>
            <span class="wl-dim wl-right">{{ money(shownTotal) }} in {{ shownRows.length }} lines</span>
          </div>
          <div class="wl-scroll">
          <table class="wl-table">
            <thead><tr><th class="wl-icon-col" /><th>Item</th><th class="wl-tabcol">Tabs</th><th class="num">Qty</th><th class="num">Each</th><th class="num">Total</th></tr></thead>
            <tbody v-for="g in groups" :key="g.name">
              <tr class="wl-group" @click="collapsed.has(g.name) ? collapsed.delete(g.name) : collapsed.add(g.name)">
                <td :colspan="narrow ? 4 : 5"><span class="wl-caret">{{ collapsed.has(g.name) ? '+' : '-' }}</span> {{ g.name }} <span class="wl-dim">({{ g.rows.length }})</span></td>
                <td class="num">{{ money(g.total) }}</td>
              </tr>
              <template v-if="!collapsed.has(g.name)">
                <tr v-for="r in g.rows" :key="r.key" class="wl-row" @mouseenter="enter(r, $event)" @mouseleave="hover.item = null">
                  <td class="wl-icon-col">
                    <img v-if="r.icon" :src="r.icon" alt="" loading="lazy" class="wl-icon">
                    <span v-else class="wl-icon wl-icon-blank" aria-hidden="true">{{ r.name.slice(0, 1) }}</span>
                  </td>
                  <td :class="RARITY_CLASS[r.rarity] ?? 'c-normal'">{{ r.name }}<span v-if="r.item && r.item.typeLine !== r.name" class="wl-dim"> {{ r.item.typeLine }}</span></td>
                  <td class="wl-dim wl-tabcell wl-tabcol">{{ r.tabs.filter(t => !hiddenTabs.has(t)).map(t => tabName.get(t) ?? t).join(', ') }}</td>
                  <td class="num">{{ r.qty.toLocaleString() }}</td>
                  <td class="num wl-dim">{{ each(r.each) }}</td>
                  <td class="num wl-total">{{ money(r.total) }}</td>
                </tr>
              </template>
            </tbody>
            <tbody v-if="!groups.length"><tr><td colspan="6" class="wl-empty">{{ loading ? 'Loading…' : 'Nothing priced here.' }}</td></tr></tbody>
          </table>
          </div>

          <div v-if="report.unpriced.length" class="wl-unpriced">
            <button type="button" class="btn btn-small" @click="prefs.showUnpriced = !prefs.showUnpriced; savePrefs()">
              {{ prefs.showUnpriced ? 'Hide' : 'Show' }} {{ report.unpriced.length }} unpriced kind{{ report.unpriced.length === 1 ? '' : 's' }}
            </button>
            <span class="wl-dim">Not in the worth: LE.trade has no price for them.</span>
            <table v-if="prefs.showUnpriced" class="wl-table wl-table-small">
              <tr v-for="u in report.unpriced" :key="u.key"><td>{{ u.name }}</td><td class="num">{{ u.qty }}</td><td class="wl-dim">{{ u.tabs.map(t => tabName.get(t) ?? t).join(', ') }}</td><td class="wl-dim">{{ u.reason }}</td></tr>
            </table>
          </div>
        </section>
      </template>
      <div v-else-if="!error" class="wl-error">Loading…</div>
    </main>
    <footer class="page-footer">LE.trade · local market for LocalExile</footer>
    <div v-if="hover.item" ref="popup" class="hover-popup" :style="popupStyle"><ItemPopup :item="hover.item" /></div>
    <ChatDock />
    <Toasts />
  </div>
</template>

<style>
.wl-main { padding: 14px 8px 8px; background: rgba(0, 0, 0, 0.55); }
.wl-error { padding: 60px; text-align: center; color: #6e6352; font-family: var(--font-caps); font-size: 18px; }
.wl-card {
  display: flex; flex-wrap: wrap; align-items: center; gap: 12px 28px; max-width: 1180px; margin: 0 auto 14px; padding: 10px 14px;
  border: 1px solid #3b3428; background: linear-gradient(90deg, rgba(60, 40, 20, 0.55), rgba(0, 0, 0, 0.4));
}
.char-portrait {
  width: 56px; height: 56px; display: flex; align-items: center; justify-content: center;
  color: var(--text-light); font: 800 28px var(--font-title); border: 1px solid var(--brown-border);
  background: radial-gradient(circle at 50% 40%, #4a3518, #120c05 75%);
}
.char-name { color: var(--text-light); font-family: var(--font-caps); font-size: 20px; }
.char-league { color: var(--text); font-family: var(--font-caps); font-size: 15px; }
.wl-who { min-width: 200px; }
.wl-source { font-size: 12px; color: #8b7a5e; }
.wl-source.game::before { content: ''; display: inline-block; width: 7px; height: 7px; margin-right: 5px; border-radius: 50%; background: #4dc64d; box-shadow: 0 0 6px #4dc64d; }
.wl-label { color: #8b7a5e; font-family: var(--font-caps); font-size: 14px; letter-spacing: 0.05em; }
.wl-big {
  font: 800 34px/1.1 var(--font-title);
  background: linear-gradient(180deg, #fff3cf 0%, #e9cf9f 40%, #b48a3c 100%); -webkit-background-clip: text; background-clip: text; color: transparent;
}
.wl-mid { font: 600 22px/1.2 var(--font-title); }
.wl-small { color: #8b7a5e; font-size: 12px; }
.wl-worth { margin-left: auto; }
.wl-worth, .wl-session, .wl-gold { min-width: 160px; }
.wl-gold-n { color: #e8c547; }
.wl-buttons { display: flex; gap: 6px; margin-top: 4px; }
.wl-up { color: #4dc64d; }
.wl-down { color: #e05555; }
.wl-dim { color: #7f735e; }

.wl-panels { display: grid; grid-template-columns: minmax(0, 2fr) minmax(300px, 1fr); gap: 18px; max-width: 1180px; margin: 0 auto 18px; }
@media (max-width: 900px) { .wl-panels { grid-template-columns: minmax(0, 1fr); } }
.panel { padding: 0 12px 12px; border: 1px solid #4a3f2c; background: linear-gradient(180deg, #17130d, #0b0907); box-shadow: inset 0 0 0 3px #000, inset 0 0 0 4px #2c2519, 0 6px 24px rgba(0, 0, 0, 0.7); }
.panel-title {
  margin: 0 -12px 10px; padding: 6px 0; text-align: center; color: var(--text-light); font: 600 20px var(--font-title); letter-spacing: 0.1em;
  background: linear-gradient(180deg, #3a2c16, #1a130a); border-bottom: 1px solid #6b5a3a;
}
.panel-hint { margin: 8px 0 0; color: #6e6352; font-size: 12px; }

.wl-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin-bottom: 8px; }
.wl-ranges { display: flex; align-items: center; gap: 4px; }
.wl-on { border-color: #c8a85c; color: #fff; }
.wl-right { margin-left: auto; }
.wl-min { width: 70px; margin: 0 2px 0 4px; }
.wl-cats { display: flex; flex-wrap: wrap; gap: 4px 14px; margin-top: 8px; font-size: 12px; color: #8b7a5e; }
.wl-cat b { color: var(--text); font-weight: normal; font-family: var(--font-caps); font-size: 14px; }

.wl-tablist { margin: 0; padding: 0; list-style: none; max-height: 330px; overflow-y: auto; }
.wl-tablist li {
  display: grid; grid-template-columns: 16px 10px minmax(0, 1fr) auto; grid-template-areas: 'c s n v' '. . b b' '. . i i';
  align-items: center; gap: 1px 8px; padding: 5px 4px; border-bottom: 1px solid #241f17; cursor: pointer;
}
.wl-tablist li:hover { background: rgba(90, 56, 6, 0.25); }
.wl-tablist li.off { opacity: 0.45; }
.wl-tablist input { grid-area: c; margin: 0; accent-color: #c8a65a; }
.wl-swatch { grid-area: s; width: 10px; height: 10px; border: 1px solid #000; }
.wl-tabname { grid-area: n; overflow: hidden; color: var(--text-light); font-family: var(--font-caps); font-size: 15px; white-space: nowrap; text-overflow: ellipsis; }
.wl-tabname small { margin-left: 6px; color: #7f735e; font-size: 12px; }
.wl-tabval { grid-area: v; color: var(--text-bright); }
.wl-bar { grid-area: b; height: 3px; background: #241f17; }
.wl-bar span { display: block; height: 100%; background: linear-gradient(90deg, #8a5609, #e9cf9f); }
.wl-tabinfo { grid-area: i; color: #6e6352; font-size: 11px; }

.wl-items { max-width: 1180px; margin: 0 auto; }
.wl-table { width: 100%; border-collapse: collapse; }
.wl-table th { padding: 4px 6px; color: #8b7a5e; font: 14px var(--font-caps); text-align: left; border-bottom: 1px solid #4a3f2c; }
.wl-table td { padding: 3px 6px; }
.wl-table .num { text-align: right; white-space: nowrap; }
.wl-group td { padding: 7px 6px 4px; color: var(--text-light); font: 16px var(--font-caps); border-bottom: 1px solid #3b3428; cursor: pointer; background: rgba(58, 44, 22, 0.35); }
.wl-caret { display: inline-block; width: 12px; color: #8b7a5e; }
.wl-row:nth-child(odd) td { background: var(--row-a); }
.wl-row:nth-child(even) td { background: var(--row-b); }
.wl-row:hover td { background: rgba(90, 56, 6, 0.35); }
.wl-icon-col { width: 38px; }
.wl-icon { display: block; width: 30px; height: 30px; object-fit: contain; }
.wl-icon-blank { display: flex; align-items: center; justify-content: center; color: #6e6352; font: 600 14px var(--font-title); border: 1px solid #2c2519; background: #0d0b08; }
.wl-tabcell { max-width: 220px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 12px; }
.wl-total { color: var(--text-bright); }
.wl-empty { padding: 30px; text-align: center; color: #6e6352; font-family: var(--font-caps); font-size: 16px; }
.c-unique { color: var(--c-unique); }
.c-rare { color: var(--c-rare); }
.c-magic { color: var(--c-magic); }
.c-gem { color: var(--c-gem); }
.c-currency { color: var(--c-currency); }
.c-normal { color: var(--c-normal); }
.wl-scroll { overflow-x: auto; }
@media (max-width: 700px) {
  .wl-tabcol { display: none; }
  .wl-worth { margin-left: 0; }
  .wl-table td, .wl-table th { padding: 3px 4px; }
}
.wl-unpriced { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.wl-table-small { font-size: 12px; }
.hover-popup { position: fixed; z-index: 800; pointer-events: none; box-shadow: 0 6px 24px #000; }
</style>
