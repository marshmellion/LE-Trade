// Serves LE.trade's own web UI (le-trade/web, ADR 0004):
// - /trade, /trade/* : the trade search page;  /account/inventory : the inventory page;  /account/wealth : the wealth page
// - production: the built files in web/dist;  development (--web-dev): Vite as middleware, with hot reload
// - /gen/image/* : item and currency icons (game art) from a local mirror. A missing icon is fetched once from the
//   official CDN and stored; with LE_CDN_OFFLINE=1 nothing is fetched. No other third-party file is served.
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, sep } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { CDN_CACHE, WEB_DIR } from '../paths.ts'

const WEB = WEB_DIR
const DIST = join(WEB, 'dist')
const CACHE = CDN_CACHE
const CDN = 'https://web.poecdn.com'

const TYPES: Record<string, string> = {
  js: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
}

const inflight = new Map<string, Promise<Buffer | null>>()

/** An icon from the local mirror; fetched from the CDN and stored the first time it is asked for. */
async function icon(path: string, query: string, log: (m: string) => void): Promise<Buffer | null> {
  if (!path.startsWith('/gen/image/')) return null
  const file = normalize(join(CACHE, path))
  if (!file.startsWith(normalize(CACHE) + sep)) return null
  if (existsSync(file)) return readFile(file)
  if (process.env.LE_CDN_OFFLINE === '1') return null
  let p = inflight.get(file)
  if (!p) {
    p = (async () => {
      const res = await fetch(CDN + path + query)
      if (!res.ok) { log(`icon mirror: ${path} -> ${res.status}`); return null }
      const body = Buffer.from(await res.arrayBuffer())
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, body)
      log(`icon mirror: stored ${path}`)
      return body
    })().finally(() => inflight.delete(file))
    inflight.set(file, p)
  }
  return p
}

/** Pulls item icons into the local mirror in the background, so the inventory shows them without CDN round trips. */
export function prefetchIcons(icons: (string | undefined)[], log: (m: string) => void = () => {}): void {
  for (const i of new Set(icons)) {
    if (!i) continue
    const path = i.replace(/^https?:\/\/[^/]+/, '')
    const q = path.indexOf('?')
    void icon(q >= 0 ? path.slice(0, q) : path, q >= 0 ? path.slice(q) : '', log).catch(() => null)
  }
}

export async function registerWebUi(app: FastifyInstance, opts: { dev: boolean }): Promise<void> {
  let page: (name: 'trade' | 'inventory' | 'wealth', url: string) => Promise<string>

  if (opts.dev) {
    app.log.info('web UI: starting Vite (development)')
    const { createServer } = await import('vite')
    const vue = (await import('@vitejs/plugin-vue')).default
    const middie = (await import('@fastify/middie')).default
    // Inline config (same as web/vite.config.ts): loading the config file would make Vite write a bundled copy
    // next to it, which the server's file watcher takes for a change and restarts on, over and over.
    const vite = await createServer({
      root: WEB, configFile: false, plugins: [vue()], appType: 'custom',
      server: { middlewareMode: true, hmr: { server: app.server } },
    })
    app.log.info('web UI: Vite ready')
    await app.register(middie)
    app.use(vite.middlewares)
    app.addHook('onClose', async () => { await vite.close() })
    page = async (name, url) => vite.transformIndexHtml(url, await readFile(join(WEB, `${name}.html`), 'utf8'))
  } else {
    if (!existsSync(join(DIST, 'trade.html'))) app.log.warn('web UI not built: run "npm run build" in le-trade (or start with "npm run dev")')
    page = async name => readFile(join(DIST, `${name}.html`), 'utf8')
    app.get('/favicon.svg', async (_req, reply) => reply.type('image/svg+xml').header('cache-control', 'public, max-age=86400').send(await readFile(join(DIST, 'favicon.svg'))))
    app.get('/assets/*', async (req, reply) => {
      const rel = (req.params as { '*': string })['*']
      const file = normalize(join(DIST, 'assets', rel))
      if (!file.startsWith(normalize(join(DIST, 'assets')) + sep) || !existsSync(file)) return reply.code(404).send({ error: 'not found' })
      // Built assets carry a content hash in their name.
      return reply.type(TYPES[file.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream')
        .header('cache-control', 'public, max-age=31536000, immutable').send(await readFile(file))
    })
  }

  const send = (name: 'trade' | 'inventory' | 'wealth') => async (req: FastifyRequest, reply: FastifyReply) =>
    reply.type('text/html; charset=utf-8').header('cache-control', 'no-store').send(await page(name, req.url))
  app.get('/trade', send('trade'))
  app.get('/trade/*', send('trade'))
  app.get('/account/inventory', send('inventory'))
  app.get('/account/wealth', send('wealth'))

  app.get('/gen/*', async (req, reply) => {
    const url = req.raw.url ?? ''
    const q = url.indexOf('?')
    const path = decodeURIComponent(q >= 0 ? url.slice(0, q) : url)
    const body = await icon(path, q >= 0 ? url.slice(q) : '', m => req.log.info(m))
    if (!body) return reply.code(404).send({ error: 'not mirrored' })
    // Icon paths carry a content hash: the browser may keep them for good.
    return reply.type(TYPES[path.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream')
      .header('cache-control', 'public, max-age=31536000, immutable').send(body)
  })
}
