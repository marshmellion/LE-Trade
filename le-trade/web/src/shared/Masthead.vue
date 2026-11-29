<script setup lang="ts">
// Page header: the LE.trade wordmark, and in the top-left corner the status bar
// (Profile; on the trade page the league day the market is on and the divine rate).
import { computed } from 'vue'
import LoginDialog from './LoginDialog.vue'
import { chooseProfile, requireProfile, session } from './session'

const props = defineProps<{ page: 'trade' | 'inventory' | 'wealth' }>()
const emit = defineEmits<{ showSales: [] }>()

/** The league day shown: the day the market is on now (whole days, as the game counts them). */
const leagueDay = computed(() => Math.max(1, Math.floor(session.state?.day ?? Number(session.state?.phase.leagueDay ?? 1))))

void props
</script>

<template>
  <header class="masthead">
    <div class="status-bar">
      <div class="status-row">
        <template v-if="session.profile">
          <span>Logged in as <a href="#" class="status-profile" :title="session.fromGame ? 'Your character in game on this computer' : 'Change profile'" @click.prevent="chooseProfile()">{{ session.profile }}</a><span v-if="session.fromGame" class="status-game"> (in game)</span></span>
        </template>
        <a v-else href="#" @click.prevent="requireProfile()">{{ session.auth ? 'Log in' : 'Choose profile' }}</a>
      </div>
      <div class="status-row status-row-small">
        <template v-if="page === 'trade' && session.state">
          <span title="The day of the league the market is on now (in game: /letrade day <n> moves it)">League day: <b class="status-day">{{ leagueDay }}</b></span>
          <span>1 Divine = {{ Math.round(session.state.rates.divine ?? 0) }}c</span>
        </template>
        <template v-if="page === 'wealth'">
          <a href="/trade">Back to Trade</a>
          <span v-if="session.state">1 Divine = {{ Math.round(session.state.rates.divine ?? 0) }}c</span>
        </template>
        <template v-if="page === 'inventory'">
          <a href="/trade">Back to Trade</a>
          <a href="#" @click.prevent="emit('showSales')">Sales ({{ session.data?.sales.length ?? 0 }})</a>
        </template>
      </div>
    </div>
    <a class="wordmark" href="/trade" title="LE.trade">
      <span class="wordmark-crest" aria-hidden="true" />
      <span class="wordmark-title">LE<span class="wordmark-dot">.</span>trade</span>
      <span class="wordmark-sub">Market of LocalExile</span>
    </a>
    <LoginDialog v-if="session.loginOpen" />
  </header>
</template>

<style>
.masthead { position: relative; height: 168px; display: flex; align-items: center; justify-content: center; }
.masthead::before {
  /* horizon glow behind the wordmark */
  content: ''; position: absolute; left: 10%; right: 10%; top: 20px; height: 140px; pointer-events: none;
  background: radial-gradient(ellipse at 50% 55%, rgba(200, 166, 90, 0.16), transparent 65%);
}
.status-bar {
  position: absolute; left: 0; top: 0; z-index: 2; padding: 4px 14px 6px; min-width: 300px;
  background: linear-gradient(90deg, rgba(0, 0, 0, 0.85), rgba(0, 0, 0, 0.55) 80%, transparent);
  font-size: 12px; color: #8b7a5e;
}
.status-row { display: flex; gap: 14px; align-items: center; min-height: 18px; }
.status-row-small { font-family: var(--font-caps); font-size: 14px; }
.status-row a { color: #4aa3df; }
.status-profile { font-weight: bold; }
.status-game { color: #4dc64d; }
.status-day { color: var(--text-light); font-weight: normal; }

.wordmark { position: relative; display: flex; flex-direction: column; align-items: center; text-decoration: none !important; }
.wordmark-crest {
  width: 30px; height: 30px; margin-bottom: 4px; transform: rotate(45deg);
  border: 2px solid var(--gold); box-shadow: 0 0 12px rgba(200, 166, 90, 0.5), inset 0 0 0 5px #000, inset 0 0 0 7px rgba(200, 166, 90, 0.6);
}
.wordmark-title {
  font: 800 64px/1 var(--font-title); letter-spacing: 0.04em;
  background: linear-gradient(180deg, #fff3cf 0%, #e9cf9f 35%, #b48a3c 65%, #6f4f1c 100%);
  -webkit-background-clip: text; background-clip: text; color: transparent;
  filter: drop-shadow(0 2px 0 #000) drop-shadow(0 0 10px rgba(0, 0, 0, 0.9));
}
.wordmark-dot { color: transparent; }
.wordmark-sub { margin-top: 4px; font: 600 15px var(--font-title); letter-spacing: 0.35em; color: #a38d6d; text-transform: uppercase; }
</style>
