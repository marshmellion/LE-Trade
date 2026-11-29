<script setup lang="ts">
// The trade page. Paths: /trade/search/<league>[/<search>], /trade/history, /trade/settings, /trade/about.
import { computed, onMounted, ref } from 'vue'
import Masthead from '../shared/Masthead.vue'
import NavTabs from '../shared/NavTabs.vue'
import ChatDock from '../shared/ChatDock.vue'
import Toasts from '../shared/Toasts.vue'
import { startPolling } from '../shared/session'
import ResultList from './ResultList.vue'
import SearchPanel from './SearchPanel.vue'
import SidePanels from './SidePanels.vue'
import MarketNews from './MarketNews.vue'
import { runSearch } from './run'
import { applyQuery, clearSearch, data, decodeSearch, loadData, results, search } from './store'

type Tab = 'search' | 'history' | 'settings' | 'about'
const tab = ref<Tab>('search')
const loadError = ref('')
const searchHref = computed(() => `/trade/search/${encodeURIComponent(search.league)}`)

/** Reads the address bar: which tab, which league, which search. */
async function route() {
  const parts = location.pathname.split('/').filter(Boolean) // ['trade', 'search', league, code]
  const t = parts[1] as Tab | undefined
  tab.value = t === 'history' || t === 'settings' || t === 'about' ? t : 'search'
  if (tab.value !== 'search') return
  if (parts[2]) { const l = decodeURIComponent(parts[2]); if (search.leagues.includes(l)) search.league = l }
  if (parts[3]) {
    const body = await decodeSearch(parts[3])
    if (body) { applyQuery(body); await runSearch({ push: false }) }
    else loadError.value = 'This search link is invalid or has expired.'
  } else {
    clearSearch()
    results.searched = false
    results.items = []
  }
}

function setTab(t: string) {
  if (t === 'search') {
    tab.value = 'search'
    // back to the current search (if any) without reloading it
    if (!location.pathname.startsWith('/trade/search/')) history.pushState(null, '', searchHref.value)
    return
  }
  tab.value = t as Tab
  history.pushState(null, '', `/trade/${t}`)
}

function openFromHistory(path: string) {
  history.pushState(null, '', path)
  void route()
}


onMounted(async () => {
  startPolling()
  try { await loadData() } catch (e) { loadError.value = `Could not load trade data: ${(e as Error).message}`; return }
  await route()
  window.addEventListener('popstate', () => { loadError.value = ''; void route() })
})
</script>

<template>
  <div class="page">
    <Masthead page="trade" />
    <NavTabs :active="tab" :search-href="searchHref" @tab="setTab" />
    <MarketNews />
    <main class="trade-main">
      <div v-if="loadError" class="load-error">{{ loadError }}</div>
      <template v-if="data.ready">
        <SearchPanel v-show="tab === 'search'" />
        <SidePanels v-if="tab !== 'search'" :tab="tab" @open="openFromHistory" />
        <ResultList v-show="tab === 'search'" />
      </template>
      <div v-else-if="!loadError" class="loading">Loading…</div>
    </main>
    <footer class="page-footer">LE.trade · local market for LocalExile</footer>
    <ChatDock />
    <Toasts />
  </div>
</template>

<style>
.trade-main { min-height: 400px; background: rgba(0, 0, 0, 0.55); }
.load-error { padding: 10px; text-align: center; color: #e05555; background: rgba(80, 0, 0, 0.4); }
.loading { padding: 40px; text-align: center; color: #777; font-family: var(--font-caps); font-size: 18px; }
</style>
