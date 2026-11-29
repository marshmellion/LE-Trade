<script setup lang="ts">
// One listing: the item's picture (left), its tooltip (middle), price, seller and Buy (right).
import { computed, ref } from 'vue'
import type { SortOf, TradeResult } from '../shared/api'
import Icon from '../shared/Icon.vue'
import ItemIcon from '../shared/ItemIcon.vue'
import ItemPopup from '../shared/ItemPopup.vue'
import PriceChart from '../shared/PriceChart.vue'
import { openDm } from '../shared/chat'
import { ago, session, toast } from '../shared/session'
import { itemText } from './itemText'
import { buy, refreshListing, searchSimilar, sortBy, travel } from './run'
import { data, ignored, results, search, settings, statOfLine } from './store'

const props = defineProps<{ r: TradeResult }>()

const price = computed(() => props.r.listing.price)
const currency = computed(() => data.currencies.find(c => c.id === price.value.currency))
const status = computed(() => {
  const o = props.r.listing.account.online
  return !o ? 'offline' : o.status === 'afk' ? 'afk' : 'online'
})
const own = computed(() => !!session.profile && props.r.le?.seller === session.profile)
const bought = computed(() => !!results.bought[props.r.id])
/** Reserved by a Travel to Hideout: 'mine' (this profile or its character travelled), 'other', or none. */
const reserved = computed(() => {
  const r = results.reserved[props.r.id] ?? props.r.le?.reserved
  if (!r || Date.parse(r.until) <= Date.now()) return null
  const me = session.profile?.toLowerCase()
  return me && (r.by.toLowerCase() === me || results.reserved[props.r.id]) ? 'mine' : 'other'
})
const chart = ref(false)
const priceLabel = computed(() => (price.value.type === '~b/o' ? 'Asking Price:' : 'Exact Price:'))
const priceSort = computed(() => search.sort.price ?? null)

const PROP_FILTER: Record<number, string> = { 6: 'quality', 9: 'pdps', 10: 'edps', 12: 'crit', 13: 'aps', 15: 'block', 16: 'ar', 17: 'ev', 18: 'es', 54: 'ward' }

function sortMod(section: string, line: string) {
  const s = statOfLine(section, line)
  if (!s) { toast('No trade stat found for this line', 'info'); return }
  sortBy(`stat.${s.id}`)
}
function sortProp(type: number) { if (PROP_FILTER[type]) sortBy(PROP_FILTER[type]) }

/** Marks the tooltip line the results are sorted by (a stat or a property), with the direction. */
const sortOf = computed<SortOf | undefined>(() => {
  const [key, dir] = Object.entries(search.sort)[0] ?? []
  if (!key || key === 'price' || !dir) return undefined
  if (key.startsWith('stat.')) {
    const id = key.slice(5)
    return line => ('text' in line && statOfLine(line.section, line.text)?.id === id ? dir : null)
  }
  return line => ('prop' in line && PROP_FILTER[line.prop] === key ? dir : null)
})

async function copy() {
  try { await navigator.clipboard.writeText(itemText(props.r.item)); toast('Item copied to clipboard', 'info') } catch { toast('Clipboard not available', 'error') }
}
function ignore() {
  const a = props.r.listing.account.name
  if (!ignored.accounts.includes(a)) ignored.accounts.push(a)
  toast(`${a} is ignored. Undo in Settings.`, 'info')
}
</script>

