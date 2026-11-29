<script setup lang="ts">
// Net worth over time: the recorded points (server/src/domain/wealth.ts) as a line over a soft area, in divines or chaos,
// with the session's start marked. The current worth is the last point, so the line always ends at "now".
import { computed } from 'vue'
import type { WealthPoint } from '../shared/api'

const props = defineProps<{ points: WealthPoint[]; now: number; total: number; divine: number; unit: 'divine' | 'chaos'; hours: number; sessionAt?: number | null }>()

const W = 760, H = 230, PAD = { l: 56, r: 12, t: 12, b: 26 }
const chart = computed(() => {
  const per = props.unit === 'divine' ? Math.max(1, props.divine) : 1
  const pts = [...props.points, { t: props.now, total: props.total }].map(p => ({ t: p.t, v: p.total / per }))
  if (pts.length < 2) return null
  const t0 = props.hours > 0 ? props.now - props.hours * 3_600_000 : pts[0].t
  const t1 = props.now
  const vs = pts.map(p => p.v)
  let lo = Math.min(...vs), hi = Math.max(...vs)
  if (hi - lo < hi * 0.02 || hi === lo) { const m = Math.max(1, hi * 0.05); lo -= m; hi += m }
  lo = Math.max(0, lo - (hi - lo) * 0.08); hi += (hi - lo) * 0.08
  const x = (t: number) => PAD.l + (W - PAD.l - PAD.r) * Math.max(0, t - t0) / Math.max(1, t1 - t0)
  const y = (v: number) => PAD.t + (H - PAD.t - PAD.b) * (1 - (v - lo) / (hi - lo))
  const shown = pts.filter(p => p.t >= t0)
  const first = pts.filter(p => p.t < t0).pop()
  const line = [...(first ? [{ t: t0, v: first.v }] : []), ...shown]
  const d = line.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ')
  const area = `${d} L${x(line[line.length - 1].t).toFixed(1)},${H - PAD.b} L${x(line[0].t).toFixed(1)},${H - PAD.b} Z`
  const ticks = [0, 0.5, 1].map(f => { const v = lo + (hi - lo) * f; return { y: y(v), label: fmt(v) } })
  const span = t1 - t0
  const times = [0, 0.25, 0.5, 0.75, 1].map(f => { const t = t0 + span * f; return { x: x(t), label: when(t, span) } })
  const s = props.sessionAt && props.sessionAt >= t0 ? x(props.sessionAt) : null
  return { d, area, ticks, times, dots: shown.map(p => ({ x: x(p.t), y: y(p.v), p })), sessionX: s }
})
function fmt(v: number) { return props.unit === 'divine' ? (v >= 100 ? Math.round(v).toString() : v.toFixed(1)) : Math.round(v).toLocaleString() }
function when(t: number, span: number) {
  const d = new Date(t)
  return span > 2 * 86_400_000 ? d.toLocaleDateString([], { month: 'short', day: 'numeric' }) : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
const unitLabel = computed(() => (props.unit === 'divine' ? 'div' : 'c'))
</script>

<template>
  <div v-if="!chart" class="wc-empty">Not enough history yet. LE.trade records the worth every minute it changes, and at least every 15 minutes.</div>
  <svg v-else :viewBox="`0 0 ${W} ${H}`" class="wc-svg" role="img" aria-label="Net worth over time">
    <defs>
      <linearGradient id="wc-fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#c8a65a" stop-opacity="0.35" />
        <stop offset="1" stop-color="#c8a65a" stop-opacity="0.02" />
      </linearGradient>
    </defs>
    <g v-for="t in chart.ticks" :key="t.y">
      <line :x1="PAD.l" :x2="W - PAD.r" :y1="t.y" :y2="t.y" class="wc-grid" />
      <text :x="PAD.l - 6" :y="t.y + 4" class="wc-tick wc-tick-y">{{ t.label }} {{ unitLabel }}</text>
    </g>
    <text v-for="t in chart.times" :key="t.x" :x="t.x" :y="H - 8" class="wc-tick wc-tick-x">{{ t.label }}</text>
    <path :d="chart.area" fill="url(#wc-fill)" />
    <path :d="chart.d" class="wc-line" />
    <g v-if="chart.sessionX !== null">
      <line :x1="chart.sessionX" :x2="chart.sessionX" :y1="PAD.t" :y2="H - PAD.b" class="wc-session" />
      <text :x="chart.sessionX + 4" :y="PAD.t + 10" class="wc-tick">session</text>
    </g>
    <circle v-for="d in chart.dots" :key="d.p.t" :cx="d.x" :cy="d.y" r="2.2" class="wc-dot">
      <title>{{ new Date(d.p.t).toLocaleString() }}: {{ fmt(d.p.v) }} {{ unitLabel }}</title>
    </circle>
  </svg>
</template>

<style>
.wc-svg { display: block; width: 100%; height: auto; }
.wc-grid { stroke: #2a251c; }
.wc-tick { fill: #7f735e; font-size: 10px; }
.wc-tick-y { text-anchor: end; }
.wc-tick-x { text-anchor: middle; }
.wc-line { fill: none; stroke: #e9cf9f; stroke-width: 2; }
.wc-dot { fill: #e9cf9f; }
.wc-session { stroke: #4aa3df; stroke-dasharray: 4 4; }
.wc-empty { padding: 50px 20px; text-align: center; color: #6e6352; font-family: var(--font-caps); font-size: 16px; }
</style>
