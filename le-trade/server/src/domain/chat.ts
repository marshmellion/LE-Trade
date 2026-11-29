// Market chat: one global channel and direct messages between Profiles, kept in the LE.trade database so every player
// on the same server (LAN) sees them. Profiles are names, not accounts (as everywhere on LE.trade): whoever opens the site
// with a name speaks as it. Names compare without case ("Alex" and "alex" are one person, shown as first written).
//
// Channels: "global", and "dm:<a>|<b>" for two lower-cased names in order. Unread counts come from the last message id
// each Profile has seen per channel. Presence: a Profile that polled the chat in the last 30 s is online.
import type { DatabaseSync } from 'node:sqlite'

export interface ChatMessage { id: number; channel: string; from: string; to: string | null; text: string; at: number }
export interface Conversation { channel: string; with: string | null; last: ChatMessage | null; unread: number }

export const GLOBAL = 'global'
export const MAX_TEXT = 500
/** How many messages a first look returns per channel. */
const BACKLOG = 100
/** Online: polled within this time. */
const ONLINE_MS = 30_000
/** Flood guard: at most this many messages per Profile in the window. */
const BURST = 6, BURST_MS = 10_000
export const NAME_RE = /^[A-Za-z0-9_\- ]{1,32}$/
/** Market bots (domain/jonathan.ts) write as these names; nobody else may. */
export const BOT_NAMES = new Set(['jonathan rogers'])

export class ChatError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

export const dmChannel = (a: string, b: string) => 'dm:' + [a.toLowerCase(), b.toLowerCase()].sort().join('|')
/** The other side of a DM channel for `me` (lower-cased), or null for the global channel. */
const otherOf = (channel: string, me: string) => {
  if (!channel.startsWith('dm:')) return null
  const [a, b] = channel.slice(3).split('|')
  return a === me.toLowerCase() ? b : a
}

