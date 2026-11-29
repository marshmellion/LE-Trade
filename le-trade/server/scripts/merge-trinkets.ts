// Adds the Heist trinket base (Thief's Trinket), its mod pool, mods and their stat descriptions to server/src/data/items
// from a fresh import-items run, and nothing else: the committed item data carries later fixes (import-affixes, unique
// corrections) a full re-import would undo.
// Usage: LE_IMPORT_OUT=<tmp> npm run import:items -w server -- <crafter.jsonl> "<LocalExile>\data"
//        npm run merge:trinkets -w server -- <tmp>
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const [fresh] = process.argv.slice(2)
if (!fresh) { console.error('usage: merge-trinkets <folder of a fresh import-items run>'); process.exit(1) }
const OUT = join(here, '..', 'src', 'data', 'items')
type Row = Record<string, any>
const read = (dir: string, f: string) => JSON.parse(readFileSync(join(dir, f), 'utf8'))
const write = (f: string, v: unknown) => writeFileSync(join(OUT, f), JSON.stringify(v))

const nb: Row[] = read(fresh, 'bases.json'), np: Record<string, Row[]> = read(fresh, 'pools.json')
const nm = new Map((read(fresh, 'mods.json') as Row[]).map(m => [m.id, m])), nd: Row[] = read(fresh, 'descs.json')
const bases: Row[] = read(OUT, 'bases.json'), pools: Record<string, Row[]> = read(OUT, 'pools.json')
const mods: Row[] = read(OUT, 'mods.json'), descs: Row[] = read(OUT, 'descs.json')

const trinkets = nb.filter(b => b.category === 'accessory.trinket')
if (!trinkets.length) { console.error('no trinket base in the fresh run'); process.exit(1) }
const descKey = new Map(descs.map((d, i) => [JSON.stringify(d), i]))
const descOf = (i: number) => {
  const k = JSON.stringify(nd[i])
  if (!descKey.has(k)) { descs.push(nd[i]); descKey.set(k, descs.length - 1) }
  return descKey.get(k)!
}
const have = new Map(mods.map((m, i) => [m.id, i]))
let added = 0
for (const b of trinkets) {
  const i = bases.findIndex(x => x.id === b.id)
  if (i >= 0) bases[i] = b; else bases.push(b)
  pools[b.pool] = np[b.pool]
  for (const e of np[b.pool]) {
    const m = nm.get(e.mod)!
    const out = { ...m, lines: m.lines.map((l: Row) => ({ ...l, desc: descOf(l.desc) })) }
    if (have.has(m.id)) mods[have.get(m.id)!] = out; else { mods.push(out); have.set(m.id, mods.length - 1); added++ }
  }
}
write('bases.json', bases); write('pools.json', pools); write('mods.json', mods); write('descs.json', descs)
console.log(`trinkets: ${trinkets.map(b => b.name).join(', ')}; pool ${trinkets.map(b => np[b.pool].length).join('/')} mods, ${added} new mods, descs ${descs.length}`)
