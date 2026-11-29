// Sign-in (domain/auth.ts) and auto login (domain/localexile.ts GamePlayers).
//  GET  /api/le/whoami   who this browser is: the account signed in, its Profiles, and the characters in game on this
//                        machine. A character in game here signs the browser in as its account by itself (auto login).
//  POST /api/le/login    { name, password }: account or character name and the LocalExile password
//  POST /api/le/logout
// With sign-in on (game mode, LocalExile's databases found), every request that acts as a Profile must come from a
// browser signed in as its account: /api/le/profiles/:p, /api/le/wealth/:p, /api/le/chat/:p and /character-window/*.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { AuthSessions, profilesOf, type GameAccount, type GameAccounts } from '../domain/auth.ts'
import type { GamePlayers } from '../domain/localexile.ts'

const COOKIE = 'le_session'
/** Login tries per address in a minute. */
const TRIES = 10

function tokenOf(req: FastifyRequest): string | undefined {
  const raw = req.headers.cookie ?? ''
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k === COOKIE) return decodeURIComponent(v.join('='))
  }
  return undefined
}
const setCookie = (reply: FastifyReply, token: string) =>
  reply.header('set-cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AuthSessions.TTL_MS / 1000}`)
const clearCookie = (reply: FastifyReply) => reply.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)

/** The Profile a request acts as, if it is one of those that must be signed in. */
function actingAs(req: FastifyRequest): string | null {
  const path = (req.raw.url ?? '').split('?')[0]
  const m = /^\/api\/le\/(?:profiles|wealth|chat)\/([^/]+)/.exec(path)
  if (m) return decodeURIComponent(m[1])
  if (path.startsWith('/character-window/')) {
    const q = (req.query ?? {}) as Record<string, string | undefined>, b = (req.body ?? {}) as Record<string, string | undefined>
    return q.accountName ?? q.character ?? b.accountName ?? b.character ?? ''
  }
  return null
}

const view = (a: GameAccount | null) => a ? { account: a.name, profiles: [...a.characters.map(c => c.name), a.name], characters: a.characters } : { account: null, profiles: [], characters: [] }

export function registerAuth(app: FastifyInstance, opts: { accounts: GameAccounts | null; sessions: AuthSessions; players: GamePlayers | null }): void {
  const { sessions, players } = opts
  const accounts = opts.accounts?.available() ? opts.accounts : null
  app.log.info(accounts ? 'sign-in: LocalExile accounts (auth.db)' : 'sign-in: off (no LocalExile account database), profiles by name')
  const tries = new Map<string, number[]>()

  /** The signed-in account of a request (with its characters), or null. */
  const signedIn = (req: FastifyRequest): GameAccount | null => {
    if (!accounts) return null
    const name = sessions.account(tokenOf(req))
    return name ? accounts.account(name) : null
  }

  app.addHook('preHandler', async (req, reply) => {
    if (!accounts) return
    const p = actingAs(req)
    if (p === null) return
    const a = signedIn(req)
    if (!a) return reply.code(401).send({ error: 'Log in with your LocalExile account' })
    if (!profilesOf(a).has(p.trim().toLowerCase())) return reply.code(403).send({ error: `${p} is not a character of ${a.name}` })
  })

  app.get('/api/le/whoami', { logLevel: 'warn' }, async (req, reply) => {
    const here = players ? await players.at(req.ip) : []
    let a = signedIn(req)
    // Auto login: a character in game on this machine signs the browser in as its account.
    if (accounts && here.length && !here.some(h => a && profilesOf(a).has(h.character.toLowerCase()))) {
      const mine = accounts.account(here[0].character)
      if (mine) { setCookie(reply, sessions.create(mine.name)); a = mine }
    }
    return { game: !!players, auth: !!accounts, inGame: here.map(p => ({ character: p.character, account: p.account, league: p.league })), ...view(a) }
  })

  app.post<{ Body: { name?: string; password?: string } }>('/api/le/login', async (req, reply) => {
    if (!accounts) return reply.code(404).send({ error: 'sign-in is off: profiles by name' })
    const now = Date.now()
    const recent = (tries.get(req.ip) ?? []).filter(t => now - t < 60_000)
    if (recent.length >= TRIES) return reply.code(429).send({ error: 'Too many tries, wait a minute' })
    recent.push(now); tries.set(req.ip, recent)
    const name = (req.body?.name ?? '').trim(), password = req.body?.password ?? ''
    const a = name ? accounts.verify(name, password) : null
    if (!a) return reply.code(401).send({ error: 'Wrong name or password' })
    tries.delete(req.ip)
    setCookie(reply, sessions.create(a.name))
    // The Profile: the character named, else the one played last, else the account itself.
    const character = a.characters.find(c => c.name.toLowerCase() === name.toLowerCase())?.name ?? a.characters[0]?.name ?? a.name
    return { profile: character, ...view(a) }
  })

  app.post('/api/le/logout', async (req, reply) => {
    const t = tokenOf(req)
    if (t) sessions.end(t)
    clearCookie(reply)
    return { ok: true }
  })
}