<template>
  <div class="rr" :class="{ 'rr-bought': bought }" :data-id="r.id">
    <div class="rr-left" :class="{ 'show-sockets': settings.showSockets }">
      <div class="rr-tools">
        <button type="button" class="icon-btn" title="Refresh this listing" @click="refreshListing(r.id)"><Icon name="refresh" /></button>
        <button type="button" class="icon-btn" title="Copy item text" @click="copy"><Icon name="copy" /></button>
        <button type="button" class="icon-btn" title="Search for similar items" @click="searchSimilar(r)"><Icon name="target" /></button>
        <button v-if="r.le?.historyKey" type="button" class="icon-btn" title="Price history" @click="chart = true"><Icon name="chart" /></button>
      </div>
      <ItemIcon :item="r.item" />
    </div>
    <div class="rr-middle">
      <ItemPopup :item="r.item" sortable :sort-of="sortOf" @sort-mod="sortMod" @sort-prop="sortProp" />
    </div>
    <div class="rr-right">
      <div class="rr-price" :class="{ 'rr-sorted': priceSort }" title="Sort by price" @click="sortBy('price')">
        <div class="rr-price-label">{{ priceLabel }}
          <span v-if="priceSort" class="rr-sort-dir">{{ priceSort === 'asc' ? '▲' : '▼' }}</span>
        </div>
        <div class="rr-price-value">
          <span class="rr-amount">{{ price.amount }}</span><span class="rr-times">×</span>
          <img v-if="currency?.image" :src="currency.image" :alt="currency.text" class="rr-currency-img">
          <span class="rr-currency">{{ currency?.text ?? price.currency }}</span>
        </div>
      </div>
      <div class="rr-info">
        <span class="rr-account" :title="'Character: ' + r.listing.account.lastCharacterName">{{ r.listing.account.name }}</span>
        <small>listed {{ ago(r.listing.indexed) }}</small>
        <div v-if="r.le?.farmer" class="rr-farmer" title="What this seller does in the league">{{ r.le.farmer }}</div>
        <div v-if="r.le?.special" class="rr-special" title="A rare find">{{ r.le.special }}</div>
      </div>
      <div class="rr-btns">
        <span class="rr-status" :class="'rr-status-' + status">{{ status === 'afk' ? 'AFK' : status === 'online' ? 'Online' : 'Offline' }}</span>
        <span v-if="own" class="rr-own">Your listing</span>
        <span v-else-if="reserved" class="rr-reserved" :title="reserved === 'mine' ? 'Held for you until you buy it or leave the hideout' : 'Another player travelled to this item: only they can buy it for now'">{{ reserved === 'mine' ? 'Reserved for you' : 'Reserved' }}</span>
        <span v-else-if="session.state?.game && r.le?.notInGame" class="rr-reserved" :title="r.item.frameType === 4 ? 'Gems cannot be delivered to the game yet. Buying them in game comes in a later LE.trade version' : 'Heist trinkets are not tested in the game yet. Buying them in game comes in a later LE.trade version'">Not buyable in game yet</span>
        <button v-else-if="session.state?.game" type="button" class="btn btn-small" :disabled="reserved === 'other'" title="Go to the seller's hideout in game and buy it from Faustus (Purchase Items)" @click="travel(r)">Travel to Hideout</button>
        <button v-else type="button" class="btn btn-small" :disabled="bought" title="Buy instantly" @click="buy(r)">
          {{ bought ? (session.state?.game ? 'Delivered' : 'Bought') : 'Buy' }}
        </button>
        <button v-if="!own && r.le?.player && r.le?.seller" type="button" class="btn btn-small" :title="`Message ${r.le.seller} in the market chat`" @click="openDm(r.le.seller)">Message</button>
        <button v-if="!own" type="button" class="btn btn-small rr-ignore" @click="ignore">Ignore Player</button>
      </div>
    </div>
    <PriceChart v-if="chart && r.le?.historyKey" :history-key="r.le.historyKey" :fair="r.le.fairValueChaos" @close="chart = false" />
  </div>
</template>

<style>
.rr { display: grid; grid-template-columns: 25% 50% 25%; padding: 8px 0; background: var(--row-a); }
.rr:nth-child(even) { background: var(--row-b); }
.rr-bought { opacity: 0.4; }
.rr-left { position: relative; display: flex; align-items: center; justify-content: center; padding: 0 5px; }
.rr-tools { position: absolute; left: 6px; top: 0; display: flex; flex-direction: column; opacity: 0; transition: opacity 0.1s; }
.rr:hover .rr-tools { opacity: 1; }
.rr-left .item-icon { background: radial-gradient(rgba(0, 0, 0, 0.6), rgba(0, 0, 0, 0.3) 33%, transparent 70%); }
.rr-middle { padding: 0 5px; }
.rr-right { display: flex; flex-direction: column; justify-content: center; gap: 10px; padding: 0 15px; }
.rr-price {
  padding: 8px 6px; text-align: center; cursor: pointer; font-family: var(--font-caps); font-size: 17px; line-height: 21px;
  background: rgba(30, 30, 30, 0.75); border: 1px solid #2a2a2a;
}
.rr-price:hover { border-color: #4a4232; }
.rr-price-label { color: var(--text); }
.rr-sort-dir { font-size: 11px; color: var(--text-light); }
.rr-price-value { display: flex; align-items: center; justify-content: center; gap: 3px; color: var(--c-currency); }
.rr-amount { color: #fff; }
.rr-times { color: var(--text); }
.rr-currency-img { width: 32px; height: 32px; margin: -6px 0; }
.rr-info { text-align: center; }
.rr-account { color: var(--text-light); font-weight: bold; }
.rr-info small { margin-left: 4px; color: #fff2c7; font-size: 11px; }
.rr-btns { display: flex; align-items: center; gap: 4px; }
.rr-status { padding: 2px 6px 3px; color: var(--text-bright); font-size: 10px; font-weight: bold; line-height: 16px; border: 1px solid; }
.rr-status-online { background: #309630; border-color: #4dc64d; }
.rr-status-afk { background: #a07a0a; border-color: #d8aa26; }
.rr-status-offline { background: #8a2020; border-color: #c44; }
.rr-farmer { color: #c8a85c; font-size: 11px; font-style: italic; }
.rr-special { color: #e06ad8; font-size: 11px; font-weight: bold; }
.rr-own { color: var(--text-light); font-style: italic; }
.rr-reserved { color: var(--text-light); font-style: italic; }
.rr-ignore { margin-left: auto; }
</style>
