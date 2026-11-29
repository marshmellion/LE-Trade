// The Wealth page's API (domain/wealth.ts): a Profile's net worth now, its history and its session.
//  GET    /api/le/wealth/:profile                 the report (tabs, rows, unpriced, categories, session)
//  GET    /api/le/wealth/:profile/history?hours=  the recorded worth (0 or none: the whole league)
//  POST   /api/le/wealth/:profile/session         starts a session now (ertrag per hour is counted from here)
//  DELETE /api/le/wealth/:profile/session         ends it
import type { FastifyInstance, FastifyReply } from 'fastify'
import type { WealthTracker } from '../domain/wealth.ts'
import { itemJson } from './item-json.ts'
import { LEAGUE } from './trade.ts'
import { prefetchIcons } from './web.ts'

const PROFILE_RE = /^[A-Za-z0-9_\- ]{1,32}$/

export function registerWealthApi(app: FastifyInstance, wealth: WealthTracker): void {
  const profileOf = (p: string, reply: FastifyReply) => {
    const name = (p ?? '').trim()
    if (!PROFILE_RE.test(name)) { void reply.code(400).send({ error: 'invalid profile' }); return null }
    return name
  }

  app.get<{ Params: { profile: string } }>('/api/le/wealth/:profile', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const now = Date.now()
    const r = wealth.report(p, now)
    wealth.record(r, now)
    const rows = r.rows.map(({ item, ...row }) => {
      const api = item ? itemJson(item, LEAGUE) : undefined
      return { ...row, ...(api ? { item: api, icon: api.icon } : {}) }
    })
    prefetchIcons(rows.map(x => x.icon), m => app.log.info(m))
    return { ...r, rows, session: wealth.session(r.owner) }
  })

  app.get<{ Params: { profile: string }; Querystring: { hours?: string } }>('/api/le/wealth/:profile/history', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const hours = Number(req.query.hours ?? 0)
    const r = wealth.report(p)
    return { owner: r.owner, points: wealth.history(r.owner, hours > 0 ? Date.now() - hours * 3_600_000 : 0) }
  })

  app.post<{ Params: { profile: string } }>('/api/le/wealth/:profile/session', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    return wealth.startSession(wealth.report(p))
  })

  app.delete<{ Params: { profile: string } }>('/api/le/wealth/:profile/session', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    wealth.stopSession(wealth.report(p).owner)
    return { ok: true }
  })
}
