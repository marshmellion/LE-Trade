// Market chat API (domain/chat.ts). The chat window polls the first one every 2 s.
//  GET  /api/le/chat/:profile?after=<id>   new messages (global and own DMs), conversations with unread counts, who is online
//  POST /api/le/chat/:profile              { to?: name, text }: to the global channel, or a DM when `to` is set
//  POST /api/le/chat/:profile/read         { channel, id }: read up to that message
import type { FastifyInstance, FastifyReply } from 'fastify'
import { Chat, ChatError, GLOBAL, NAME_RE } from '../domain/chat.ts'

export function registerChatApi(app: FastifyInstance, chat: Chat): void {
  const profileOf = (p: string, reply: FastifyReply) => {
    const name = (p ?? '').trim()
    if (!NAME_RE.test(name)) { void reply.code(400).send({ error: 'invalid profile' }); return null }
    return name
  }

  app.get<{ Params: { profile: string }; Querystring: { after?: string } }>('/api/le/chat/:profile', { logLevel: 'warn' }, async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    chat.touch(p)
    const after = Math.max(0, Number(req.query.after ?? 0) || 0)
    return { messages: chat.messages(p, after), conversations: chat.conversations(p), online: chat.online() }
  })

  app.post<{ Params: { profile: string }; Body: { to?: string | null; text?: string } }>('/api/le/chat/:profile', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    try { return chat.post(p, req.body ?? {}) } catch (e) {
      if (e instanceof ChatError) return reply.code(e.status).send({ error: e.message })
      throw e
    }
  })

  app.post<{ Params: { profile: string }; Body: { channel?: string; id?: number } }>('/api/le/chat/:profile/read', async (req, reply) => {
    const p = profileOf(req.params.profile, reply); if (!p) return
    const channel = req.body?.channel ?? GLOBAL, id = Number(req.body?.id ?? 0)
    if (channel !== GLOBAL && !(channel.startsWith('dm:') && channel.slice(3).split('|').includes(p.toLowerCase()))) return reply.code(403).send({ error: 'not your channel' })
    if (id > 0) chat.markRead(p, channel, id)
    return { ok: true }
  })
}