export class Chat {
  private seen = new Map<string, { name: string; at: number }>()
  private sent = new Map<string, number[]>()

  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, channel TEXT NOT NULL, sender TEXT NOT NULL,
        recipient TEXT, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS chat_channel ON chat_messages(channel, id);
      CREATE TABLE IF NOT EXISTS chat_reads (profile TEXT NOT NULL, channel TEXT NOT NULL, last_id INTEGER NOT NULL, PRIMARY KEY (profile, channel));
    `)
  }

  /** Marks a Profile online (it polled). */
  touch(profile: string, now = Date.now()): void { this.seen.set(profile.toLowerCase(), { name: profile, at: now }) }

  /** Profiles that polled in the last 30 s, by name as they wrote it. */
  online(now = Date.now()): string[] {
    return [...this.seen.values()].filter(s => now - s.at < ONLINE_MS).map(s => s.name).sort((a, b) => a.localeCompare(b))
  }

  post(from: string, body: { to?: string | null; text?: string }, now = Date.now()): ChatMessage {
    const text = (body.text ?? '').replace(/\s+/g, ' ').trim()
    if (!text) throw new ChatError('empty message')
    if (text.length > MAX_TEXT) throw new ChatError(`at most ${MAX_TEXT} characters`)
    const to = body.to?.trim() || null
    if (to !== null && !NAME_RE.test(to)) throw new ChatError('invalid recipient')
    if (to !== null && to.toLowerCase() === from.toLowerCase()) throw new ChatError('you cannot message yourself')
    if (BOT_NAMES.has(from.toLowerCase())) throw new ChatError('that name belongs to a market bot', 403)
    const key = from.toLowerCase()
    const recent = (this.sent.get(key) ?? []).filter(t => now - t < BURST_MS)
    if (recent.length >= BURST) throw new ChatError('slow down: too many messages', 429)
    recent.push(now)
    this.sent.set(key, recent)
    const channel = to === null ? GLOBAL : dmChannel(from, to)
    const r = this.db.prepare('INSERT INTO chat_messages (channel, sender, recipient, text, at) VALUES (?, ?, ?, ?, ?)').run(channel, from, to, text, now)
    const msg = { id: Number(r.lastInsertRowid), channel, from, to, text, at: now }
    this.markRead(from, channel, msg.id)
    this.touch(from, now)
    return msg
  }

  /** A bot's DM: no flood guard, line breaks kept, not marked read for the bot (it never reads). */
  say(bot: string, to: string, text: string, now = Date.now()): ChatMessage {
    const channel = dmChannel(bot, to)
    const r = this.db.prepare('INSERT INTO chat_messages (channel, sender, recipient, text, at) VALUES (?, ?, ?, ?, ?)').run(channel, bot, to, text, now)
    return { id: Number(r.lastInsertRowid), channel, from: bot, to, text, at: now }
  }

  /** Messages a Profile may read with an id above `after`: the global channel and its own DMs. With `after` 0, the last
   *  100 of each channel. */
  messages(profile: string, after = 0): ChatMessage[] {
    const me = profile.toLowerCase()
    const mine = "(channel = 'global' OR channel LIKE ? OR channel LIKE ?)"
    const args = [`dm:${me}|%`, `dm:%|${me}`]
    const rows = (after > 0
      ? this.db.prepare(`SELECT * FROM chat_messages WHERE id > ? AND ${mine} ORDER BY id LIMIT 500`).all(after, ...args)
      : this.db.prepare(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY channel ORDER BY id DESC) AS n FROM chat_messages WHERE ${mine}) WHERE n <= ? ORDER BY id`).all(...args, BACKLOG)
    ) as { id: number; channel: string; sender: string; recipient: string | null; text: string; at: number }[]
    // LIKE also matches names that merely share a prefix with "|": keep exact sides only.
    return rows.filter(r => r.channel === GLOBAL || r.channel.slice(3).split('|').includes(me))
      .map(r => ({ id: r.id, channel: r.channel, from: r.sender, to: r.recipient, text: r.text, at: r.at }))
  }

  /** The global channel and every DM of a Profile, newest first after global, with unread counts. */
  conversations(profile: string): Conversation[] {
    const me = profile.toLowerCase()
    const reads = new Map((this.db.prepare('SELECT channel, last_id FROM chat_reads WHERE profile = ?').all(me) as { channel: string; last_id: number }[]).map(r => [r.channel, r.last_id]))
    const channels = (this.db.prepare("SELECT channel, MAX(id) AS last FROM chat_messages WHERE channel = 'global' OR channel LIKE ? OR channel LIKE ? GROUP BY channel")
      .all(`dm:${me}|%`, `dm:%|${me}`) as { channel: string; last: number }[])
      .filter(c => c.channel === GLOBAL || c.channel.slice(3).split('|').includes(me))
    const lastOf = (id: number) => {
      const r = this.db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(id) as { id: number; channel: string; sender: string; recipient: string | null; text: string; at: number }
      return { id: r.id, channel: r.channel, from: r.sender, to: r.recipient, text: r.text, at: r.at }
    }
    const unread = (channel: string) => (this.db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE channel = ? AND id > ? AND lower(sender) <> ?')
      .get(channel, reads.get(channel) ?? 0, me) as { n: number }).n
    const out: Conversation[] = channels.map(c => {
      const last = lastOf(c.last)
      // The other side as they wrote their name, from the last message of theirs (or as it was addressed).
      const other = otherOf(c.channel, me)
      const named = other === null ? null : (this.db.prepare('SELECT sender, recipient FROM chat_messages WHERE channel = ? ORDER BY id DESC LIMIT 1').get(c.channel) as { sender: string; recipient: string | null })
      const withName = other === null ? null : named!.sender.toLowerCase() === other ? named!.sender : named!.recipient ?? other
      return { channel: c.channel, with: withName, last, unread: unread(c.channel) }
    })
    if (!out.some(c => c.channel === GLOBAL)) out.push({ channel: GLOBAL, with: null, last: null, unread: 0 })
    return out.sort((a, b) => (a.channel === GLOBAL ? -1 : b.channel === GLOBAL ? 1 : (b.last?.id ?? 0) - (a.last?.id ?? 0)))
  }

  /** Remembers that a Profile has read a channel up to a message id (never moves back). */
  markRead(profile: string, channel: string, id: number): void {
    this.db.prepare('INSERT INTO chat_reads (profile, channel, last_id) VALUES (?, ?, ?) ON CONFLICT(profile, channel) DO UPDATE SET last_id = MAX(last_id, excluded.last_id)')
      .run(profile.toLowerCase(), channel, id)
  }
}
